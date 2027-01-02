import fs from "node:fs/promises";
import path from "node:path";
import { browser } from "@wdio/globals";

export const ARTIFACTS_DIR = path.resolve(
  process.env.QUERVIO_E2E_ARTIFACTS || path.join(process.cwd(), "target", "e2e-desktop-results"),
);

export const TEST_DATA_DIR = process.env.QUERVIO_TEST_DATA_DIR || "";

export interface SqlFixtureConfig {
  server: string;
  user: string;
  password: string;
}

export function getSqlFixture(): SqlFixtureConfig | null {
  const server = process.env.QUERVIO_E2E_SQL_SERVER;
  const user = process.env.QUERVIO_E2E_SQL_USER;
  const password = process.env.QUERVIO_E2E_SQL_PASSWORD;
  if (!server || !user || !password) return null;
  return { server, user, password };
}

/**
 * Waits until the real Tauri frontend and IPC bridge are initialized inside WebView2/WebKitGTK.
 */
export async function waitForAppReady(timeout = 30000): Promise<void> {
  // Explicitly select the current main window handle once so @wdio/tauri-service
  // does not poll for the optional @wdio/tauri-plugin before every DOM command.
  try {
    const handle = await browser.getWindowHandle();
    if (handle) await browser.switchToWindow(handle);
  } catch {
    // Ignore if driver does not require window handle selection.
  }
  await browser.waitUntil(
    async () =>
      browser.execute(() => {
        const w = window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } };
        const root = document.querySelector("#root");
        return Boolean(w.__TAURI_INTERNALS__?.invoke && root?.textContent?.trim());
      }),
    { timeout, timeoutMsg: "Quervio desktop frontend did not initialize within timeout" },
  );
}

// The scripts below answer { failure }, never { error }: WebdriverIO takes a result
// with an "error" for a failure of the driver, and sends the command again twice.

/**
 * Invokes a real Rust Tauri command through window.__TAURI_INTERNALS__.invoke
 * (uses the standard external tauri-driver bridge, requiring zero test-only plugins).
 */
export async function invokeTauri<T = unknown>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const response = (await browser.executeAsync(
    (cmd: string, payload: Record<string, unknown>, done: (res: { value?: T; failure?: string }) => void) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: { invoke: (c: string, a: Record<string, unknown>) => Promise<T> };
        }
      ).__TAURI_INTERNALS__;
      internals
        .invoke(cmd, payload)
        .then((value) => done({ value }))
        .catch((error) => done({ failure: typeof error === "string" ? error : String(error) }));
    },
    command,
    args,
  )) as { value?: T; failure?: string };

  if (response.failure !== undefined) {
    throw new Error(`Tauri command "${command}" failed: ${response.failure}`);
  }
  return response.value as T;
}

/**
 * Invokes a real Rust Tauri command that takes a Channel (`onEvent`) callback.
 */
export async function invokeTauriWithChannel<T = unknown>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<{ result: T; events: unknown[] }> {
  const response = (await browser.executeAsync(
    (
      cmd: string,
      payload: Record<string, unknown>,
      done: (res: { value?: T; events?: unknown[]; failure?: string }) => void,
    ) => {
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (c: string, a: Record<string, unknown>) => Promise<T>;
            transformCallback: (cb: (event: unknown) => void) => number;
          };
        }
      ).__TAURI_INTERNALS__;
      const events: unknown[] = [];
      const cbId = internals.transformCallback((event) => {
        events.push(event);
      });
      internals
        .invoke(cmd, { ...payload, onEvent: `__CHANNEL__:${cbId}` })
        .then((value) => done({ value, events }))
        .catch((error) => done({ failure: typeof error === "string" ? error : String(error), events }));
    },
    command,
    args,
  )) as { value?: T; events?: unknown[]; failure?: string };

  if (response.failure !== undefined) {
    throw new Error(`Tauri channel command "${command}" failed: ${response.failure}`);
  }
  return { result: response.value as T, events: response.events ?? [] };
}

/**
 * Waits until nothing matches the selector. Asked in the page in one step: an
 * element found by the driver can go before its next command about it.
 */
