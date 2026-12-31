// Text on the system clipboard. The app goes through Rust, because WebView2
// refuses navigator.clipboard; a plain browser and the dev mock use that.
import { invoke } from "@tauri-apps/api/core";

function inTauri() {
  return Boolean((window as { __TAURI_INTERNALS__?: { metadata?: unknown } }).__TAURI_INTERNALS__?.metadata);
}

export function writeText(text: string): Promise<void> {
  return inTauri() ? invoke<void>("clipboard_write", { text }) : navigator.clipboard.writeText(text);
}

export function readText(): Promise<string> {
  return inTauri() ? invoke<string>("clipboard_read") : navigator.clipboard.readText();
}
