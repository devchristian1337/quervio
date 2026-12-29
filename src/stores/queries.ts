// Query Tabs: each owns one Session on the Rust side (src-tauri/src/query.rs).
// The script text lives in the tab's Monaco model, not here.
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { toast } from "@/components/ui/basic-toast";
import { api, displayName, errorMessage, type Environment, type SavedConnection, type ScriptCheck, type ServerInfo } from "@/lib/api";
import { useConnections } from "@/stores/connections";
import { useDialogs } from "@/stores/dialogs";
import { executeOptions, useSettings } from "@/stores/settings";
import type { ColumnKind, ExecutionEvent, Outcome } from "@/lib/execution";
import { useSqlcmdConfirmation } from "@/stores/sqlcmd";
import {invalidateCatalog} from "@/lib/metadata-events";
import { savedDatabase } from "@/lib/tab-context";
import { decodeWindow, forgetFirstBlocks, rememberFirstBlock, ROW_BLOCK } from "@/lib/results";

export interface MessageLine {
  text: string;
  isError: boolean;
  header?: string | null;
  line?: number | null;
}

export interface ResultSetSummary {
  index: number;
  columns: string[];
  kinds: ColumnKind[];
  /** Rows read so far; grows while the Result Set streams. */
  rows: number;
  done: boolean;
}

export type TabStatus = "connecting" | "ready" | "executing" | "disconnected";

export interface QueryTab {
  id: string;
  title: string;
  connectionId: string;
  /** Display context captured when this Session opened; editing its Saved Connection leaves it unchanged. */
  connectionName: string;
  login: string | null;
  /** Changes when SQLCMD replaces the Session, invalidating its database menu. */
  sessionRevision: number;
  /** The Environment of the Saved Connection when the Session was opened. */
  environment: Environment | null;
  status: TabStatus;
  error: string | null;
  server: ServerInfo | null;
  database: string | null;
  openTransactions: number;
  messages: MessageLine[];
  /** Some message is an error; kept here so the tab need not scan every line. */
  hasErrors?: boolean;
  resultSets: ResultSetSummary[];
  outcome: Outcome | null;
  /** Bumped when an Execution's output replaces the last one's, so grids drop rows cached from it. */
  runId: number;
  /** A new Execution runs but its output does not show yet: Rust already keeps its rows, not the ones on screen. */
  outputReplaced?: boolean;
  /** The Execution has run longer than LONG_RUN_MS: only then does the UI show it running. */
  longRunning: boolean;
  startedAt: number | null;
  elapsedMs: number | null;
  view: "results" | "messages" | "plans";
  planMode?: "none" | "estimated" | "actual";
  plans?: string[];
  sqlcmdMode?: boolean;
  metadataAvailable?: boolean;
  /** Text the tab's editor starts with (restored, opened from a file or scripted). */
  initialText: string;
  /** The .sql file the tab was opened from or saved to. */
  filePath: string | null;
  /** Edited since it was opened or last saved. */
  dirty: boolean;
}

export interface OpenOptions {
  sqlcmdMode?: boolean;
  planMode?: "none" | "estimated" | "actual";
  title?: string;
  text?: string;
  filePath?: string | null;
  dirty?: boolean;
  /** Run the text as soon as the Session is open (Select Top 1000 Rows). */
  execute?: boolean;
  /** Bring the new tab to the front (default true). */
  activate?: boolean;
}

/** The script to run: the editor's selection or its whole text. */
export interface Script {
  text: string;
  /** Zero-based editor line where `text` starts. */
  baseLine: number;
}

