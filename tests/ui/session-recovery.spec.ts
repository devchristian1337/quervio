import { test, expect } from "@playwright/test";

test("closing saves edits made while the recovery snapshot is being written", async ({ page }) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  const editor = page.locator(".monaco-editor");
  await editor.click({ position: { x: 80, y: 12 } });
  await page.keyboard.insertText("SELECT 1;");
  type ExitWindow = Window & {
    __TAURI_INTERNALS__: { invoke: (command: string, args: unknown) => Promise<unknown> };
    finishWrite?: () => void;
    closing: Promise<boolean>;
  };
  await page.evaluate(async () => {
    const target = window as unknown as ExitWindow;
    const internal = target.__TAURI_INTERNALS__;
    const invoke = internal.invoke;
    const path = "/src/lib/exit.ts";
    const { settleBeforeExit } = await import(/* @vite-ignore */ path);
    internal.invoke = async (command, args) => {
      if (command === "management_shutdown") return;
      if (command === "tabs_save" && !target.finishWrite)
        await new Promise<void>((resolve) => { target.finishWrite = resolve; });
      return invoke(command, args);
    };
    target.closing = settleBeforeExit();
  });
  await page.waitForFunction(() => !!(window as unknown as ExitWindow).finishWrite);
  await page.keyboard.insertText("SELECT 2;");
  const result = await page.evaluate(async () => {
    const target = window as unknown as ExitWindow;
    target.finishWrite!();
    const closing = await target.closing;
    return { closing, saved: JSON.parse(localStorage.getItem("quervio.mock.tabs")!).tabs[0].text };
  });
  expect(result).toEqual({ closing: true, saved: "SELECT 1;SELECT 2;" });
  await page.reload();
  await expect(editor.locator(".view-lines")).toContainText("SELECT 1;SELECT 2;");
});

test("warns on autosave failure and retries without losing editor text", async ({ page }) => {
  test.setTimeout(60000);
  await page.goto("/?mock", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  await page.evaluate(() => {
    const internal = (window as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const invoke = internal.invoke;
    document.body.dataset.saveFails = "true";
    internal.invoke = (command, args) => {
      if (command === "tabs_save" && document.body.dataset.saveFails === "true") return Promise.reject("disk full");
      return invoke(command, args);
    };
  });
  const editor = page.locator(".monaco-editor");
  await editor.click({ position: { x: 80, y: 12 } });
  await page.keyboard.insertText("SELECT N'recover this SQL';");
  await expect(page.getByText("Query tabs could not be saved", { exact: true })).toBeVisible();
  await expect(editor.locator(".view-lines")).toContainText("recover this SQL");
  await page.evaluate(() => { document.body.dataset.saveFails = "false"; });
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("Query tab recovery is available again", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("quervio.mock.tabs")!).tabs[0].text))
    .toContain("recover this SQL");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(".monaco-editor .view-lines")).toContainText("recover this SQL");
});

test("the app starts and says so when the saved connections cannot be read", async ({ page }) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).waitFor();
  await expect(page.getByText("Your saved connections could not be read")).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem("quervio.mock.connectionsUnreadable", "corrupt JSON: EOF while parsing"));
  await page.reload();
  await expect(page.getByText("Your saved connections could not be read")).toBeVisible();
  await expect(page.getByText(/corrupt JSON: EOF while parsing\. .*connections\.json\.bak/)).toBeVisible();
  // Longer than other notifications last: it stays until the user closes it.
  await page.waitForTimeout(7000);
  await expect(page.getByText("Your saved connections could not be read")).toBeVisible();
});
