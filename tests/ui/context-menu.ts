import { expect, type Locator, type Page } from "@playwright/test";

// Chromium opens a context menu on press on Linux and macOS, on release on Windows.
const OPENS_ON_PRESS = process.platform !== "win32";

async function settled(menu: Locator) {
  await expect(menu).toBeVisible();
  await menu.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => undefined))),
  );
}

/**
 * Right-clicks `target` at `position` and returns its context menu once it is
 * open and still. A plain click releases a few milliseconds after the press:
 * where the menu opens on press, that release lands on the item sliding in
 * under the pointer and runs it.
 */
export async function openContextMenu(page: Page, target: Locator, position: { x: number; y: number }) {
  const box = await target.boundingBox();
  if (!box) throw new Error("The context menu target is not visible");
  const menu = page.getByRole("menu");
  await page.mouse.move(box.x + position.x, box.y + position.y);
  await page.mouse.down({ button: "right" });
  if (OPENS_ON_PRESS) await settled(menu);
  await page.mouse.up({ button: "right" });
  await settled(menu);
  return menu;
}