interface QueriesState {
  tabs: QueryTab[];
  activeId: string | null;
  open: (connectionId: string, database?: string | null, options?: OpenOptions) => Promise<void>;
  /** Whether the Results/Messages pane is shown (Ctrl+R). */
  resultsVisible: boolean;
  toggleResults: () => void;
  /** Activates the next (1) or previous (-1) tab. */
  cycle: (step: 1 | -1) => void;
  setDirty: (id: string, dirty: boolean) => void;
  markSaved: (id: string, filePath: string, dirty: boolean) => void;
  /** Opens a new Session for a disconnected tab, on its Saved Connection. */
  reconnect: (id: string) => Promise<void>;
  close: (id: string) => Promise<void>;
  activate: (id: string) => void;
  setView: (id: string, view: QueryTab["view"]) => void;
  setPlanMode: (id: string, mode: NonNullable<QueryTab["planMode"]>) => void;
  setSqlcmdMode: (id: string, mode: boolean) => void;
  execute: (id: string, script: Script) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  useDatabase: (id: string, database: string) => Promise<void>;
  /** Closes the tab, first asking what to do with open transactions. */
  closeSafely: (id: string, canClose?: () => boolean) => Promise<boolean>;
  /** Ends open transactions in every tab, asking once; false if the user cancels. */
  settleAllTransactions: () => Promise<boolean>;
}

let counter = 0;

/**
 * The Environment the Production guard uses for a tab: the one its Session
 * was opened with, since editing or deleting the Saved Connection leaves the
 * Session on its Server, or Production if the connection says so now.
 */
export function tabEnvironment(tab: QueryTab, connections: SavedConnection[]): Environment | null {
  const current = connections.find((c) => c.id === tab.connectionId)?.environment ?? null;
  return current === "production" ? current : (tab.environment ?? current);
}

export function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

/** Commits or rolls back the tabs' transactions; false (with a toast) if any fails. */
async function endTransactions(tabs: QueryTab[], commit: boolean) {
  let lost = 0;
  for (const tab of tabs) {
    try {
      const { remaining, sessionClosed } = await api.endTransactions(tab.id, commit);
      const closed = sessionClosed ? { status: "disconnected" as const, error: sessionClosed } : {};
      useQueries.setState((s) => ({
        tabs: s.tabs.map((t) => (t.id === tab.id ? { ...t, openTransactions: remaining, ...closed } : t)),
      }));
      if (sessionClosed) {
        // The Server has rolled back already: only a Commit did not get its way.
        if (commit) throw new Error(sessionClosed);
        lost++;
        continue;
      }
      if (remaining > 0) throw new Error(`${remaining} transaction(s) are still open`);
    } catch (error) {
      toast.error(`${commit ? "Commit" : "Rollback"} failed in ${tab.title}`, { description: errorMessage(error) });
      return false;
    }
  }
  if (lost < tabs.length) toast.success(commit ? "Transactions committed" : "Transactions rolled back");
  return true;
}

/** How long an Execution runs before the UI shows it running. */
const LONG_RUN_MS = 300;
/** How often streamed messages are added to the tab. */
const MESSAGE_FLUSH_MS = 16;
/** Past this many lines, less often: each flush copies the list. */
const MESSAGE_FLUSH_SLOW_AFTER = 1000;
const MESSAGE_FLUSH_SLOW_MS = 100;

/** Reads the first rows of each Result Set of a quick Execution for the run about to be shown. */
async function readFirstBlocks(id: string, sets: ResultSetSummary[]) {
  const tab = useQueries.getState().tabs.find((t) => t.id === id);
  if (!tab) return;
  const runId = tab.runId + 1;
  await Promise.all(
    sets.filter((set) => set.rows > 0).map(async (set) => {
      try {
        const rows = decodeWindow(await api.resultRows(id, set.index, 0, ROW_BLOCK));
        // The tab may have closed while reading; never repopulate a forgotten cache.
        if (useQueries.getState().tabs.some((t) => t.id === id)) {
          rememberFirstBlock(id, runId, set.index, rows);
        }
      } catch {
        // The grid reads them itself.
      }
    }),
  );
}

