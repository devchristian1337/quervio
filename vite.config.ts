import path from "node:path";
import process from "node:process";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      // Deep imports into Monaco, which its exports map does not allow (src/lib/monaco-core.js).
      "monaco-esm": path.resolve(import.meta.dirname, "./node_modules/monaco-editor/esm/vs"),
    },
  },
  // The worker starts only after the lazy editor is opened. Discovering its
  // entry then would re-bundle shared dependencies and reload every open page.
  optimizeDeps: {
    include: ["monaco-esm/editor/editor.worker.js"],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // Monaco is one lazy chunk of 4 MB, read from the app and not from a network:
  // splitting it would save nothing. A chunk beyond it still warns.
  build: { chunkSizeWarningLimit: 4200 },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri` and the Cargo workspace output
      ignored: ["**/src-tauri/**", "**/crates/**", "**/target/**"],
    },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    passWithNoTests: true,
  },
}));
