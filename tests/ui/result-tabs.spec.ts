import { test, expect, type Page } from "@playwright/test";

type IpcWindow = Window & {
  __TAURI_INTERNALS__: { invoke: (command: string, args: Record<string, unknown>) => Promise<unknown> };
  rowReads: string[];
};

const queries = "/src/stores/queries.ts";

async function execute(page: Page, sql: string) {
  await page.locator(".monaco-editor").last().click({ position: { x: 80, y: 12 } });
  await page.keyboard.insertText(sql);
  await page.getByRole("button", { name: "Execute", exact: true }).click();
}

const activeTab = (page: Page) => page.evaluate(async (path) => {
  const { useQueries } = await import(/* @vite-ignore */ path);
  return useQueries.getState().activeId as string;
}, queries);

test("the grid does not draw row separators below the last result", async ({ page }) => {
  await page.goto("/?mock&data=one");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  await execute(page, "SELECT 1;");
  await page.getByRole("button", { name: "Run anyway", exact: true }).click();
  await page.getByRole("tab", { name: "Results", exact: true }).click();

  const grid = page.getByTestId("data-grid-canvas");
  await expect(grid).toBeVisible();
  const colors = await grid.evaluate((canvas: HTMLCanvasElement) => {
    const scale = canvas.height / canvas.clientHeight;
    const context = canvas.getContext("2d")!;
    // Sample through the first would-be separator below the last row.
    const { data } = context.getImageData(8, Math.round(80 * scale), 1, Math.round(40 * scale));
    const colors = new Set<string>();
    for (let pixel = 0; pixel < data.length; pixel += 4) {
      colors.add(data.slice(pixel, pixel + 4).join(","));
    }
    return [...colors];
  });
  expect(colors).toHaveLength(1);
});

test("each query tab keeps its own result rows and sort", async ({ page }) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  // Which tab's rows each grid reads.
  await page.evaluate(() => {
    const w = window as unknown as IpcWindow;
    w.rowReads = [];
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command === "result_rows") w.rowReads.push(String(args.tabId));
      return invoke(command, args);
    };
  });
  const sorted = page.getByText("Sorted by", { exact: false });
  const grid = page.getByTestId("data-grid-canvas");

  await execute(page, "SELECT 1;");
  const first = await activeTab(page);
  await expect(grid).toBeVisible();
  await grid.click({ position: { x: 62, y: 18 }, force: true });
  await expect(sorted).toContainText("Id↑");

  await page.evaluate(async (path) => {
    const { useQueries } = await import(/* @vite-ignore */ path);
    await useQueries.getState().open("mock", "master");
  }, queries);
  // Both tabs are now at their first Execution: the same run number.
  await execute(page, "SELECT 2;");
  const second = await activeTab(page);
  await expect(grid).toBeVisible();
  await expect(sorted).toHaveCount(0);

  await page.evaluate(() => { (window as unknown as IpcWindow).rowReads = []; });
  await page.getByRole("tab").first().dispatchEvent("mousedown");
  await expect.poll(() => activeTab(page)).toBe(first);
  await expect(sorted).toContainText("Id↑");
  // The first tab's grid reads its own sorted rows, never the second tab's.
  await expect.poll(() => page.evaluate(() => (window as unknown as IpcWindow).rowReads)).toContain(first);
  expect(await page.evaluate(() => (window as unknown as IpcWindow).rowReads)).not.toContain(second);

  // Messages and back mounts the grid again: the rows are still sorted.
  await page.getByRole("tab", { name: "Messages" }).click();
  await page.getByRole("tab", { name: "Results" }).click();
  await expect(sorted).toContainText("Id↑");
});

type SortWindow = IpcWindow & {
  /** The sorts Rust was asked for, each answered when the test says so. */
  sorts: Array<{ column: number | null; finish: () => void }>;
};

async function holdSorts(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as SortWindow;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.sorts = [];
    w.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command !== "result_sort") return invoke(command, args);
      return new Promise((resolve) => {
        w.sorts.push({ column: args.column as number | null, finish: () => resolve(invoke(command, args)) });
      });
    };
  });
}
const sortedColumns = (page: Page) =>
  page.evaluate(() => (window as unknown as SortWindow).sorts.map((sort) => sort.column));
const finishSort = (page: Page, index: number) =>
  page.evaluate((i) => (window as unknown as SortWindow).sorts[i].finish(), index);

/** The header's sort arrow of the first column (a number: at its left edge). */
const ID_ARROW = { position: { x: 62, y: 18 }, force: true } as const;

