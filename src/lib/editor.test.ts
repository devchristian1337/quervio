import { afterEach, describe, expect, it, vi } from "vitest";

const tauriWriteText = vi.fn(async () => {});
const tauriReadText = vi.fn(async () => "");

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args: { text: string }) =>
    command === "clipboard_write" ? (tauriWriteText as (text: string) => Promise<void>)(args.text) : tauriReadText(),
  Channel: class {},
}));

const { copySelection, cutSelection, pasteClipboard, registerEditor } = await import("@/lib/editor");

afterEach(() => {
  registerEditor(null);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("editor clipboard helpers", () => {
  it("uses navigator.clipboard.writeText outside Tauri instead of invoking Rust", async () => {
    const browserWriteText = vi.fn(async () => {});
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText: browserWriteText } });

    const model = { getValueInRange: () => "SELECT 1;" };
    const editor = {
      getSelection: () => ({ isEmpty: () => false }),
      getModel: () => model,
    };
    registerEditor(editor as never);

    await copySelection();
    expect(browserWriteText).toHaveBeenCalledWith("SELECT 1;");
    expect(tauriWriteText).not.toHaveBeenCalled();
  });

  it("does not edit a different model if the active editor model switches during async cut", async () => {
    let finishCopy!: () => void;
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn(() => new Promise<void>((r) => { finishCopy = r; })) },
    });

    const modelA = { getValueInRange: () => "SELECT 1;", getVersionId: () => 1 };
    const modelB = { getValueInRange: () => "SELECT 2;", getVersionId: () => 1 };
    let activeModel = modelA;
    const executeEdits = vi.fn();
    const editor = {
      getSelection: () => ({ isEmpty: () => false }),
      getModel: () => activeModel,
      executeEdits,
      pushUndoStop: vi.fn(),
      focus: vi.fn(),
    };
    registerEditor(editor as never);

    const cutting = cutSelection();
    activeModel = modelB;
    finishCopy();
    await cutting;

    expect(executeEdits).not.toHaveBeenCalled();
  });

  it("keeps the copied text but never deletes a stale range after another edit", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { metadata: {} } });
    let version = 1;
    const model = { getValueInRange: () => "SELECT 1;", getVersionId: () => version };
    const editor = {
      getSelection: () => ({ isEmpty: () => false }), getModel: () => model,
      executeEdits: vi.fn(), pushUndoStop: vi.fn(), focus: vi.fn(),
    };
    registerEditor(editor as never);
    const cutting = cutSelection();
    version++;
    await cutting;
    expect(tauriWriteText).toHaveBeenCalledWith("SELECT 1;");
    expect(editor.executeEdits).not.toHaveBeenCalled();
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it("pastes only into the original tab while its text and selection are unchanged", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { metadata: {} } });
    tauriReadText.mockResolvedValue("SELECT 2;");
    let version = 1;
    let model = { getVersionId: () => version };
    let column = 1;
    const editor = {
      getModel: () => model,
      getSelection: () => ({ column, equalsSelection(other: { column: number }) { return this.column === other.column; } }),
      trigger: vi.fn(), focus: vi.fn(),
    };
    registerEditor(editor as never);
    const switching = pasteClipboard();
    model = { ...model };
    await switching;
    const editing = pasteClipboard();
    version++;
    await editing;
    const moving = pasteClipboard();
    column++;
    await moving;
    expect(editor.trigger).not.toHaveBeenCalled();
    expect(editor.focus).not.toHaveBeenCalled();
    await pasteClipboard();
    expect(editor.trigger).toHaveBeenCalledWith("keyboard", "paste", { text: "SELECT 2;" });
  });
});