/** Tabs whose Execute is past its "ready" check and still being prepared. */
const starting = new Set<string>();
/** The Execution of each tab, until its tab has settled on the outcome. */
const running = new Map<string, Promise<void>>();
/** The database switches of each tab still under way: whether the last one worked. */
const switching = new Map<string, Promise<boolean>>();
/** How long closing waits for a cancelled Execution to stop. */
const STOP_TIMEOUT_MS = 10_000;

/**
 * Cancels a tab's Execution and waits for it: only then are its open
 * transactions known, and its Session free to end them. False when the
 * Server does not confirm in time.
 */
async function stopExecution(id: string): Promise<boolean> {
  const run = running.get(id);
  if (!run) return true;
  void api.cancelQuery(id).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = await Promise.race([
    run.then(() => true),
    new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), STOP_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  return stopped;
}

/** Monotonic per-tab revision for USE database calls so stale responses cannot overwrite newer ones. */
const databaseSwitchRevision = new Map<string, number>();

function bumpDatabaseSwitchRevision(id: string): number {
  const next = (databaseSwitchRevision.get(id) ?? 0) + 1;
  databaseSwitchRevision.set(id, next);
  return next;
}

type Prepared = { allowDestructive: boolean; sqlcmdToken: string | null };

/**
 * The approvals an Execution needs before it runs: the expanded SQLCMD
 * script, and on Production its Destructive Statements. Null when the user
 * declines or preparing fails. Without anything to ask it answers at once,
 * so a plain Execution shows itself running in the same tick.
 */
function prepareExecution(tab: QueryTab, script: { text: string; baseLine: number }): Prepared | null | Promise<Prepared | null> {
  // On Production, Destructive Statements need an explicit go-ahead.
  // The Session checks it again on its own side unless allowed here.
  const confirm = useSettings.getState().settings.query.confirmDestructive;
  if (tab.sqlcmdMode) return prepareSqlcmd(tab, script, confirm);
  if (tab.planMode !== "estimated" && confirm && tabEnvironment(tab, useConnections.getState().connections) === "production") {
    return confirmProduction(tab, script);
  }
  return { allowDestructive: !confirm, sqlcmdToken: null };
}

function confirmDestructive(tab: QueryTab, check: ScriptCheck) {
  return useDialogs.getState().confirmDestructive({
    tabTitle: tab.title,
    connectionName: tab.connectionName || tab.server?.serverName || tab.title,
    check,
  });
}

async function confirmProduction(tab: QueryTab, script: { text: string; baseLine: number }): Promise<Prepared | null> {
  const check = await api.checkScript(script.text, script.baseLine);
  if (check.findings.length === 0 && !check.uncertain) return { allowDestructive: false, sqlcmdToken: null };
  return await confirmDestructive(tab, check) ? { allowDestructive: true, sqlcmdToken: null } : null;
}

/** Reviews the expanded script; a preview left unused is discarded at once. */
async function prepareSqlcmd(tab: QueryTab, script: { text: string; baseLine: number }, confirm: boolean): Promise<Prepared | null> {
  const id = tab.id;
  let token: string | null = null;
  const discard = () => {
    if (token) void api.sqlcmdDiscard(id, token).catch(() => {});
    return null;
  };
  try {
    let preview = await api.sqlcmdPrepare(id, script.text, tab.filePath, script.baseLine);
    if (preview.kind === "fileAccessRequired") {
      if (!await useSqlcmdConfirmation.getState().ask(script.text, false, "fileAccess")) return null;
      if (!useQueries.getState().tabs.some((t) => t.id === id)) return null;
      preview = await api.sqlcmdPrepare(id, script.text, tab.filePath, script.baseLine, true);
    }
    if (preview.kind !== "ready") throw new Error("SQLCMD file access was not authorized.");
    token = preview.token;
    if (!useQueries.getState().tabs.some((t) => t.id === id)) return discard();
    if (!await useSqlcmdConfirmation.getState().ask(preview.script, preview.hasLocalCommands)) return discard();
    if (!useQueries.getState().tabs.some((t) => t.id === id)) return discard();
    // Production (including connections promoted to Production after the tab opened),
    // or a :connect that may reach any server.
    const hasDestructive = preview.destructive.findings.length > 0 || preview.destructive.uncertain;
    const needsConfirmation =
      preview.needsConfirmation ||
      (hasDestructive && tabEnvironment(tab, useConnections.getState().connections) === "production");
    if (confirm && needsConfirmation) {
      return await confirmDestructive(tab, preview.destructive) ? { allowDestructive: true, sqlcmdToken: token } : discard();
    }
    return { allowDestructive: !confirm, sqlcmdToken: token };
  } catch (error) {
    discard();
    toast.error("SQLCMD preparation failed", { description: errorMessage(error) });
    return null;
  }
}

export const useQueries = create<QueriesState>((set, get) => {
  const patch = (id: string, change: Partial<QueryTab> | ((tab: QueryTab) => Partial<QueryTab>)) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...(typeof change === "function" ? change(t) : change) } : t)),
    }));

  /** Opens a tab's Session: "connecting" becomes "ready", or "disconnected" with the reason. */
  const connect = async (id: string, connectionId: string, database: string | null, environment: Environment | null) => {
    try {
      const server = await api.openQuery(id, connectionId, database);
      if (!get().tabs.some((t) => t.id === id)) {
        // The first close may have reached Rust before query_open registered
        // its Session. Close again after that registration has completed.
        try { await api.closeQuery(id); }
        catch (error) { toast.error("Could not close the completed connection", { description: errorMessage(error) }); }
        return false;
      }
      patch(id, (tab) => ({ status: "ready", server, database: server.database, environment,
        connectionName: server.connectionName ?? tab.connectionName,
        login: server.login ?? tab.login }));
      return true;
    } catch (error) {
      patch(id, { status: "disconnected", error: errorMessage(error) });
      return false;
    }
  };

  return {
    tabs: [],
    activeId: null,
    resultsVisible: true,

    toggleResults: () => set((s) => ({ resultsVisible: !s.resultsVisible })),

    cycle: (step) => {
      const { tabs, activeId } = get();
      if (tabs.length < 2) return;
      const index = tabs.findIndex((t) => t.id === activeId);
      const next = index === -1 ? (step > 0 ? 0 : tabs.length - 1) : (index + step + tabs.length) % tabs.length;
      set({ activeId: tabs[next].id });
    },

    setDirty: (id, dirty) => {
      if (get().tabs.find((t) => t.id === id)?.dirty !== dirty) patch(id, { dirty });
    },

    markSaved: (id, filePath, dirty) => patch(id, { filePath, dirty, title: fileName(filePath) }),

    open: async (connectionId, database = null, options = {}) => {
      // Restored "Query 7" keeps new tabs numbering after it.
      const number = /^Query (\d+)$/.exec(options.title ?? "");
      counter = number ? Math.max(counter, Number(number[1])) : counter + 1;
      const id = crypto.randomUUID();
      const text = options.text ?? "";
      const connection = useConnections.getState().connections.find((c) => c.id === connectionId);
      const tab: QueryTab = {
        id,
        title: options.title ?? (options.filePath ? fileName(options.filePath) : `Query ${counter}`),
        connectionId,
        connectionName: connection ? displayName(connection) : "",
        login: connection?.authentication.kind === "sql" ? connection.authentication.userName
          : connection?.authentication.kind === "entra" ? "Microsoft Entra" : connection ? "Windows" : null,
        sessionRevision: 0,
        environment: connection?.environment ?? null,
        status: "connecting",
        error: null,
        server: null,
        database,
        openTransactions: 0,
        messages: [],
        resultSets: [],
        outcome: null,
        runId: 0,
        longRunning: false,
        startedAt: null,
        elapsedMs: null,
        view: "messages",
        initialText: text,
        filePath: options.filePath ?? null,
        dirty: options.dirty ?? false,
        sqlcmdMode: options.sqlcmdMode ?? false,
        planMode: options.planMode ?? "none",
      };
      set((s) => ({ tabs: [...s.tabs, tab], activeId: options.activate === false ? s.activeId : id }));
      if (!(await connect(id, connectionId, database, tab.environment))) return;
      if (options.execute) await get().execute(id, { text, baseLine: 0 });
    },

    reconnect: async (id) => {
      const tab = get().tabs.find((t) => t.id === id);
      if (tab?.status !== "disconnected") return;
      const connection = useConnections.getState().connections.find((c) => c.id === tab.connectionId);
      patch(id, { status: "connecting", error: null, openTransactions: 0 });
      if (!(await connect(id, tab.connectionId, savedDatabase(tab), connection?.environment ?? tab.environment))) return;
      // On the Saved Connection again, wherever SQLCMD had taken the tab.
      patch(id, (t) => ({ sessionRevision: t.sessionRevision + 1, metadataAvailable: undefined }));
    },

    close: async (id) => {
      const tabs = get().tabs;
      const index = tabs.findIndex((t) => t.id === id);
      if (index === -1) return;
      const remaining = tabs.filter((t) => t.id !== id);
      const activeId =
        get().activeId === id ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null) : get().activeId;
      set({ tabs: remaining, activeId });
      databaseSwitchRevision.delete(id);
      running.delete(id);
      forgetFirstBlocks(id);
      await api.closeQuery(id);
    },

    activate: (id) => set({ activeId: id }),

    setView: (id, view) => patch(id, { view }),
    setPlanMode: (id, planMode) => patch(id, planMode === "none" ? { planMode } : { planMode, sqlcmdMode: false }),
    setSqlcmdMode: (id, sqlcmdMode) => patch(id, { sqlcmdMode, planMode: "none" }),

    execute: async (id, script) => {
      let tab = get().tabs.find((t) => t.id === id);
      if (!tab || tab.status !== "ready" || script.text.trim() === "") return;
      // The checks below await the backend and dialogs while the tab is still
      // "ready": a second Execute meanwhile must not start another run.
      if (starting.has(id)) return;
      starting.add(id);
      let prepared: Prepared | null;
      let settled = () => {};
      try {
        // After a database chosen just before: the script runs where the
        // picker says, or not at all if the switch failed.
        const switched = switching.get(id);
        if (switched && !(await switched)) {
          if (get().tabs.some((t) => t.id === id)) toast.error("The script was not run", { description: "Its database could not be selected." });
          return;
        }
        tab = get().tabs.find((t) => t.id === id);
        if (!tab) return;
        const pending = prepareExecution(tab, script);
        prepared = pending instanceof Promise ? await pending : pending;
        // The tab may have closed while awaiting checkScript, sqlcmdPrepare or confirmation dialogs.
        if (prepared && !get().tabs.some((t) => t.id === id)) {
          if (prepared.sqlcmdToken) void api.sqlcmdDiscard(id, prepared.sqlcmdToken).catch(() => {});
          prepared = null;
        }
        // Executing from here on, before another Execute can see "ready".
        if (prepared) {
          patch(id, { status: "executing", longRunning: false, error: null, outputReplaced: true });
          running.set(id, new Promise((resolve) => { settled = resolve; }));
        }
      } finally {
        starting.delete(id);
      }
      if (!prepared) return;
      const { allowDestructive, sqlcmdToken } = prepared;
      const { sqlcmdMode, planMode = "none" } = tab;
      // A quick Execution replaces the last output in one step, with its
      // grids' first rows already read: nothing in between is drawn. Past
      // LONG_RUN_MS the UI shows it running and its output streams in.
      // Executing blocks a second run from the start.
      const startedAt = Date.now();
      // The output gathered while the last one stays on screen; null once shown.
      let staged: Partial<QueryTab> | null = { messages: [], hasErrors: false, resultSets: [], plans: [] };
      const output = (update: (t: QueryTab) => Partial<QueryTab>) => {
        if (!staged) return patch(id, update);
        const current = get().tabs.find((t) => t.id === id);
        if (current) staged = { ...staged, ...update({ ...current, ...staged }) };
      };
      const show = () => {
        if (!staged) return;
        const shown = staged;
        staged = null;
        // The outcome and time stay until this run's own replace them.
        patch(id, (t) => ({ ...shown, runId: t.runId + 1, startedAt, outputReplaced: false }));
      };
      const longRun = setTimeout(() => {
        const finished = staged?.outcome != null;
        show();
        if (!finished) {
          patch(id, (t) => (t.status === "executing" ? { longRunning: true, outcome: null, elapsedMs: null } : {}));
        }
      }, LONG_RUN_MS);

      // Messages and row counts are added about once a frame, not one copy of
      // the list per line: ten thousand PRINTs would copy it ten thousand times.
      // A timer, not requestAnimationFrame: that one stops in a hidden window.
      let queued: MessageLine[] = [];
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushMessages = () => {
        if (flushTimer !== null) clearTimeout(flushTimer);
        flushTimer = null;
        if (queued.length === 0) return;
        const lines = queued;
        queued = [];
        output((t) => ({
          messages: [...t.messages, ...lines],
          hasErrors: t.hasErrors === true || lines.some((line) => line.isError),
        }));
      };
      const queueMessage = (line: MessageLine) => {
        queued.push(line);
        if (flushTimer === null) {
          const shownLines = staged ? (staged.messages?.length ?? 0) : (get().tabs.find((t) => t.id === id)?.messages.length ?? 0);
          flushTimer = setTimeout(flushMessages, shownLines > MESSAGE_FLUSH_SLOW_AFTER ? MESSAGE_FLUSH_SLOW_MS : MESSAGE_FLUSH_MS);
        }
      };
      const rowsAffected = (count: number): MessageLine => ({
        text: `(${count} row${count === 1 ? "" : "s"} affected)`,
        isError: false,
      });

      const channel = new Channel<ExecutionEvent>();
      channel.onmessage = (event) => {
        // Everything else lands after the lines that came before it.
        if (event.type !== "message" && event.type !== "rowsAffected" && event.type !== "messages") flushMessages();
        switch (event.type) {
          case "sessionClosed":
            patch(id,{status:"disconnected",error:event.reason,openTransactions:0});
            break;
          case "sessionChanged":
            patch(id, (current) => ({server: event.server, database: event.server.database,
              connectionName: event.connectionName ?? event.server.serverName, login: event.server.login ?? null,
              sessionRevision: current.sessionRevision + 1, environment: "production", metadataAvailable: !!event.connectionId,
              ...(event.connectionId ? {connectionId: event.connectionId} : {})}));
            break;
          case "plan":
            output((t) => ({ plans: [...(t.plans ?? []), event.xml], view: "plans" }));
            break;
          case "message":
            queueMessage(event);
            break;
          case "rowsAffected":
            queueMessage(rowsAffected(event.count));
            break;
          case "messages":
            for (const item of event.items) queueMessage(item.type === "message" ? item : rowsAffected(item.count));
            break;
          case "resultSetStarted":
            output((t) => ({
              resultSets: [
                ...t.resultSets,
                {
                  index: event.index,
                  columns: event.columns.map((c) => c.name),
                  kinds: event.columns.map((c) => c.kind),
                  rows: 0,
                  done: false,
                },
              ],
              view: "results",
            }));
            break;
          case "resultSetRows":
          case "resultSetFinished": {
            const done = event.type === "resultSetFinished";
            output((t) => ({
              resultSets: t.resultSets.map((r) => (r.index === event.index ? { ...r, rows: event.rows, done } : r)),
            }));
            break;
          }
          case "finished":
            // Whatever the outcome: the Batches before an error have run.
            if (sqlcmdMode || /^\s*(CREATE|ALTER|DROP)\b/im.test(script.text)) invalidateCatalog();
            output((t) => ({
              outcome: event.outcome,
              elapsedMs: event.elapsedMs,
              database: event.database,
              openTransactions: event.openTransactions,
              messages:
                t.messages.length === 0 && event.outcome === "succeeded"
                  ? [{ text: "Commands completed successfully.", isError: false }]
                  : t.messages,
              // Errors are easy to miss behind a grid or a plan: show them, like SSMS.
              view: event.outcome === "failed" ? "messages"
                : (t.plans?.length ?? 0) > 0 ? "plans"
                : event.outcome === "succeeded" && t.resultSets.length > 0 ? "results" : "messages",
            }));
            break;
          case "batchStarted":
            break;
        }
      };
      try {
        if (sqlcmdToken) await api.sqlcmdExecute(id, sqlcmdToken, allowDestructive, executeOptions(), channel);
        else await api.executeQuery(id, script.text, script.baseLine, { ...executeOptions(), planMode }, allowDestructive, channel);
      } catch (error) {
        flushMessages();
        output((t) => ({
          messages: [...t.messages, { text: errorMessage(error), isError: true }],
          hasErrors: true,
          outcome: "failed",
          elapsedMs: Date.now() - startedAt,
          view: "messages",
        }));
      } finally {
        clearTimeout(longRun);
        flushMessages();
        if (staged && get().tabs.some((t) => t.id === id)) await readFirstBlocks(id, staged.resultSets ?? []);
        show();
        patch(id, (t) => ({ status: t.status === "executing" ? "ready" : t.status, longRunning: false }));
        running.delete(id);
        settled();
      }
    },

    cancel: async (id) => {
      await api.cancelQuery(id);
    },

    useDatabase: async (id, database) => {
      // Not while an Execution is being prepared or running, even before it shows itself running.
      if (starting.has(id) || get().tabs.find((t) => t.id === id)?.status !== "ready") return;
      const revision = bumpDatabaseSwitchRevision(id);
      const run = (async () => {
        try {
          const current = await api.useDatabase(id, database);
          if (databaseSwitchRevision.get(id) === revision && get().tabs.some((t) => t.id === id)) {
            patch(id, { database: current });
          }
          return true;
        } catch (error) {
          if (databaseSwitchRevision.get(id) === revision) {
            toast.error("Could not switch database", { description: errorMessage(error) });
          }
          return false;
        }
      })();
      // Execute waits for all of them: the Session takes them one at a time.
      const pending = Promise.all([switching.get(id), run]).then(([, last]) => last);
      switching.set(id, pending);
      void pending.then(() => { if (switching.get(id) === pending) switching.delete(id); });
      await run;
    },

    closeSafely: async (id, canClose = () => true) => {
      // Again after each step that waits: another Execution may have started.
      for (;;) {
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab) return true;
        if (running.has(id)) {
          if (await stopExecution(id)) continue;
          toast.warning(`${tab.title} was closed while its query was still stopping`, {
            description: "The Server rolls back what it left open.",
          });
          break;
        }
        if (!(tab.openTransactions > 0)) break;
        const choice = await useDialogs.getState().confirmTransactions([tab]);
        if (choice === "cancel" || !(await endTransactions([tab], choice === "commit"))) return false;
      }
      if (!canClose()) return false;
      await get().close(id);
      return true;
    },

    settleAllTransactions: async () => {
      // One that does not stop in time cannot be asked about its transactions,
      // and must not hold up the exit: closing its Session ends them.
      await Promise.all([...running.keys()].map(stopExecution));
      const open = get().tabs.filter((t) => t.openTransactions > 0 && !running.has(t.id));
      if (open.length === 0) return true;
      const choice = await useDialogs.getState().confirmTransactions(open);
      return choice !== "cancel" && endTransactions(open, choice === "commit");
    },
  };
});
