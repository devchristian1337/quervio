import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";
import process from "node:process";
// An installed browser, which GitHub's runners have too: nothing to download.
const executablePath =
  process.env.QUERVIO_BROWSER ??
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
  ].find(existsSync);
export default defineConfig({
  testDir: "./tests/ui",
  outputDir: "./target/ui-test-results",
  // GitHub's runners are no faster with more, only less steady.
  workers: process.env.CI ? 1 : 3,
  timeout: 30000,
  use: {
    baseURL: "http://127.0.0.1:1420",
    browserName: "chromium",
    launchOptions: { executablePath },
    headless: true,
    viewport: { width: 1440, height: 900 },
    // Ordinary interaction tests run as a returning user. Tour specs override it.
    storageState: {
      cookies: [],
      origins: [{ origin: "http://127.0.0.1:1420", localStorage: [{ name: "quervio.tour.seen", value: "1" }] }],
    },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node node_modules/vite/bin/vite.js --host 127.0.0.1" + (process.env.CI ? " --force" : ""),
    url: "http://127.0.0.1:1420",
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
});
