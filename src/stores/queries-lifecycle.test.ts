// The lifecycle of a Query Tab across operations that overlap: closing while
// it executes, switching database before Execute, losing its Session. The
// states and transitions are in docs/state-machines.md.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedConnection } from "@/lib/api";
import type { ExecutionEvent } from "@/lib/execution";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/components/ui/basic-toast", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  api: {
    openQuery: vi.fn(async () => ({ serverName: "dev1", version: "16.0", database: "DB_A" })),
    closeQuery: vi.fn(async () => {}),
    executeQuery: vi.fn(async () => "succeeded"),
    cancelQuery: vi.fn(async () => {}),
    useDatabase: vi.fn(async (_id: string, db: string) => db),
    endTransactions: vi.fn(async () => ({ remaining: 0, sessionClosed: null })),
  },
}));

const { api } = await import("@/lib/api");
const { toast } = await import("@/components/ui/basic-toast");
const { metadataRevision } = await import("@/lib/metadata-events");
const { useConnections } = await import("@/stores/connections");
const { useDialogs } = await import("@/stores/dialogs");
const { useQueries } = await import("@/stores/queries");

const select = { text: "SELECT 1", baseLine: 0 };
const confirmTransactions = vi.fn(async (): Promise<"commit" | "rollback" | "cancel"> => "rollback");
const tab = (id: string) => useQueries.getState().tabs.find((t) => t.id === id)!;
const patchTab = (id: string, patch: object) =>
  useQueries.setState((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));

async function openTab() {
  useConnections.setState({ connections: [] });
  await useQueries.getState().open("c1");
  const { tabs } = useQueries.getState();
  return tabs[tabs.length - 1].id;
}

const finished = (openTransactions: number, outcome: "succeeded" | "failed" | "cancelled" = "cancelled"): ExecutionEvent =>
  ({ type: "finished", outcome, elapsedMs: 5, database: "DB_A", openTransactions });

/** An Execution that runs until it is cancelled, as the Session's would. */
function runUntilCancelled(openTransactions: number) {
  vi.mocked(api.executeQuery).mockImplementationOnce((...args) => new Promise((resolve) => {
    vi.mocked(api.cancelQuery).mockImplementationOnce(async () => {
      setTimeout(() => {
        args[5].onmessage(finished(openTransactions));
        resolve("cancelled");
      }, 0);
    });
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  confirmTransactions.mockResolvedValue("rollback");
  useQueries.setState({ tabs: [], activeId: null });
  useDialogs.setState({ confirmTransactions });
});

describe("closing a Query Tab that executes", () => {
  it("asks about the transaction its script opened", async () => {
    const id = await openTab();
    runUntilCancelled(1);
    const run = useQueries.getState().execute(id, { text: "BEGIN TRAN; WAITFOR DELAY '01:00'", baseLine: 0 });
    expect(tab(id)).toMatchObject({ status: "executing", openTransactions: 0 });

    expect(await useQueries.getState().closeSafely(id)).toBe(true);
    await run;
    expect(confirmTransactions).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id, openTransactions: 1 })]);
    expect(api.endTransactions).toHaveBeenCalledExactlyOnceWith(id, false);
    expect(useQueries.getState().tabs).toEqual([]);
  });

  it("stops the Execution before ending an older transaction, which waits for the Session", async () => {
    const id = await openTab();
    patchTab(id, { openTransactions: 1 });
    runUntilCancelled(1);
    const run = useQueries.getState().execute(id, select);
    vi.mocked(api.endTransactions).mockImplementationOnce(async () => {
      // The Session's lock is the Execution's until it ends.
      expect(tab(id).status).toBe("ready");
      return { remaining: 0, sessionClosed: null };
    });
    expect(await useQueries.getState().closeSafely(id)).toBe(true);
    await run;
    expect(api.cancelQuery).toHaveBeenCalledExactlyOnceWith(id);
  });

  it("keeps the tab when the user cancels at the transaction prompt", async () => {
    const id = await openTab();
    runUntilCancelled(2);
    const run = useQueries.getState().execute(id, select);
    confirmTransactions.mockResolvedValueOnce("cancel");
    expect(await useQueries.getState().closeSafely(id)).toBe(false);
    await run;
    expect(tab(id)).toMatchObject({ status: "ready", openTransactions: 2 });
    expect(api.closeQuery).not.toHaveBeenCalled();
  });

  it("does not wait forever for a Server that never confirms the cancellation", async () => {
    vi.useFakeTimers();
    try {
      const id = await openTab();
      vi.mocked(api.executeQuery).mockImplementationOnce(() => new Promise(() => {}));
      void useQueries.getState().execute(id, select);
      const closing = useQueries.getState().closeSafely(id);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await closing).toBe(true);
      expect(toast.warning).toHaveBeenCalledOnce();
      expect(api.endTransactions).not.toHaveBeenCalled();
      expect(useQueries.getState().tabs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles every tab before exit, those still executing included", async () => {
    const idle = await openTab();
    const busy = await openTab();
    patchTab(idle, { openTransactions: 1 });
    runUntilCancelled(1);
    const run = useQueries.getState().execute(busy, select);
    expect(await useQueries.getState().settleAllTransactions()).toBe(true);
    await run;
    expect(confirmTransactions).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: idle }),
      expect.objectContaining({ id: busy, openTransactions: 1 }),
    ]);
    expect(api.endTransactions).toHaveBeenCalledTimes(2);
  });
});

