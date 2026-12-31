import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Regenerates docs/media (`pnpm media`): the browser and the ?mock server of
// the UI tests, with everything that could change a picture pinned.
export default defineConfig({
  ...base,
  testDir: "./tests/media",
  outputDir: "./target/media-results",
  // Each picture has its own page, and the film its own frame lengths: none waits for another.
  fullyParallel: true,
  workers: 3,
  retries: 0,
  timeout: 180_000,
  use: {
    ...base.use,
    actionTimeout: 10_000,
    colorScheme: "dark",
    locale: "en-US",
    timezoneId: "UTC",
    trace: "off",
  },
});