test("sorts are applied one at a time, so the rows end in the order the header names", async ({ page }) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  await execute(page, "SELECT 1;");
  const grid = page.getByTestId("data-grid-canvas");
  await expect(grid).toBeVisible();
  await holdSorts(page);

  await grid.click(ID_ARROW);
  await expect.poll(() => sortedColumns(page)).toEqual([0]);
  await grid.click(ID_ARROW);
  await page.waitForTimeout(150);
  // Two at once could finish in either order in Rust, whatever the page shows.
  expect(await sortedColumns(page)).toEqual([0]);

  await finishSort(page, 0);
  await expect(page.getByText("Sorted by", { exact: false })).toContainText("Id↑");
  await expect.poll(() => sortedColumns(page)).toEqual([0, 0]);
  await finishSort(page, 1);
  await expect(page.getByText("Sorted by", { exact: false })).toContainText("Id↓");
});

test("a sort that finishes while another tab is shown is on the grid that comes back", async ({ page }) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  await execute(page, "SELECT 1;");
  const grid = page.getByTestId("data-grid-canvas");
  await expect(grid).toBeVisible();
  await holdSorts(page);
  await grid.click(ID_ARROW);
  await expect.poll(() => sortedColumns(page)).toEqual([0]);

  // The grid is unmounted and mounted again while Rust still sorts.
  await page.getByRole("tab", { name: "Messages" }).click();
  await expect(grid).toHaveCount(0);
  await page.getByRole("tab", { name: "Results", exact: true }).click();
  await expect(grid).toBeVisible();
  await expect(page.getByText("Sorted by", { exact: false })).toHaveCount(0);
  await finishSort(page, 0);
  await expect(page.getByText("Sorted by", { exact: false })).toContainText("Id↑");
});

test("the last results are not read or copied once a new execution has replaced them", async ({ page }) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  await execute(page, "SELECT 1;");
  const grid = page.getByTestId("data-grid-canvas");
  await expect(grid).toBeVisible();
  // Just started: the old grid is still on screen, Rust keeps the new rows.
  await page.evaluate(async (path) => {
    const w = window as unknown as IpcWindow;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.rowReads = [];
    w.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (/^result_/.test(command)) w.rowReads.push(command);
      return invoke(command, args);
    };
    const { useQueries } = await import(/* @vite-ignore */ path);
    useQueries.setState((s: { tabs: object[] }) => ({ tabs: s.tabs.map((t) => ({ ...t, status: "executing", outputReplaced: true })) }));
  }, queries);
  const reads = () => page.evaluate(() => (window as unknown as IpcWindow).rowReads);
  await grid.click({ position: { x: 100, y: 60 }, force: true });
  // The grid takes the focus on the next frame: a key before that is lost.
  await expect(grid).toBeFocused();
  await page.keyboard.press("Control+c");
  await grid.click(ID_ARROW);
  await grid.hover({ force: true });
  await page.mouse.wheel(0, 20_000);
  await expect(page.getByText("A new execution is replacing these results", { exact: true }).first()).toBeVisible();
  expect(await reads()).toEqual([]);

  // Once it shows, the same grid reads the new rows.
  await page.evaluate(async (path) => {
    const { useQueries } = await import(/* @vite-ignore */ path);
    useQueries.setState((s: { tabs: { runId: number }[] }) => ({
      tabs: s.tabs.map((t) => ({ ...t, status: "ready", outputReplaced: false, runId: t.runId + 1 })),
    }));
  }, queries);
  await expect.poll(reads).toContain("result_rows");
});

test("a disconnected tab reconnects from the toolbar and executes again", async ({ page }) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  await expect(page.getByText("Connected.", { exact: true })).toBeVisible();
  await page.evaluate(async (path) => {
    const { useQueries } = await import(/* @vite-ignore */ path);
    useQueries.setState((s: { tabs: object[] }) => ({ tabs: s.tabs.map((t) => ({ ...t, status: "disconnected", error: "The connection to the Server was lost." })) }));
  }, queries);
  const run = page.getByRole("button", { name: "Execute", exact: true });
  await expect(run).toBeDisabled();
  await page.getByRole("button", { name: "Reconnect", exact: true }).click();
  await expect(page.getByRole("button", { name: "Reconnect", exact: true })).toHaveCount(0);
  await expect(run).toBeEnabled();
  await execute(page, "SELECT 1;");
  await expect(page.getByTestId("data-grid-canvas")).toBeVisible();
});