describe("a lost Session", () => {
  const lost = { remaining: 0, sessionClosed: "The connection to the Server was lost." };

  it("leaves the tab disconnected after the Execution that finds out", async () => {
    const id = await openTab();
    vi.mocked(api.executeQuery).mockImplementationOnce(async (...args) => {
      args[5].onmessage(finished(0, "failed"));
      args[5].onmessage({ type: "sessionClosed", reason: "lost" });
      return "failed";
    });
    await useQueries.getState().execute(id, select);
    expect(tab(id)).toMatchObject({ status: "disconnected", error: "lost", openTransactions: 0, outcome: "failed" });
  });

  it("never keeps a tab from closing: the Server has rolled back already", async () => {
    const id = await openTab();
    patchTab(id, { openTransactions: 1 });
    vi.mocked(api.endTransactions).mockResolvedValueOnce(lost);
    expect(await useQueries.getState().closeSafely(id)).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(useQueries.getState().tabs).toEqual([]);
  });

  it("reports a Commit that could not happen once, then lets the tab close", async () => {
    const id = await openTab();
    patchTab(id, { openTransactions: 1 });
    confirmTransactions.mockResolvedValue("commit");
    vi.mocked(api.endTransactions).mockResolvedValueOnce(lost);
    expect(await useQueries.getState().closeSafely(id)).toBe(false);
    expect(toast.error).toHaveBeenCalledOnce();
    expect(tab(id)).toMatchObject({ status: "disconnected", openTransactions: 0 });
    expect(await useQueries.getState().closeSafely(id)).toBe(true);
    expect(confirmTransactions).toHaveBeenCalledOnce();
  });
});

describe("Execute after a database switch", () => {
  it("waits for the switch, so the script runs where the picker says", async () => {
    const id = await openTab();
    let resolve!: (db: string) => void;
    vi.mocked(api.useDatabase).mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const switching = useQueries.getState().useDatabase(id, "DB_B");
    vi.mocked(api.executeQuery).mockImplementationOnce(async () => {
      expect(tab(id).database).toBe("DB_B");
      throw "Remove explicit SHOWPLAN settings before requesting an estimated plan.";
    });
    const run = useQueries.getState().execute(id, select);
    await Promise.resolve();
    expect(api.executeQuery).not.toHaveBeenCalled();
    resolve("DB_B");
    await Promise.all([switching, run]);
    expect(api.executeQuery).toHaveBeenCalledOnce();
    // The run never reported a database: the switch's stands.
    expect(tab(id)).toMatchObject({ database: "DB_B", outcome: "failed", status: "ready" });
  });

  it("does not run the script in the old database when the switch fails", async () => {
    const id = await openTab();
    let reject!: (error: string) => void;
    vi.mocked(api.useDatabase).mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
    const switching = useQueries.getState().useDatabase(id, "DB_B");
    const run = useQueries.getState().execute(id, select);
    reject("The server principal is not able to access the database.");
    await Promise.all([switching, run]);
    expect(api.executeQuery).not.toHaveBeenCalled();
    expect(tab(id)).toMatchObject({ database: "DB_A", status: "ready" });

    await useQueries.getState().execute(id, select);
    expect(api.executeQuery).toHaveBeenCalledOnce();
  });
});