export async function waitForGone(selector: string, timeoutMsg: string, timeout = 10000): Promise<void> {
  await browser.waitUntil(
    async () => browser.execute((sel: string) => document.querySelector(sel) === null, selector),
    { timeout, timeoutMsg },
  );
}

/**
 * Clicks a button of the open dialog with this title. By title, as the dialog
 * before it stays in the page while it closes.
 */
export async function clickInDialog(title: string, button: string): Promise<void> {
  const target = await browser.$(
    `//*[@role="dialog"][.//h2[contains(., "${title}")]]//button[normalize-space()="${button}"]`,
  );
  await target.waitForDisplayed({ timeout: 10000 });
  await target.click();
}

/**
 * Waits until the First Launch Tour card stops moving. It springs to each
 * step's target, and a click computed before it lands can miss its buttons.
 */
export async function waitForTourCardToSettle(): Promise<void> {
  let last = "";
  let still = 0;
  await browser.waitUntil(
    async () => {
      const bounds = await browser.execute(() => {
        const rect = document.querySelector("[data-tour-card]")?.getBoundingClientRect();
        return rect ? `${rect.left},${rect.top},${rect.width},${rect.height}` : "";
      });
      still = bounds !== "" && bounds === last ? still + 1 : 0;
      last = bounds;
      // Two unchanged intervals: a slow frame can repeat one position mid-flight.
      return still >= 2;
    },
    { timeout: 10000, interval: 150, timeoutMsg: "First launch tour card kept moving" },
  );
}

/**
 * Dismisses the First Launch Tour if it is currently visible.
 */
export async function dismissTourIfOpen(): Promise<boolean> {
  const tour = await browser.$("[data-product-tour]");
  if (await tour.isExisting()) {
    const closeBtn = await browser.$('button[aria-label="Close tour"]');
    if (await closeBtn.isDisplayed()) {
      await waitForTourCardToSettle();
      await closeBtn.click();
      await waitForGone("[data-product-tour]", "First launch tour did not close");
      return true;
    }
  }
  return false;
}

/**
 * Saves a desktop screenshot into target/e2e-desktop-results/screenshots/<name>.png.
 */
