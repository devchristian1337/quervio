import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import type { CDPSession, Locator, Page } from "@playwright/test";

/** The length of a moving frame. A multiple of 40 ms: ffmpeg reads the stills at 25 a second. */
const TICK = 40;

const CURSOR =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22"><path d="M3 2v15.5l4.2-3.9 2.7 6.1 2.6-1.1-2.7-6h5.9z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>';

/**
 * A GIF drawn frame by frame: each still has a set length, so the film lasts
 * the same on a slow machine as on a fast one, and every frame is as sharp as
 * a screenshot. The browser draws no pointer in screenshots; this adds one.
 */
export class Film {
  private readonly frames: { file: string; ms: number }[] = [];
  private at = { x: 0, y: 0 };
  private browser!: CDPSession;
  private clip = { x: 0, y: 0, width: 0, height: 0, scale: 1 };

  constructor(
    private readonly page: Page,
    private readonly directory: string,
  ) {}

  get ms() {
    return this.frames.reduce((sum, frame) => sum + frame.ms, 0);
  }

  async start(x: number, y: number) {
    rmSync(this.directory, { recursive: true, force: true });
    mkdirSync(this.directory, { recursive: true });
    this.browser = await this.page.context().newCDPSession(this.page);
    // Without a scale the browser answers in CSS pixels: small text would blur on a high-DPI screen.
    this.clip = { x: 0, y: 0, ...this.page.viewportSize()!, scale: await this.page.evaluate(() => devicePixelRatio) };
    await this.page.evaluate((svg) => {
      const cursor = document.createElement("div");
      cursor.id = "film-cursor";
      cursor.innerHTML = svg;
      cursor.style.cssText = "position:fixed;left:-3px;top:-2px;z-index:2147483647;pointer-events:none";
      document.documentElement.append(cursor);
    }, CURSOR);
    await this.place(x, y);
  }

  private async place(x: number, y: number) {
    this.at = { x, y };
    await this.page.mouse.move(x, y);
    await this.page.evaluate(([x, y]) => {
      document.getElementById("film-cursor")!.style.transform = `translate(${x}px, ${y}px)`;
    }, [x, y]);
  }

  /** One still, shown for `ms`. A loading state in it fails the film. */
  async hold(ms: number = TICK) {
    const loading = await this.page.evaluate(() =>
      document.querySelector(".animate-spin")?.parentElement?.textContent ?? /(Loading|Connecting|Executing query)…/.exec(document.body.innerText)?.[0],
    );
    if (loading !== undefined) throw new Error(`Frame ${this.frames.length} shows a loading state: ${loading}`);
    const file = `${String(this.frames.length).padStart(4, "0")}.png`;
    // Asked of the browser directly: page.screenshot takes three times as long.
    const { data } = await this.browser.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, clip: this.clip });
    writeFileSync(join(this.directory, file), data, "base64");
    this.frames.push({ file, ms });
  }

  /** A few moving frames, for a transition of the app. */
  async play(frames: number) {
    for (let i = 0; i < frames; i++) await this.hold();
  }

  private async glide(x: number, y: number, frames: number) {
    const from = this.at;
    for (let i = 1; i <= frames; i++) {
      const t = i / frames;
      const eased = t * t * (3 - 2 * t);
      await this.place(from.x + (x - from.x) * eased, from.y + (y - from.y) * eased);
      await this.hold();
    }
  }

  async moveTo(target: Locator, frames = 8) {
    await target.waitFor({ timeout: 10_000 });
    const box = (await target.boundingBox())!;
    await this.glide(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2), frames);
  }

  async click(target: Locator, frames?: number) {
    await this.moveTo(target, frames);
    await this.page.mouse.down();
    await this.page.mouse.up();
    await this.play(3);
  }

  async dragTo(target: Locator, y: number, frames = 8) {
    await this.moveTo(target, 6);
    await this.page.mouse.down();
    await this.glide(this.at.x, y, frames);
    await this.page.mouse.up();
  }

  async type(text: string, ms = 2 * TICK) {
    for (const key of text) {
      await this.page.keyboard.type(key);
      await this.hold(ms);
    }
  }

  async press(key: string, ms: number) {
    await this.page.keyboard.press(key);
    await this.hold(ms);
  }

  /** One palette for the whole film and no dithering: flat colours stay flat, and frames compress. */
  save(path: string) {
    const list = join(this.directory, "frames.txt");
    const lines = this.frames.map(({ file, ms }) => `file '${file}'\nduration ${ms / 1000}`);
    // The concat demuxer ignores the last length unless the file is named again.
    writeFileSync(list, `ffconcat version 1.0\n${lines.join("\n")}\nfile '${this.frames.at(-1)!.file}'\n`);
    const ffmpeg = process.env.QUERVIO_FFMPEG ?? "ffmpeg";
    const run = spawnSync(
      ffmpeg,
      [
        "-y", "-v", "error", "-f", "concat", "-i", list,
        "-filter_complex", "split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
        "-fps_mode", "passthrough", "-loop", "0", path,
      ],
      { encoding: "utf8" },
    );
    if (run.error) throw new Error(`${ffmpeg} did not start: install FFmpeg, or set QUERVIO_FFMPEG to its path. ${run.error.message}`);
    if (run.status !== 0) throw new Error(`ffmpeg: ${run.stderr}`);
  }
}
