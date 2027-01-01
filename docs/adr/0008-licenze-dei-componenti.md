# Licenze: si distribuisce solo ciò che la licenza permette con chiarezza

Fino alla 0.1.50 i pacchetti contenevano componenti Microsoft che Quervio non può
ridistribuire: `Microsoft.SqlServer.Types` 170.1000.7 (versione di valutazione,
termine scaduto il 30/09/2022), `Microsoft.Identity.Client.NativeInterop` 0.20.6 e,
su Linux, SQL Tools Service, che contiene a sua volta SqlServer.Types 170.

## Decisione

- **DacFx** resta alla 170.2.70: dalla 170.3 dipende da SqlServer.Types 170. La sua
  licenza permette la distribuzione in un'applicazione se gli utenti finali accettano
  termini equivalenti.
- **SqlServer.Types** è fissato alla 160.1000.6 per soddisfare DacFx, ma i suoi file non
  entrano nei pacchetti: la licenza permette di distribuire solo i file di un elenco che
  il pacchetto NuGet non contiene. DacFx non ne ha bisogno: estrazione, pubblicazione,
  esportazione e importazione, colonne spaziali e `hierarchyid` comprese, sono provate in
  CI su SQL Server reale senza quella DLL (`scripts/test-bridge-packages.mjs`).
- **NativeInterop** è fissato alla 0.20.8, la prima con licenza MIT nel pacchetto.
- **Microsoft.Build**, richiesto da DacFx solo per i task MSBuild, resta fuori: il
  pacchetto rimanda a un indirizzo che oggi descrive più licenze.
- **SQL Tools Service** non è in nessun pacchetto. L'utente lo scarica dalla release
  ufficiale Microsoft, dopo un consenso esplicito, con versione e SHA-256 fissati.
- **Termini per l'utente finale**: il bridge contiene DacFx e, su Windows, SNI e parti del
  runtime .NET con la .NET Library License. Il backend non lo avvia finché il profilo non
  ha accettato i testi in `licenses/microsoft/`. Il controllo è nel backend, non solo nel
  dialogo.
- I testi di licenza sono generati da ciò che le build contengono davvero
  (`scripts/generate-notices.mjs`) e `scripts/check-packages.mjs` ispeziona i pacchetti
  finiti, non i sorgenti: un componente può rientrare da una dipendenza transitiva.

## Conseguenze

- Aggiornare DacFx richiede prima una versione di SqlServer.Types ridistribuibile o non
  richiesta. Le novità T-SQL successive alla 170.2.70 non sono riconosciute nei pacchetti.
- Su Linux IntelliSense richiede un download di circa 90 MB, anche per chi aggiorna.
- Chi usa Entra o gli strumenti Microsoft vede una volta il dialogo dei termini.