export async function saveDesktopScreenshot(name: string): Promise<string> {
  const dir = path.join(ARTIFACTS_DIR, "screenshots");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${name}.png`);
  await browser.saveScreenshot(filePath);
  return filePath;
}

/**
 * Sets value on a controlled React input reliably in WebView2 / WebKitGTK.
 */
export async function setReactInputValue(selector: string, value: string): Promise<void> {
  const el = await browser.$(selector);
  await el.waitForDisplayed({ timeout: 10000 });
  await el.click();
  await browser.execute(
    (sel: string, val: string) => {
      const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel);
      if (!input) throw new Error(`Element not found: ${sel}`);
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(input, val);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    selector,
    value,
  );
}

/** What the page saw of a paste, for the message of a failed one. */
type PasteLog = { events: string[]; stop: () => void };
type PasteWindow = Window & { __quervioPaste?: PasteLog };

/**
 * Records, in the page, the keys, focus changes and paste events from here on. It only
 * listens: nothing is prevented or focused, so a paste that fails still fails.
 */
export function recordPaste(): void {
  const w = window as PasteWindow;
  w.__quervioPaste?.stop();
  const describe = (node: EventTarget | null) =>
    node instanceof Element
      ? `${node.tagName.toLowerCase()}${node.classList.length ? `.${[...node.classList].slice(0, 2).join(".")}` : ""}`
      : String(node && node.constructor.name);
  const start = performance.now();
  const events: string[] = [];
  const add = (text: string) => {
    if (events.length < 60) events.push(`${Math.round(performance.now() - start)}ms ${text}`);
  };
  const listener = (event: Event) => {
    if (event instanceof KeyboardEvent) {
      add(`${event.type} ${event.ctrlKey ? "Ctrl+" : ""}${event.key} on ${describe(event.target)}`);
    } else if (event instanceof ClipboardEvent) {
      const data = event.clipboardData;
      add(`paste on ${describe(event.target)}, types [${data ? [...data.types].join(", ") : "no data"}], ${data?.getData("text/plain").length ?? 0} characters`);
    } else {
      add(`${event.type} ${describe(event.target)}`);
    }
  };
  const types = ["keydown", "paste", "focusin", "focusout", "blur", "focus"];
  // Capturing on the window: before Monaco, which stops some of them.
  for (const type of types) window.addEventListener(type, listener, true);
  w.__quervioPaste = {
    events,
    stop: () => {
      for (const type of types) window.removeEventListener(type, listener, true);
      delete w.__quervioPaste;
    },
  };
}

/** The recording so far, and where the focus and the editor are now. */
export function pasteState() {
  const active = document.activeElement;
  const editor = document.querySelector(".monaco-editor");
  return {
    windowFocused: document.hasFocus(),
    visibility: document.visibilityState,
    activeElement: active ? `${active.tagName.toLowerCase()}.${[...active.classList].join(".")}` : "none",
    focusInEditor: Boolean(editor && active && editor.contains(active)),
    editors: document.querySelectorAll(".monaco-editor").length,
    dialogs: document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]').length,
    events: (window as PasteWindow).__quervioPaste?.events ?? [],
  };
}

/**
 * Why a paste left the editor empty, for the job's log. The parts tell the causes apart:
 * no Ctrl+V: the driver's keys did not reach the page; Ctrl+V outside the editor: focus;
 * no paste event, or one without text: the clipboard or WebKitGTK; a paste event with
 * the text on the editor: the app.
 */
async function describeFailedPaste(expected: string): Promise<string> {
  const failed = (error: unknown) => `not read: ${error instanceof Error ? error.message : String(error)}`;
  const page = await browser.execute(pasteState).catch(failed);
  // The length alone: enough to tell, and a clipboard is not for a log.
  const clipboard = await invokeTauri<string>("clipboard_read").then(
    (text) => (text === expected ? `the expected ${expected.length} characters` : `${text.length} other characters, ${expected.length} expected`),
    failed,
  );
  return `clipboard: ${clipboard}\npage: ${JSON.stringify(page, null, 2)}`;
}

/**
 * Waits until a click in the middle of the editor is one Monaco handles. The editor counts
 * as displayed from the moment it is mounted, but draws its lines some frames later: until
 * then a click takes the focus away from it. And as the output panel opens, the editor
 * shrinks: the middle measured just before is then the divider below it.
 */
async function waitForEditorToSettle(): Promise<void> {
  let last = "";
  await browser.waitUntil(
    async () => {
      const place = await browser.execute(() => {
        const editor = document.querySelector(".monaco-editor");
        if (!editor) return "";
        const { x, y, width, height } = editor.getBoundingClientRect();
        const middle = document.elementFromPoint(x + width / 2, y + height / 2);
        const drawn = editor.contains(middle) && middle?.closest(".view-lines");
        return drawn ? [x, y, width, height].join() : "";
      });
      const settled = place !== "" && place === last;
      last = place;
      return settled;
    },
    { timeout: 15000, interval: 100, timeoutMsg: "Monaco editor was never drawn and still" },
  );
}

/**
 * Replaces the active Monaco editor's text via real OS clipboard paste (Ctrl+A, Ctrl+V),
 * which works reliably in production Vite bundles without exposing window.monaco globals.
 */
export async function typeInMonaco(sql: string): Promise<void> {
  const editor = await browser.$(".monaco-editor");
  await editor.waitForDisplayed({ timeout: 15000 });
  await invokeTauri("clipboard_write", { text: sql });
  await browser.execute(recordPaste);
  await waitForEditorToSettle();
  await editor.click();
  try {
    await browser.waitUntil(async () => (await browser.execute(pasteState)).focusInEditor, { timeout: 5000, interval: 50 });
    await browser.keys(["Control", "a"]);
    await browser.pause(50);
    await browser.keys(["Control", "v"]);
    await browser.waitUntil(
      async () =>
        browser.execute(() => {
          const text = document.querySelector(".monaco-editor .view-lines")?.textContent ?? "";
          return text.trim().length > 0;
        }),
      { timeout: 10000 },
    );
  } catch (error) {
    throw new Error(`Monaco editor did not receive pasted SQL text\n${await describeFailedPaste(sql)}`, { cause: error });
  }
  await browser.execute(() => (window as PasteWindow).__quervioPaste?.stop());
}
