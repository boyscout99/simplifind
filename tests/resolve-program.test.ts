import { describe, expect, it } from "vitest";

import { resolveProgram } from "../src/resolve-program";

const home = "/Users/example";

function only(...paths: string[]) {
  const set = new Set(paths);
  return (path: string) => set.has(path);
}

describe("resolveProgram", () => {
  it("finds a program on PATH", () => {
    expect(
      resolveProgram("uvx", {
        env: { PATH: "/usr/bin:/opt/tools/bin" },
        home,
        platform: "darwin",
        exists: only("/opt/tools/bin/uvx"),
      }),
    ).toBe("/opt/tools/bin/uvx");
  });

  it("finds uv's own install dir when Obsidian's PATH leaves it out", () => {
    // Finder-launched Obsidian on macOS: this is the PATH it really gets.
    expect(
      resolveProgram("uvx", {
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        home,
        platform: "darwin",
        exists: only("/Users/example/.local/bin/uvx", "/opt/homebrew/bin/uvx"),
      }),
    ).toBe("/Users/example/.local/bin/uvx");
  });

  it("finds a Homebrew install", () => {
    expect(
      resolveProgram("uvx", {
        env: {},
        home,
        platform: "darwin",
        exists: only("/opt/homebrew/bin/uvx"),
      }),
    ).toBe("/opt/homebrew/bin/uvx");
  });

  it("prefers PATH over the fallbacks, as a shell would", () => {
    expect(
      resolveProgram("uvx", {
        env: { PATH: "/custom/bin" },
        home,
        platform: "linux",
        exists: only("/custom/bin/uvx", "/Users/example/.local/bin/uvx"),
      }),
    ).toBe("/custom/bin/uvx");
  });

  it("returns null when the program is nowhere", () => {
    expect(
      resolveProgram("uvx", { env: { PATH: "/usr/bin" }, home, platform: "darwin", exists: () => false }),
    ).toBeNull();
  });

  it("leaves an explicit path alone", () => {
    expect(
      resolveProgram("/opt/venv/bin/obsearch", { env: {}, home, platform: "darwin", exists: () => false }),
    ).toBe("/opt/venv/bin/obsearch");
  });

  it("adds .exe on Windows and reads its Path spelling", () => {
    expect(
      resolveProgram("uvx", {
        env: { Path: "C:\\Windows\\System32" },
        home: "C:\\Users\\example",
        platform: "win32",
        exists: only("C:\\Users\\example\\.local\\bin\\uvx.exe"),
      }),
    ).toBe("C:\\Users\\example\\.local\\bin\\uvx.exe");
  });
});
