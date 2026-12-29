import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ ask: vi.fn(), save: vi.fn(), revision: vi.fn(), settle: vi.fn(), shutdown: vi.fn(), flushSettings: vi.fn(), tabs: [] as { status: string }[] }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: mocks.ask }));
vi.mock("@/lib/session-restore", () => ({ saveNow: mocks.save, recoveryRevision: mocks.revision }));
vi.mock("@/lib/management-api", () => ({ management: { shutdown: mocks.shutdown } }));
vi.mock("@/stores/operations", () => ({ useOperations: { getState: () => ({ running: {} }) } }));
vi.mock("@/stores/queries", () => ({ useQueries: { getState: () => ({ tabs: mocks.tabs, settleAllTransactions: mocks.settle }) } }));
vi.mock("@/stores/settings", () => ({ flushSettings: mocks.flushSettings }));
import { settleBeforeExit } from "./exit";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.tabs = [];
  mocks.settle.mockResolvedValue(true);
  mocks.save.mockResolvedValue(false);
  mocks.revision.mockReturnValue(0);
  mocks.flushSettings.mockResolvedValue(undefined);
});

describe("closing with unavailable query tab recovery", () => {
  it("keeps the app and transactions open when the user chooses to keep working", async () => {
    mocks.ask.mockResolvedValue(false);
    expect(await settleBeforeExit()).toBe(false);
    expect(mocks.ask).toHaveBeenCalledWith(expect.stringContaining("could not be saved"), expect.anything());
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.shutdown).not.toHaveBeenCalled();
  });
  it("continues only after the user accepts closing without the recovery snapshot", async () => {
    mocks.ask.mockResolvedValue(true);
    expect(await settleBeforeExit()).toBe(true);
    expect(mocks.settle).toHaveBeenCalledOnce();
    expect(mocks.shutdown).toHaveBeenCalledOnce();
  });
  it("does not prompt when the snapshot was saved", async () => {
    mocks.save.mockResolvedValue(true);
    expect(await settleBeforeExit()).toBe(true);
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(mocks.flushSettings).toHaveBeenCalledOnce();
  });

  it("flushes edits made during shutdown and during the final save, without repeating shutdown", async () => {
    let text = "SELECT 1;";
    const saved: string[] = [];
    mocks.revision.mockImplementation(() => text.length);
    mocks.shutdown.mockImplementation(async () => { text += "SELECT 2;"; });
    mocks.save.mockImplementation(async () => {
      saved.push(text);
      if (saved.length === 2) text += "SELECT 3;";
      return true;
    });
    expect(await settleBeforeExit()).toBe(true);
    expect(saved).toEqual(["SELECT 1;", "SELECT 1;SELECT 2;", "SELECT 1;SELECT 2;SELECT 3;"]);
    expect(mocks.shutdown).toHaveBeenCalledOnce();
    expect(mocks.settle).toHaveBeenCalledOnce();
  });

  it("allows staying open if the newer snapshot cannot be written", async () => {
    mocks.save.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mocks.settle.mockImplementation(async () => {
      mocks.revision.mockReturnValue(1);
      return true;
    });
    mocks.ask.mockResolvedValue(false);
    expect(await settleBeforeExit()).toBe(false);
    expect(mocks.ask).toHaveBeenCalledOnce();
  });

  it("shares one in-flight exit flow across concurrent calls without duplicate prompts or shutdowns", async () => {
    let resolveAsk!: (value: boolean) => void;
    mocks.ask.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveAsk = resolve; }));
    const first = settleBeforeExit();
    const second = settleBeforeExit();
    await vi.waitFor(() => expect(mocks.ask).toHaveBeenCalledOnce());
    resolveAsk(true);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(mocks.ask).toHaveBeenCalledTimes(1);
    expect(mocks.flushSettings).toHaveBeenCalledTimes(1);
    expect(mocks.shutdown).toHaveBeenCalledTimes(1);
  });
});

describe("closing while a query executes", () => {
  it("asks first, and leaves the query alone when the user keeps working", async () => {
    mocks.save.mockResolvedValue(true);
    mocks.tabs = [{ status: "executing" }, { status: "ready" }];
    mocks.ask.mockResolvedValue(false);
    expect(await settleBeforeExit()).toBe(false);
    expect(mocks.ask).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("1 operation(s) are still running"), expect.anything());
    expect(mocks.settle).not.toHaveBeenCalled();

    mocks.ask.mockResolvedValue(true);
    expect(await settleBeforeExit()).toBe(true);
    expect(mocks.settle).toHaveBeenCalledOnce();
  });
});
