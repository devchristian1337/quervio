// The single Monaco editor shared by all Query Tabs (one model per tab),
// reachable from shortcuts and the Messages panel without prop drilling.
import type * as Monaco from "monaco-editor";
import type { editor } from "monaco-editor";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { Script } from "@/stores/queries";

let current: editor.IStandaloneCodeEditor | null = null;
let monaco: typeof Monaco | null = null;

export function registerEditor(instance: editor.IStandaloneCodeEditor | null) {
  current = instance;
}

export function registerMonaco(api: typeof Monaco) {
  monaco = api;
}

// The editor's context menu clipboard commands. Monaco's own read the
// clipboard with navigator.clipboard, which WebView2 refuses, and only run
// while the editor has the keyboard focus, which the menu has taken.

export function hasSelection(): boolean {
  return !(current?.getSelection()?.isEmpty() ?? true);
}

export async function copySelection() {
  const selection = current?.getSelection();
  const model = current?.getModel();
  if (!selection || selection.isEmpty() || !model) return;
  const text = model.getValueInRange(selection);
  if (inTauri()) await writeText(text);
  else await navigator.clipboard.writeText(text);
}

export async function cutSelection() {
  const editor = current;
  const model = editor?.getModel();
  const selection = editor?.getSelection();
  if (!editor || !model || !selection || selection.isEmpty()) return;
  const version = model.getVersionId();
  await copySelection();
  // The range belongs to the version we copied. Never delete newer text.
  if (current !== editor || editor.getModel() !== model || model.getVersionId() !== version) return;
  editor.executeEdits("cut", [{ range: selection, text: "" }]);
  editor.pushUndoStop();
  editor.focus();
}

export async function pasteClipboard() {
  const editor = current;
  const model = editor?.getModel();
  const selection = editor?.getSelection();
  if (!editor || !model || !selection) return;
  const version = model.getVersionId();
  const text = inTauri() ? await readText() : await navigator.clipboard.readText();
  if (!text || current !== editor || editor.getModel() !== model || model.getVersionId() !== version) return;
  if (!editor.getSelection()?.equalsSelection(selection)) return;
  editor.focus();
  editor.trigger("keyboard", "paste", { text });
}

export function selectAll() {
  const model = current?.getModel();
  if (!current || !model) return;
  current.setSelection(model.getFullModelRange());
  current.focus();
}

/** Monaco's Format Selection or Format Document (see SqlEditor.tsx). */
export function formatInEditor(selectionOnly: boolean) {
  current?.focus();
  void current?.getAction(selectionOnly ? "editor.action.formatSelection" : "editor.action.formatDocument")?.run();
}

// Absent in a plain browser and in the dev mock.
function inTauri() {
  return Boolean((window as { __TAURI_INTERNALS__?: { metadata?: unknown } }).__TAURI_INTERNALS__?.metadata);
}

/** Dismiss completion and read the selection, or the whole script, for execution. */
export function scriptForExecution(): Script | null {
  const model = current?.getModel();
  if (!current || !model) return null;
  // App execution keeps editor focus, so Monaco never gets a blur or the
  // captured shortcut. Cancel suggestions without inserting the selected item.
  current.trigger("quervio", "hideSuggestWidget", {});
  const selection = current.getSelection();
  if (selection && !selection.isEmpty()) {
    return { text: model.getValueInRange(selection), baseLine: selection.startLineNumber - 1 };
  }
  return { text: model.getValue(), baseLine: 0 };
}

/** A tab's text, if its editor model exists yet (it does once shown). */
export function modelText(tabId: string): string | null {
  return monaco?.editor.getModel(monaco.Uri.parse(tabId))?.getValue() ?? null;
}

export function revealLine(line: number) {
  if (!current) return;
  current.revealLineInCenter(line);
  current.setPosition({ lineNumber: line, column: 1 });
  current.setSelection({ startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 });
  current.focus();
}

export function focusEditor() {
  current?.focus();
}

export function insertText(text: string, snippet = false) {
  if (!current) return;
  current.focus();
  if (snippet) {
    const controller = current.getContribution("snippetController2") as {insert: (template: string) => void} | null;
    controller?.insert(text);
  } else {
    const range = current.getSelection();
    if (range) current.executeEdits("template", [{range, text}]);
    current.pushUndoStop();
  }
}

/** Search the active Query Tab even when a toolbar or results panel has focus. */
export function findInEditor() {
  current?.focus();
  void current?.getAction("actions.find")?.run();
}

/** Monaco keeps models after the editor switches path; free a closed tab's. */
export function disposeModel(tabId: string) {
  monaco?.editor.getModel(monaco.Uri.parse(tabId))?.dispose();
}
