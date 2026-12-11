// eslint.config.mjs — the rules the Obsidian community-plugin review bot runs.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  // Build output, Node build scripts, and the vitest suite are not plugin code.
  globalIgnores([
    "node_modules",
    "main.js",
    "esbuild.config.mjs",
    "version-bump.mjs",
    "vitest.config.mts",
    "tests",
    "plans",
  ]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["eslint.config.*"],
        },
      },
    },
  },
  {
    // These two modules import nothing from Obsidian so vitest can run them in
    // plain Node, where `window` does not exist. Their timers drive HTTP polling
    // and a child process, not DOM in a popout, so `window.setTimeout` buys
    // nothing and would break the tests.
    files: ["src/freshness.ts", "src/server-process.ts"],
    rules: { "obsidianmd/prefer-window-timers": "off" },
  },
  {
    // Obsidian 1.16 deprecated `Node.instanceOf()`: plain `instanceof` now works
    // across windows, and the deprecation rule flags every `.instanceOf()` call.
    // eslint-plugin-obsidianmd 0.6.0 still predates that and asks for the
    // opposite, so the two can never both pass. Drop this once the plugin
    // catches up.
    rules: { "obsidianmd/prefer-instanceof": "off" },
  },
]);
