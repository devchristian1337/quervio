# Macchine a stati di Quervio

Stati, invarianti e transizioni dell'app, con i difetti trovati confrontandoli con
il codice. I termini sono quelli di [GLOSSARY.md](../GLOSSARY.md).

Quando cambi uno stato, una transizione o una delle invarianti qui sotto, aggiorna
nello stesso commit la sezione corrispondente e il test che la copre.

Indice:

1. [Scheda query e Sessione](#1-scheda-query-e-sessione)
2. [Esecuzione](#2-esecuzione)
3. [Transazioni della Sessione](#3-transazioni-della-sessione)
4. [Destinazione della Sessione](#4-destinazione-della-sessione)
5. [Anteprima SQLCMD](#5-anteprima-sqlcmd)
6. [Result set e ordinamento](#6-result-set-e-ordinamento)
7. [Connessione salvata e password](#7-connessione-salvata-e-password)
8. [Object Explorer](#8-object-explorer)
9. [Ripristino delle schede](#9-ripristino-delle-schede)
10. [Salvataggio, chiusura della scheda e uscita](#10-salvataggio-chiusura-della-scheda-e-uscita)
11. [Operazioni amministrative e Microsoft](#11-operazioni-amministrative-e-microsoft)
12. [Aggiornamenti dell'app](#12-aggiornamenti-dellapp)
13. [SQL Tools Service e IntelliSense](#13-sql-tools-service-e-intellisense)
14. [Dialoghi e richieste con revisione](#14-dialoghi-e-richieste-con-revisione)
15. [Difetti confermati](#difetti-confermati)

---

## 1. Scheda query e Sessione

Stato esplicito `TabStatus` in `src/stores/queries.ts`; in Rust è implicito nelle
mappe di `QueryState` (`src-tauri/src/query.rs`), una voce per scheda.

| Stato | Frontend | Rust |
|---|---|---|
| Assente | nessuna scheda | nessuna voce, `revisions` conserva il contatore |
| In connessione | `connecting` | `query_open` in corso, nessuna Sessione |
| Pronta | `ready` | Sessione in `sessions`, niente in `running` |
| In esecuzione | `executing` | voce in `running`, lock della Sessione preso |
| Disconnessa | `disconnected`, `error` con il motivo | nessuna Sessione; i Result set possono restare |

**Invarianti**

- S1. Una Sessione appartiene a una sola scheda e non le sopravvive.
- S2. `ready` significa che la Sessione può eseguire. Una Sessione persa porta a `disconnected`.
- S3. Credenziali, Ambiente, anteprime SQLCMD e Sessione di una scheda si scrivono e si
  cancellano sotto il lock di `sessions`, controllando `revisions`.
- S4. Una lettura tardiva non ricrea voci per una scheda chiusa.

| Da | Evento | A | Note |
|---|---|---|---|
| Assente | `open` | In connessione | la scheda compare subito |
| In connessione | `query_open` riuscito | Pronta | con `execute` parte anche l'Esecuzione |
| In connessione | `query_open` fallito | Disconnessa | il testo SQL resta |
| In connessione | `close` | Assente | revisione +1: la Sessione arrivata dopo viene chiusa |
| Pronta | `execute` | In esecuzione | vedi [2](#2-esecuzione) |
| In esecuzione | fine | Pronta | |
| In esecuzione | `sessionClosed` | Disconnessa | connessione persa o impostazioni del piano non ripristinate |
| Pronta | commit/rollback su Sessione persa | Disconnessa | vedi [3](#3-transazioni-della-sessione) |
| Disconnessa | `reconnect` | In connessione | non esegue nulla; SQL e uscita restano |
| Pronta, Disconnessa | `close` | Assente | |
| In esecuzione | `closeSafely` | Pronta, poi Assente | prima annulla e attende l'Esecuzione |

La riconnessione è sempre una scelta esplicita: la nuova Sessione non ha tabelle temporanee né opzioni
`SET`, quindi Execute non riconnette da solo. Torna alla Connessione salvata della scheda, anche dopo
un `:connect`, e ne riprende l'Ambiente.

Il driver riconnette da solo una Sessione inattiva che non ha nulla da perdere. È
**persa** solo quando ha una transazione aperta o una tabella temporanea:
`Session::is_lost` riconosce questo caso e lascia `ready` un Server che è soltanto
irraggiungibile in quel momento.

## 2. Esecuzione

Fasi in `execute` (`src/stores/queries.ts`), registro `running` in Rust, ciclo dei Batch
in `crates/quervio-core/src/execution.rs`.

| Fase | Dove si vede |
|---|---|
| Ferma | `status: ready` |
| In preparazione | `starting` contiene la scheda; lo stato è ancora `ready` |
| Avviata, uscita trattenuta | `executing`, `outputReplaced: true`; sullo schermo c'è ancora l'uscita precedente |
| Lunga, uscita in streaming | `executing`, `longRunning: true` dopo 300 ms |
| Conclusa | `outcome`: `succeeded`, `failed`, `cancelled` |

**Invarianti**

- E1. Al massimo un'Esecuzione per scheda, preparazione compresa.
- E2. La voce in `running` esiste se e solo se l'Esecuzione è in corso, comunque finisca:
  la toglie `Registration` quando viene rilasciata, e solo se è ancora la sua.
- E3. Sessione e registrazione si prendono in un passo solo (`QueryState::start`): chi chiude la
  scheda trova l'Esecuzione da annullare, oppure l'Esecuzione non trova la Sessione. Nello stesso passo
  si controlla la protezione di Produzione, sull'Ambiente di quella Sessione; un rifiuto non tocca
  l'uscita precedente.
- E4. `finished` arriva dopo ogni altro evento dell'uscita. `sessionClosed` può solo seguirlo o,
  con un piano richiesto, precederlo di poco.
- E5. `runId` cresce quando l'uscita nuova sostituisce la vecchia.
- E6. Finché l'uscita precedente è ancora sullo schermo (`outputReplaced`), la griglia non legge, non
  copia e non esporta. Ogni Esecuzione scrive in Result set propri: chi sta ancora leggendo i
  precedenti finisce su quelli.
- E7. Un cambio di database già chiesto finisce prima che lo script parta; se fallisce, lo
  script non parte.
- E8. Messaggi e conteggi di righe arrivano alla pagina raggruppati e in ordine, anche in modalità
  SQLCMD (`forward_events`). Gli inizi di Batch restano in Rust: uno per ogni `GO` spezzerebbe i gruppi.

| Da | Evento | A |
|---|---|---|
| Ferma | Esegui, cambio database in corso | In preparazione (attesa) |
| In preparazione | cambio database fallito | Ferma, con avviso |
| In preparazione | conferma negata, errore, scheda chiusa | Ferma; il token SQLCMD viene scartato |
| In preparazione | approvata | Avviata |
| Avviata | 300 ms | Lunga |
| Avviata, Lunga | annulla | Conclusa `cancelled` |
| Avviata, Lunga | timeout | Conclusa `cancelled`, con messaggio di timeout |
| Avviata, Lunga | limite di righe | Conclusa `cancelled`, la Sessione resta viva |
| Avviata, Lunga | errore SQL | prosegue con il Batch successivo, alla fine `failed` |
| Avviata, Lunga | errore di trasporto | Conclusa `failed`; se la Sessione è persa anche `sessionClosed` |
| Conclusa | uscita mostrata | Ferma |

`CancelToken`: attivo → annullato dall'utente, oppure attivo → scaduto. Non torna indietro.

## 3. Transazioni della Sessione

Il conteggio vive sul Server (`@@TRANCOUNT`). La scheda ne tiene una copia in
`openTransactions`, aggiornata a fine Esecuzione e dopo un commit o un rollback.

| Stato | Significato |
|---|---|
| Nessuna | `openTransactions = 0` |
| Aperte (n) | `openTransactions = n` |
| Non contabili | il Server non esegue la `SELECT @@TRANCOUNT` (vedi T2) |
| Ignote | Esecuzione in corso: la copia è quella di prima |

**Invarianti**

- T1. Quervio non dichiara chiusa una transazione che il Server ha ancora aperta.
- T2. Con `SET NOEXEC`, `PARSEONLY`, `FMTONLY` o `SHOWPLAN_*` attivi la `SELECT` non restituisce il
  conteggio: vale allora ciò che il driver sa da BEGIN, COMMIT e ROLLBACK
  (`Session::open_transactions`).
- T3. Chiudere una scheda o l'app non scarta una transazione senza chiederlo, se il Server risponde.
- T4. Una Sessione persa non ha transazioni: il Server le ha annullate.

| Da | Evento | A |
|---|---|---|
| Nessuna | BEGIN nello script | Ignote, poi Aperte a fine Esecuzione |
| Aperte | COMMIT/ROLLBACK nello script | Nessuna o Aperte (n−1) |
| Aperte | `SET NOEXEC ON` e simili | Non contabili, mostrate come 1 |
| Aperte | Commit o Roll back dal dialogo | Nessuna |
| Non contabili | Commit o Roll back dal dialogo | spegne quelle impostazioni, poi Nessuna |
| Aperte | connessione persa, Roll back | Nessuna, scheda Disconnessa |
| Aperte | connessione persa, Commit | errore mostrato una volta, scheda Disconnessa, poi si chiude |
| Aperte | errore del Server | Aperte; la scheda resta |

## 4. Destinazione della Sessione

La destinazione è l'insieme di Server, login, database e Ambiente. In Rust sta in
`connections` ed `environments`, nella scheda in `server`, `database`, `environment` e
`metadataAvailable`.

**Invarianti**

- D1. Server, credenziali e Ambiente cambiano insieme (`QueryState::switch_target`) e solo quando
  il nuovo Server ha già risposto.
- D2. La protezione di Produzione segue il Server su cui si trova la Sessione.
- D3. Dopo un `:connect` verso un Server non salvato, `database` appartiene a quel Server e non si
  combina con `connectionId`: usa `savedDatabase` (`src/lib/tab-context.ts`).

| Da | Evento | A |
|---|---|---|
| Destinazione A | `USE`, Server normale | stesso Server, altro database, stessa Sessione |
| Destinazione A | cambio database su Azure SQL | nuova Sessione; rifiutato con transazioni aperte |
| Destinazione A | `:connect` B riuscito | B, `sessionRevision` +1, scheda trattata come Produzione |
| Destinazione A | `:connect` B rifiutato, annullato o senza risposta | A, invariata |
| Destinazione A | `:connect` con transazione aperta | A, errore |
| Qualsiasi | scheda chiusa durante il cambio | nessuna; la nuova Sessione viene chiusa |

## 5. Anteprima SQLCMD

`PendingSqlcmd` in `src-tauri/src/query.rs`, dialoghi in `src/stores/sqlcmd.ts`.

**Invarianti**: un token si usa una volta sola, dura 5 minuti, vale per la stessa scheda,
revisione e Sessione. Una scheda ha al massimo un'anteprima; in totale sono 16. La lettura dei file
`:r` ha un consenso separato.

| Da | Evento | A |
|---|---|---|
| Nessuna | preparazione con `:r` | Consenso ai file |
| Consenso ai file | negato | Nessuna |
| Nessuna, Consenso ai file | preparazione completa | In revisione (token) |
| In revisione | rifiutata, scheda chiusa | Scartata |
| In revisione | approvata | Consumata, poi Esecuzione |
| In revisione | 5 minuti, nuova Sessione, nuova anteprima | Non più valida |

## 6. Result set e ordinamento

Righe in `crates/quervio-core/src/results.rs`, ordinamento in `src/lib/results.ts`, griglia in
`src/components/ResultGrid.tsx`.

| Stato | Significato |
|---|---|
| In streaming | `done: false`, le righe crescono |
| Completo | `done: true`, ordine del Server |
| Ordinamento in corso | richiesta in `requests`; le righe sono ancora nell'ordine precedente |
| Ordinato | `sorts` ha la colonna e il verso applicati in Rust |
| Sostituito | un'altra Esecuzione ha preso il posto (`runId` diverso) |

**Invarianti**

- R1. L'intestazione mostra l'ordine che le righe hanno davvero in Rust.
- R2. Un ordinamento alla volta per Result set. Una scelta superata prima del suo turno non parte.
- R3. Lo stato dell'ordinamento non dipende dalla griglia, che può essere smontata e rimontata.
- R4. Un ordine calcolato su un Result set non si applica a un altro (`SortOrder::set`).
- R5. I blocchi di righe letti prima di un ordinamento si scartano.
- R6. Ogni Result set ha il suo lock (`SharedResults`): copia, esportazione e ordinamento di uno
  completo non fermano quello ancora in streaming.

| Da | Evento | A |
|---|---|---|
| In streaming | fine delle righe | Completo |
| In streaming | clic per ordinare | invariato, con avviso |
| Completo, Ordinato | clic sull'intestazione | Ordinamento in corso |
| Ordinamento in corso | altro clic | resta in corso; dopo parte solo l'ultima scelta |
| Ordinamento in corso | riuscito | Ordinato, o Completo se era «ordine del Server» |
| Ordinamento in corso | fallito | stato precedente, con avviso |
| Qualsiasi | nuova Esecuzione | Sostituito |

## 7. Connessione salvata e password

`ExplorerState::store_connection` e `remove_connection` in `src-tauri/src/explorer.rs`.

**Invarianti**

- C1. Una password è sempre abbinata al Server, al login e alla protezione TLS per cui è stata
  digitata, anche dopo un errore o un arresto a metà.
- C2. Un salvataggio fallito non lascia nulla: riprovare non crea doppioni. Se anche il ripristino
  fallisce, l'errore lo dice.
- C3. Chi legge connessione e password le legge dello stesso salvataggio (lock `credentials`).
- C4. Modificare o eliminare una connessione chiude la sua Sessione dell'Object Explorer e invalida
  quella che si sta aprendo.
- C5. Le connessioni senza login SQL non usano l'archivio delle password.
- C6. `connections.json` illeggibile non impedisce l'avvio: l'elenco è vuoto e l'app avvisa. Il file
  resta intatto fino al primo salvataggio, che lo conserva come `connections.json.bak`; se non può
  conservarlo, non lo sovrascrive (`ConnectionStore::unreadable`).

| Da | Evento | A |
|---|---|---|
| Assente | salva, password scritta | Salvata |
| Assente | salva, archivio password non disponibile | Assente, errore |
| Salvata | stesso Server e login | Salvata; la password resta se non digitata |
| Salvata | altro Server, login o TLS più debole, senza password | invariata, «Re-enter the password» |
| Salvata | altro Server con password | toglie la vecchia password, salva la connessione, scrive la nuova |
| Salvata | uno di quei passi fallisce | invariata, con la vecchia password |
| Salvata | elimina | Assente |
| Salvata | elimina, archivio password bloccato | Assente, con avviso: resta una password orfana con un id mai riusato |

## 8. Object Explorer

Sessione per Server in `ExplorerState::sessions`; nodi in `src/stores/explorer.ts`.

**Invarianti**: una sola Sessione per Connessione salvata; il risultato di un caricamento vale solo
se la revisione del nodo e quella della connessione non sono cambiate.

| Da | Evento | A |
|---|---|---|
| Nodo non caricato, in errore | espandi | `loading` |
| `loading` | risposta | `ready` o `error` |
| `loading` | 60 secondi senza risposta | `error`, Sessione chiusa: la lettura successiva riconnette |
| `loading`, `ready`, `error` | aggiorna | `loading`, la risposta precedente è ignorata |
| Qualsiasi | disconnetti, modifica o elimina la connessione | non caricato, Sessione chiusa |

## 9. Ripristino delle schede

`src/lib/session-restore.ts` e `src-tauri/src/tabs.rs`.

**Invarianti**: prima del ripristino non si scrive nulla; gli snapshot si scrivono in ordine di
richiesta; il backup è sempre l'ultimo snapshot valido precedente.

| Da | Evento | A |
|---|---|---|
| Non ripristinato | avvio | In ripristino |
| In ripristino | snapshot o backup valido | Ripristinato |
| In ripristino | entrambi illeggibili | Fallito: i file restano, nessuna scrittura |
| Fallito | Retry recovery | In ripristino |
| Ripristinato | modifica | salvataggio dopo 500 ms |
| Ripristinato | salvataggio fallito | Ripristinato, con un avviso e Retry |

## 10. Salvataggio, chiusura della scheda e uscita

`src/lib/files.ts`, `closeSafely` in `src/stores/queries.ts`, `src/lib/exit.ts`.

**Invarianti**

- X1. `dirty` diventa falso solo se il testo salvato è quello attuale.
- X2. Prima di chiedere delle transazioni, un'Esecuzione in corso viene annullata e attesa: solo allora
  il conteggio è vero e la Sessione è libera.
- X3. Un Server che non conferma l'annullamento trattiene la chiusura per 10 secondi al massimo.
- X4. Uscire con query o operazioni in corso chiede conferma.
- X5. Una sola uscita alla volta; le richieste successive condividono la prima.

Chiusura di una scheda:

| Da | Evento | A |
|---|---|---|
| Aperta, modificata | chiudi | Salva / Non salvare / Annulla |
| Aperta, in esecuzione | chiudi | annulla e attende, poi riparte dal controllo |
| Aperta, transazioni | chiudi | Commit / Roll back / Annulla |
| Commit o Roll back fallito | | Aperta |
| Testo cambiato durante le domande | | Aperta |
| 10 secondi senza conferma dell'annullamento | | Chiusa, con avviso |
| Nessuna domanda rimasta | | Chiusa |

Uscita: conferma delle attività in corso → snapshot delle schede → transazioni → impostazioni →
arresto dei processi → snapshot finale → chiusura. «Keep working» o «Cancel» riportano all'app aperta.

## 11. Operazioni amministrative e Microsoft

`src-tauri/src/management.rs`, `Operation` e `BridgeOperation` in
`src/components/management/shared.tsx`.

**Invarianti**

- A1. Ciò che si applica è ciò che è stato mostrato: script, Server, database e opzioni.
- A2. Un token vale una volta e per 5 minuti, poi viene tolto con ciò che trattiene (`expire_after`);
  ce ne sono al massimo 16 per tipo.
- A3. Un'anteprima che nessuno può più confermare viene scartata con la sua Sessione.
- A4. Il risultato di una lettura vale solo per le opzioni con cui è partita.

| Da | Evento | A |
|---|---|---|
| Ferma | anteprima | In preparazione |
| In preparazione | pronta | Da confermare |
| In preparazione | strumento chiuso | Scartata |
| Da confermare | chiudi | Scartata |
| Da confermare | 5 minuti | Scaduta, Sessione liberata |
| Da confermare | conferma | In corso |
| In corso | fine, errore, annulla | Completata o Fallita; i metadati si rileggono in ogni caso |
| Lettura in corso | opzioni cambiate | risultato ignorato, invito a ripetere |

Pubblicazione `.dacpac`: senza anteprima → anteprima (hash e report) → pubblicazione. Cambiare file o
«Drop destination objects…» riporta a senza anteprima, anche mentre l'anteprima è in corso.

## 12. Aggiornamenti dell'app

`phase` in `src/stores/updates.ts`.

| Da | Evento | A |
|---|---|---|
| `idle`, `current`, `empty`, `not-installed`, `available`, `ready`, `error` | controlla | `checking` |
| `checking` | risposta | `not-installed`, `current`, `empty`, `available` o `ready` |
| `available` | scarica | `downloading` |
| `downloading` | fine | `ready` |
| `ready` | riavvia, uscita confermata | `installing` |
| `ready` | riavvia, uscita annullata | `ready` |
| `checking`, `downloading`, `installing` | errore | `error`, con `failed` |

**Invariante**: si installa solo la versione scaricata. Durante controllo, download e installazione gli
altri comandi sono ignorati o disattivati. Non sono emerse transizioni non valide raggiungibili dall'interfaccia.

## 13. SQL Tools Service e IntelliSense

`src-tauri/src/language.rs`, `src/lib/intellisense.ts`.

**Invarianti**: un solo processo del servizio; le richieste di una scheda vanno in ordine sotto il
lock del suo documento; un errore di una scheda non riavvia il servizio; i dati del catalogo valgono
per la revisione dei metadati **a cui sono stati chiesti**.

| Da | Evento | A |
|---|---|---|
| Non installato | richiesta | Non installato; catalogo locale e, una volta per avvio, offerta di scaricarlo |
| Non installato | download confermato, SHA-256 corretto | Servizio assente |
| Non installato | download rifiutato, fallito o con SHA-256 diverso | Non installato |
| Servizio assente | richiesta | in avvio, poi attivo |
| Attivo | errore della scheda | Attivo |
| Attivo | processo terminato, timeout, trasporto interrotto | Assente; nel frontend catalogo locale per 30 s |
| Attivo | nuovo componente scelto o installato | Assente |
| Documento chiuso | richiesta | connesso, testo aperto |
| Documento connesso | altro database o revisione | riconnesso |
| Cache del catalogo valida | DDL, aggiorna, 60 s | da rileggere |

### Termini dei componenti Microsoft

`src-tauri/src/terms.rs`, `src/lib/invoke.ts`, `src/stores/components.ts`.

**Invariante**: il bridge non si avvia, nemmeno per l'accesso Entra, finché il profilo non ha
accettato i testi attuali. Il rifiuto arriva prima di qualsiasi effetto, quindi il comando si può ripetere.

| Da | Evento | A |
|---|---|---|
| Da accettare | comando che usa il bridge | dialogo, uno solo anche per più richieste insieme |
| Dialogo | accetta | Accettati; i comandi in attesa ripartono una volta |
| Dialogo | rifiuta o chiude | Da accettare; i comandi in attesa falliscono |
| Accettati | nuova versione con testi diversi | Da accettare |

## 14. Dialoghi e richieste con revisione

I dialoghi di `src/stores/dialogs.ts` hanno due stati, chiuso e aperto, e uno solo per tipo: una
seconda richiesta riceve subito «annulla». `src/stores/sqlcmd.ts` fa l'opposto: la nuova revisione
rifiuta quella aperta.

Queste richieste seguono lo stesso schema: inattiva → in corso (revisione n) → riuscita o fallita. La
risposta conta solo se la revisione, o l'ambito, è ancora quello.

| Richiesta | Dove | Si invalida con |
|---|---|---|
| Prova della connessione | `ConnectDialog.tsx` | campi modificati, dialogo chiuso |
| Elenco database della scheda | `DatabaseSelector` | menu richiuso, nuova Sessione |
| Elenco database della connessione | `DatabasePicker.tsx` | altra destinazione |
| Letture degli strumenti | `useRead` | altro Server, database o risorsa |
| Ricerca nella griglia | `ResultGrid.tsx` | testo, ordinamento, nuova Esecuzione |
| Cambio database | `useDatabase` | cambio successivo, scheda chiusa |

Impostazioni (`src/stores/settings.ts`): invariate → modificate (300 ms) → in scrittura. Le scritture
sono in ordine e l'uscita le attende. Se all'avvio il file non è leggibile, l'app avvisa e usa i valori
predefiniti; il primo salvataggio conserva il vecchio file come `settings.json.bak`.

---

## Difetti confermati

Verifica del 29 dicembre 2026, sul commit `dd1cf0c`. Come è stato confermato ciascuno:

- **Server**: riprodotto su SQL Server 2022 in Docker.
- **Test**: il test di regressione falliva sul codice precedente.
- **Codice**: sequenza ricavata dalla lettura del codice. Il test copre la versione corretta, ma non è
  stato eseguito su quella precedente.

Le issue sono in ordine di impatto. Tutti i difetti elencati sono corretti.

### Issue 1 — Transazioni perse in silenzio (critica)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 1.1 | Con `SET NOEXEC ON`, `PARSEONLY`, `FMTONLY` o `SHOWPLAN_*` e una transazione aperta, la scheda riportava 0 transazioni. «Commit» rispondeva riuscito, mentre `sys.dm_exec_sessions` ne contava ancora 1: alla chiusura il Server annullava tutto. È il caso degli script che accendono `NOEXEC` dopo un errore. | Server |
| 1.2 | Una scheda chiusa mentre eseguiva `BEGIN TRAN …` si chiudeva senza chiedere: il conteggio era ancora quello di prima. | Test |
| 1.3 | Con una transazione precedente e una query in corso, Commit e Roll back attendevano il lock della Sessione fino alla fine della query; l'uscita dall'app restava bloccata con loro. | Test, Codice |
| 1.4 | L'uscita con una query in corso non chiedeva conferma. | Test |

Correzione: `Session::open_transactions`, `end_transactions` e `settle`; `stopExecution`,
`closeSafely` e `settleAllTransactions`; `settleBeforeExit`.
Test: `transactions_are_reported_and_ended_while_statements_do_not_run`,
`queries-lifecycle.test.ts`, `exit.test.ts`, E2E «commits a transaction whose script left SET NOEXEC ON».

### Issue 2 — Password o protezione di Produzione abbinate al Server sbagliato (alta)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 2.1 | La connessione veniva salvata prima della password. Se l'archivio rifiutava la scrittura (portachiavi Linux bloccato) restava il **nuovo** Server con la **vecchia** password, inviata alla connessione successiva. | Codice |
| 2.2 | Nello stesso caso una connessione nuova restava salvata senza id nel dialogo: ogni nuovo tentativo ne creava un'altra. L'importazione da SSMS poteva duplicare quelle già importate. | Codice |
| 2.3 | Tra le due scritture un'apertura concorrente leggeva nuovo Server e vecchia password. | Codice |
| 2.4 | L'eliminazione con portachiavi bloccato toglieva la connessione, ma lasciava aperta la Sessione dell'Object Explorer e la voce nell'elenco, senza mostrare errori. | Codice; Test per l'elenco |
| 2.5 | `:connect` cambiava Sessione e credenziali prima di leggere il nuovo Server. Se quella lettura falliva, la scheda restava con nome e Ambiente precedenti: poteva risultare «Sviluppo» su un Server di Produzione. | Codice |

Correzione: `store_connection`, `remove_connection`, `switch_target`.
Test: `a_connection_whose_password_cannot_be_saved_is_not_saved_and_retries_make_one`,
`a_failed_write_of_the_connections_keeps_the_old_password`,
`a_reader_never_pairs_a_password_with_another_server`,
`deleting_always_disconnects_and_removes_even_when_the_keyring_is_locked`,
`a_tab_changes_server_and_environment_together_and_never_once_closed`,
E2E «moves a tab to the :connect server only once that server has answered».

### Issue 3 — Sessione persa trattata come pronta (alta)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 3.1 | Dopo la caduta della connessione con una transazione aperta o una tabella temporanea, la scheda restava `ready` e ogni Esecuzione falliva per sempre. | Server |
| 3.2 | Se la connessione cadeva a scheda ferma con una transazione aperta, sia Commit sia Roll back fallivano: né la scheda né l'app si potevano chiudere finché non si eseguiva qualcosa. | Server, Test |

Correzione: `Session::is_lost`, evento `sessionClosed`, `EndedTransactions::session_closed`.
Test: `a_session_that_cannot_come_back_says_so_and_a_recoverable_one_goes_on`,
`queries-lifecycle.test.ts`, E2E «closes the Session of a tab whose connection was lost».

### Issue 4 — Approvazioni che non corrispondono a ciò che si applica (alta)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 4.1 | Attivando «Drop destination objects absent from the package» durante l'anteprima del `.dacpac`, il report arrivato dopo abilitava la pubblicazione **con** eliminazione, che il report non mostrava. L'hash copre solo il pacchetto. | Test |
| 4.2 | Un'anteprima pronta dopo la chiusura dello strumento restava in memoria con la sua Sessione aperta; 16 di queste impedivano nuove anteprime. | Test |

Correzione: confronto delle opzioni e scarto in `BridgeOperation` e `Operation`.
Test: `management.spec.ts`, ultimi due.

### Issue 5 — Script o metadati sul database sbagliato (media)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 5.1 | Esegui subito dopo la scelta di un database: se il cambio falliva, lo script girava nel database precedente. | Test |
| 5.2 | Nello stesso intervallo la risposta del cambio veniva ignorata: se l'Esecuzione non arrivava a `finished`, la scheda mostrava un database diverso da quello reale. | Test |
| 5.3 | Dopo `:connect` verso un Server non salvato, ripristino delle schede e New Query usavano il database di quel Server con la Connessione salvata originale: errore, oppure un database omonimo sull'altro Server. | Test |
| 5.4 | Un catalogo richiesto prima di un DDL e arrivato dopo veniva considerato aggiornato per 60 secondi. | Test |
| 5.5 | Uno script fallito o annullato dopo un Batch DDL riuscito non faceva rileggere il catalogo. | Test |

Correzione: attesa del cambio in `execute`, `savedDatabase`, revisione della cache.
Test: `queries-lifecycle.test.ts`, `session-restore.test.ts`, `intellisense.test.ts`.

### Issue 6 — Righe in un ordine diverso da quello mostrato (media)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 6.1 | Due ordinamenti ravvicinati giravano insieme in Rust: se il primo finiva per ultimo, le righe erano nel suo ordine sotto l'intestazione del secondo. | Test (due richieste contemporanee); esito da Codice |
| 6.2 | Un ordinamento concluso con la griglia smontata (altra scheda, Messages) non compariva su quella rimontata, che mescolava blocchi dei due ordini. | Test |

Correzione: coda e stato unico in `src/lib/results.ts`.
Test: `results.test.ts`, `result-tabs.spec.ts`.

### Issue 7 — Registro delle Esecuzioni (bassa)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 7.1 | Una scheda chiusa tra la ricerca della Sessione e la registrazione dell'Esecuzione lasciava una query in corso che nessuno poteva annullare. Finestra di microsecondi. | Codice |
| 7.2 | Una lettura tardiva della griglia ricreava la voce dei risultati di una scheda chiusa. | Codice |
| 7.3 | Un'Esecuzione interrotta da un panic lasciava la scheda «already executing». | Codice |
| 7.4 | Allo scadere del timeout il messaggio poteva attribuire l'annullamento all'utente. | Codice |

Correzione: `QueryState::start`, `Registration`, `CancelToken::time_out`.
Test: `an_execution_is_listed_until_it_ends_and_never_unlists_another`,
`late_reads_do_not_bring_back_a_closed_tab_and_a_lost_session_keeps_its_results`.

### Issue 8 — Stati senza uscita o senza custodia (media)

Trovati nella stessa verifica e corretti in un secondo passaggio. Sono tutti ricavati dal codice.

| Difetto | Stato non valido |
|---|---|
| 8.1 | `disconnected` era terminale: dopo una caduta di rete, o un Server spento all'avvio, bisognava aprire un'altra scheda e copiare l'SQL. |
| 8.2 | Nei primi 300 ms di un'Esecuzione la griglia precedente è ancora sullo schermo, ma Rust aveva già sostituito i Result set: copia, esportazione e scorrimento leggevano le righe nuove. Un'esportazione in corso, inoltre, tratteneva il lock che serviva alla nuova Esecuzione. |
| 8.3 | Con `settings.json` illeggibile l'app partiva con i valori predefiniti e la prima modifica li scriveva sopra il file, senza avviso. |
| 8.4 | Un'anteprima amministrativa lasciata aperta teneva la sua Sessione oltre i 5 minuti, fino alla preparazione successiva. |

Correzione: `reconnect` e `outputReplaced` in `src/stores/queries.ts`, `QueryState::fresh_results`,
`SettingsState`, `expire_after`.
Test: `queries-lifecycle.test.ts`, `result-tabs.spec.ts`,
`a_new_execution_leaves_the_reads_of_the_last_output_alone`,
`a_file_that_cannot_be_read_as_settings_is_kept_when_the_defaults_replace_it`,
`an_unanswered_preview_frees_what_it_holds_when_it_expires`.

### Issue 9 — Audit del codice Rust (1 gennaio 2027)

| Difetto | Stato non valido | Prova |
|---|---|---|
| 9.1 | Con `connections.json` illeggibile l'app terminava all'avvio senza messaggi. | Test, avvio reale su Linux |
| 9.2 | Esportare, copiare o ordinare un Result set completo fermava lo streaming del successivo: un solo lock li copriva tutti. | Server |
| 9.3 | L'Ambiente si leggeva prima di riservare la Sessione: un cambio di Server nel mezzo lasciava passare il controllo di quello precedente. | Codice |
| 9.4 | Una lettura dell'Object Explorer senza risposta tratteneva la Sessione, e ogni lettura successiva, senza limite. | Codice |

Correzione: `ConnectionStore::open`, `SharedResults`, `QueryState::start`, `ExplorerState::read`.
Test: `a_file_that_cannot_be_read_starts_empty_and_is_kept_when_something_is_saved`,
`the_app_starts_with_a_connections_file_it_cannot_read`, `session-recovery.spec.ts`,
`reading_one_result_set_does_not_hold_up_the_next`, `an_answer_that_never_comes_is_given_up_on`.
