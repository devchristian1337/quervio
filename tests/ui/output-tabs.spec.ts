import { test, expect, type Locator } from "@playwright/test";

async function horizontalAlignment(decoration: Locator, tab: Locator) {
  const decorationBox = await decoration.boundingBox();
  const tabBox = await tab.boundingBox();
  if (!decorationBox || !tabBox) return Number.POSITIVE_INFINITY;
  return Math.max(
    Math.abs(decorationBox.x - tabBox.x),
    Math.abs(decorationBox.x + decorationBox.width - tabBox.x - tabBox.width),
  );
}

test("output underline and hover highlight align with their tabs", async ({ page }) => {
  await page.goto("/?mock", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  const tabs = page.getByRole("tablist", { name: "Output", exact: true });
  const bar = tabs.locator("..");
  const hover = bar.locator(":scope > div").nth(0);
  const underline = bar.locator(":scope > div").nth(1);

  for (const name of ["Results", "Messages", "Plans"]) {
    const tab = tabs.getByRole("tab", { name, exact: true });
    await tab.hover();
    await expect.soft.poll(() => horizontalAlignment(hover, tab), { timeout: 1500 }).toBeLessThanOrEqual(1);
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect.soft.poll(() => horizontalAlignment(underline, tab), { timeout: 1500 }).toBeLessThanOrEqual(1);
  }
  await page.screenshot({ path: "target/ui-test-results/output-tabs.png" });
});

test("a tab uncovered under the pointer is highlighted", async ({ page }) => {
  await page.goto("/?mock", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  const tabs = page.getByRole("tablist", { name: "Output", exact: true });
  const tab = tabs.getByRole("tab", { name: "Messages", exact: true });
  // What the browser sends when the element the pointer was on has gone, such
  // as a panel that finished loading: no mouseout, only this.
  await tab.evaluate((element) => {
    element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: element.closest("section") }));
  });
  const hover = tabs.locator("..").locator(":scope > div").nth(0);
  await expect(hover).toHaveCSS("opacity", "1");
  await expect.poll(() => horizontalAlignment(hover, tab)).toBeLessThanOrEqual(1);
});

test("hover highlight and underline follow a tab that changes width under the pointer", async ({ page }) => {
  await page.goto("/?mock", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "New query on Mock server", exact: true }).click();
  const tabs = page.getByRole("tablist", { name: "Output", exact: true });
  const tab = tabs.getByRole("tab", { name: "Messages", exact: true });
  const decorations = tabs.locator("..").locator(":scope > div");
  await tab.click();
  await expect.poll(() => horizontalAlignment(decorations.nth(0), tab)).toBeLessThanOrEqual(1);
  const before = (await tab.boundingBox())!.width;

  // As when the interface's font arrives after the first paint. Not by delaying
  // the font: where Inter is installed, the fallback is as wide.
  await page.addStyleTag({ content: '[role="tab"] { letter-spacing: 1px; }' });
  expect((await tab.boundingBox())!.width).toBeGreaterThan(before + 1);
  await expect.poll(() => horizontalAlignment(decorations.nth(0), tab)).toBeLessThanOrEqual(1);
  await expect.poll(() => horizontalAlignment(decorations.nth(1), tab)).toBeLessThanOrEqual(1);
});
