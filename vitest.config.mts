import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

export default defineConfig({
  // Mirrors the `define` in esbuild.config.mjs.
  define: { __PLUGIN_VERSION__: JSON.stringify(version) },
  resolve: {
    alias: {
      // `src/` imports the real Obsidian API, which only exists inside the app.
      obsidian: fileURLToPath(new URL("./tests/stubs/obsidian.ts", import.meta.url)),
    },
  },
  test: { include: ["tests/**/*.test.ts"] },
});