describe("the catalog after a script that changes objects", () => {
  it.each(["succeeded", "failed", "cancelled"] as const)("is read again when it %s: its first Batches may have run", async (outcome) => {
    const id = await openTab();
    const before = metadataRevision();
    vi.mocked(api.executeQuery).mockImplementationOnce(async (...args) => {
      args[5].onmessage(finished(0, outcome));
      return outcome;
    });
    await useQueries.getState().execute(id, { text: "CREATE TABLE dbo.t (x int);\nGO\nSELECT 1/0;", baseLine: 0 });
    expect(metadataRevision()).toBeGreaterThan(before);
  });
});

describe("reconnecting a disconnected tab", () => {
  const connection: SavedConnection = {
    id: "c1", name: "Dev", group: null, server: "dev1", authentication: { kind: "windows" }, defaultDatabase: null,
    environment: "development", encrypt: "mandatory", trustServerCertificate: false,
  };

  it("opens one new Session on the tab, in its database, and never runs its SQL", async () => {
    const id = await openTab();
    useConnections.setState({ connections: [{ ...connection, environment: "production" }] });
    patchTab(id, { status: "disconnected", error: "lost", database: "DB_B", environment: "development", messages: [{ text: "kept", isError: false }] });
    vi.mocked(api.openQuery).mockClear().mockResolvedValueOnce({ serverName: "dev1", version: "16.0", database: "DB_B" });
    await Promise.all([useQueries.getState().reconnect(id), useQueries.getState().reconnect(id)]);
    expect(api.openQuery).toHaveBeenCalledExactlyOnceWith(id, "c1", "DB_B");
    // The guard follows the connection the new Session was opened with.
    expect(tab(id)).toMatchObject({ status: "ready", error: null, database: "DB_B", sessionRevision: 1,
      environment: "production", messages: [{ text: "kept", isError: false }] });
    expect(api.executeQuery).not.toHaveBeenCalled();
    await useQueries.getState().reconnect(id);
    expect(api.openQuery).toHaveBeenCalledOnce();
  });

  it("goes back to the Saved Connection after a :connect, and can be tried again", async () => {
    const id = await openTab();
    patchTab(id, { status: "disconnected", database: "OnlyOnTheOtherServer", metadataAvailable: false });
    vi.mocked(api.openQuery).mockClear().mockRejectedValueOnce("unreachable");
    await useQueries.getState().reconnect(id);
    expect(tab(id)).toMatchObject({ status: "disconnected", error: "unreachable" });
    await useQueries.getState().reconnect(id);
    expect(api.openQuery).toHaveBeenNthCalledWith(2, id, "c1", null);
    expect(tab(id)).toMatchObject({ status: "ready", database: "DB_A" });
    expect(tab(id).metadataAvailable).toBeUndefined();
  });

  it("closes a Session that opens after its tab was closed", async () => {
    const id = await openTab();
    patchTab(id, { status: "disconnected" });
    let finish!: () => void;
    vi.mocked(api.openQuery).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ serverName: "dev1", version: "16.0", database: "DB_A" });
    }));
    const reconnecting = useQueries.getState().reconnect(id);
    await useQueries.getState().close(id);
    finish();
    await reconnecting;
    expect(api.closeQuery).toHaveBeenCalledTimes(2);
    expect(useQueries.getState().tabs).toEqual([]);
  });
});
