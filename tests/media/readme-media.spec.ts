// Draws every file in docs/media from the mock data (`pnpm media`). The page is
// a plain browser on ?mock: it has no Tauri side, so it cannot reach a server,
// a Saved Connection or a stored password.
import { mkdirSync, statSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { Film } from "./film";

const OUT = "docs/media";
const QUERY = `-- Best customers of 2026 by revenue
SELECT TOP (50)
       c.CustomerID, c.CustomerName, c.City, c.Country,
       COUNT(*) AS Orders,
       SUM(o.TotalDue) AS Revenue,
       MAX(o.OrderDate) AS LastOrder
FROM sales.Customers AS c
JOIN sales.Orders AS o ON o.CustomerID = c.CustomerID
WHERE o.OrderDate >= '20260101'
GROUP BY c.CustomerID, c.CustomerName, c.City, c.Country
ORDER BY Revenue DESC;`;

mkdirSync(OUT, { recursive: true });

async function open(page: Page) {
  // Only the local server: a picture never depends on the network.
  await page.route((url) => url.hostname !== "127.0.0.1", (route) => route.abort());
  await page.goto("/?mock&data=showcase");
  await expect(treeItem(page, "Online Store")).toBeVisible();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await page.evaluate(() => document.fonts.ready);
}

const treeItem = (page: Page, name: string) => page.getByRole("treeitem").filter({ has: page.getByText(name, { exact: true }) });
const separator = (page: Page, orientation: "vertical" | "horizontal") => page.locator(`[role="separator"][aria-orientation="${orientation}"]`);

async function expand(page: Page, ...names: string[]) {
  for (const name of names) {
    await treeItem(page, name).dblclick();
    await expect(treeItem(page, name)).toHaveAttribute("aria-expanded", "true");
  }
}

async function drag(page: Page, orientation: "vertical" | "horizontal", to: number) {
  const box = (await separator(page, orientation).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(orientation === "vertical" ? to : x, orientation === "vertical" ? y : to, { steps: 5 });
  await page.mouse.up();
}

/** A new Query Tab with QUERY, run on the development server. */
async function runQuery(page: Page, plan: boolean) {
  await expand(page, "Online Store", "Store Dev", "Databases", "RetailDemo", "Tables");
  await treeItem(page, "RetailDemo").click();
  await page.getByRole("button", { name: "New query", exact: true }).click();
  const editor = page.locator(".monaco-editor").first();
  await editor.click();
  await page.evaluate(async (text) => {
    const path = "/src/lib/editor.ts";
    const { insertText } = await import(/* @vite-ignore */ path);
    insertText(text);
  }, QUERY);
  if (plan) {
    await page.getByLabel("Execution plan mode").click();
    await page.getByRole("option", { name: "Actual plan" }).click();
  }
  await page.getByRole("button", { name: "Execute", exact: true }).click();
  await expect(page.getByText("Query executed successfully.")).toBeVisible();
  await expect(page.locator("footer").getByText("50 rows")).toBeVisible();
}

/** Takes the picture once nothing loads or moves, with the pointer out of the way. */
async function shoot(page: Page, name: string) {
  await page.mouse.move(720, 975);
  await expect(page.getByText(/Loading…|Connecting…|Executing query…/)).toHaveCount(0);
  await expect(page.locator(".animate-spin")).toHaveCount(0);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/${name}.png`, animations: "disabled" });
}

test.describe("screenshots", () => {
  // Twice the pixels: sharp when the README is read on a high-DPI screen.
  // As tall as the Object Explorer with a database open: no row is cut or faded.
  test.use({ viewport: { width: 1440, height: 976 }, deviceScaleFactor: 2 });

  test("query with results", async ({ page }) => {
    await open(page);
    await runQuery(page, false);
    await drag(page, "horizontal", 420);
    await shoot(page, "query-results");
  });

  test("execution plan", async ({ page }) => {
    await open(page);
    await runQuery(page, true);
    await page.getByRole("tab", { name: "Plans" }).click();
    await drag(page, "horizontal", 440);
    await page.getByLabel("Plan zoom").click();
    await page.getByRole("option", { name: "75%", exact: true }).click();
    await page.getByRole("button", { name: /^Index Seek/ }).click();
    await shoot(page, "execution-plan");
  });

  test("Object Explorer", async ({ page }) => {
    await open(page);
    await drag(page, "vertical", 436);
    await expand(page, "Online Store", "Store Dev", "Databases", "RetailDemo", "Tables", "sales.Orders", "Columns", "Keys", "Indexes");
    await treeItem(page, "sales.Orders").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Script as CREATE" }).click();
    await expect(page.locator(".monaco-editor").getByText("CREATE").first()).toBeVisible();
    // On the empty last line: on a word, the editor highlights it. Then the script takes the whole height.
    await page.keyboard.press("Control+End");
    await expect(page.locator(".monaco-editor .wordHighlightText, .monaco-editor .wordHighlight")).toHaveCount(0);
    await page.keyboard.press("Control+r");
    // This tree scrolls: in a still picture the blur at its edge only looks out of focus.
    await page.addStyleTag({ content: "[role=tree], [role=treeitem] { mask-image: none !important; filter: none !important; scale: none !important; }" });
    await shoot(page, "object-explorer");
  });

  test("Activity Monitor", async ({ page }) => {
    // A fixed clock, moved on by hand: five minutes of samples in a few seconds.
    await page.clock.install({ time: new Date("2026-12-18T10:24:00Z") });
    await open(page);
    // Room for the whole processes table.
    await drag(page, "vertical", 240);
    await expand(page, "Online Store", "Store Dev", "Databases");
    await treeItem(page, "RetailDemo").click();
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("menuitem", { name: "Activity Monitor" }).click();
    await expect(page.getByText("RETAIL-SQL01")).toBeVisible();
    for (let i = 0; i < 62; i++) await page.clock.fastForward(5000);
    await shoot(page, "activity-monitor");
  });
});

test.describe("film", () => {
  test.use({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1.5 });

  test("connect, query, plan", async ({ page }) => {
    await open(page);
    // Load the editor and the grid first: the film shows no loading state.
    await page.waitForLoadState("networkidle");
    const film = new Film(page, "target/media-frames");
    await film.start(700, 560);
    await film.hold(600);

    // Connect.
    await film.click(page.getByRole("button", { name: "New connection" }).last());
    await film.type("retail-sql01", 40);
    await film.click(page.getByLabel("Login"), 5);
    await film.type("demo", 40);
    await page.keyboard.press("Tab");
    await film.type("••••••••", 40);
    await film.click(page.getByLabel("Default database"), 5);
    await film.hold(240);
    await film.click(page.getByRole("option", { name: "RetailDemo" }), 5);
    await film.click(page.getByRole("button", { name: "Save and connect" }));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await film.hold(400);

    // Write a query with autocomplete.
    await film.click(page.getByRole("button", { name: "New query on retail-sql01" }));
    await expect(page.locator(".monaco-editor").first()).toBeVisible();
    await page.locator(".monaco-editor textarea, .monaco-editor .native-edit-context").first().focus();
    const accept = async (label: string) => {
      await expect(page.locator(".suggest-widget.visible .monaco-list-row.focused")).toContainText(label);
      await film.hold(480);
      await film.press("Tab", 160);
    };
    await film.type("SELECT TOP (50) *");
    await film.press("Enter", 80);
    await film.type("FROM sales.Cust");
    await accept("CustomerRevenue");
    await film.press("Enter", 80);
    await film.type("WHERE Cou");
    await accept("Country");
    await film.type(" = 'Canada'");
    await film.press("Enter", 80);
    await film.type("ORDER BY Rev");
    await accept("Revenue");
    await film.type(" DESC;");

    // Run it.
    const execute = page.getByRole("button", { name: "Execute", exact: true });
    await film.click(execute);
    await expect(page.locator("footer").getByText("34 rows")).toBeVisible();
    await film.hold(1800);

    // Run it again with its plan, which opens by itself.
    await film.click(page.getByLabel("Execution plan mode"));
    await film.click(page.getByRole("option", { name: "Actual plan" }), 5);
    await film.click(execute, 6);
    await expect(page.getByRole("tab", { name: "Plans", selected: true })).toBeVisible();
    await film.hold(400);
    await film.dragTo(separator(page, "horizontal"), 250);
    await film.click(page.getByLabel("Plan zoom"));
    await film.click(page.getByRole("option", { name: "75%", exact: true }), 5);
    await film.hold(2200);

    const path = `${OUT}/quervio-demo.gif`;
    film.save(path);
    console.log(`${path}: ${film.ms / 1000} s, ${(statSync(path).size / 1e6).toFixed(2)} MB`);
    expect(film.ms).toBeGreaterThanOrEqual(15_000);
    expect(film.ms).toBeLessThanOrEqual(20_000);
    expect(statSync(path).size).toBeLessThan(5_000_000);
  });
});
