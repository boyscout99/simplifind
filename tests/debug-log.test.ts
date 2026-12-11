import { describe, expect, it } from "vitest";

import { DebugLog, redactArgs, tildify } from "../src/debug-log";

const HOME = "/Users/someone";
const TOKEN = "tok_0123456789abcdef0123456789abcdef";
const VAULT = "/Users/someone/Documents/My Vault";

/** A log with a clock that ticks one millisecond per line. */
function makeLog(capacity = 2000, mirror?: (line: string) => void) {
  let t = Date.UTC(2026, 0, 2, 3, 4, 5, 6);
  const log = new DebugLog(capacity, () => t++, mirror, HOME);
  log.setSecrets(() => [
    [TOKEN, "[token]"],
    [VAULT, "<vault>"],
  ]);
  return log;
}

describe("DebugLog ring buffer", () => {
  it("keeps the newest lines, in order, once it wraps", () => {
    const log = makeLog(3);
    for (let i = 1; i <= 7; i++) log.info("t", `line ${i}`);

    expect(log.size()).toBe(3);
    expect(log.entries().map((e) => e.message)).toEqual(["line 5", "line 6", "line 7"]);
  });

  it("is empty after clear, and fills again from scratch", () => {
    const log = makeLog(3);
    for (let i = 1; i <= 4; i++) log.info("t", `line ${i}`);
    log.clear();
    expect(log.size()).toBe(0);
    expect(log.entries()).toEqual([]);

    log.warn("t", "after");
    expect(log.entries().map((e) => [e.level, e.message])).toEqual([["warn", "after"]]);
  });

  it("truncates a very long line", () => {
    const log = makeLog();
    log.debug("server", "x".repeat(5000));
    const [entry] = log.entries();
    expect(entry.message.length).toBeLessThan(2100);
    expect(entry.message.endsWith("[truncated]")).toBe(true);
  });

  it("mirrors each line, already redacted", () => {
    const mirrored: string[] = [];
    const log = makeLog(10, (line) => mirrored.push(line));
    log.debug("server", `token is ${TOKEN}`);
    expect(mirrored).toEqual(["DEBUG server  token is [token]"]);
  });
});

describe("DebugLog redaction", () => {
  it("removes the token and the vault path wherever they appear", () => {
    const log = makeLog();
    log.info("server", `env OBSEARCH_TOKEN=${TOKEN} and again ${TOKEN}`);
    log.info("process", `argv: uvx obsearch serve --vault ${VAULT} --port 9000`);
    log.info("server", `indexing ${VAULT}/Recipes/x.md`);

    const text = log.format({});
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(VAULT);
    expect(text).toContain("OBSEARCH_TOKEN=[token] and again [token]");
    expect(text).toContain("--vault <vault> --port 9000");
    // The vault wins over the home directory it sits inside.
    expect(text).toContain("indexing <vault>/Recipes");
  });

  it("redacts any bearer credential, even one it was not told about", () => {
    const log = makeLog();
    log.warn("client", "sent Authorization: Bearer xyz-unknown-credential");
    expect(log.entries()[0].message).toBe("sent Authorization: Bearer [token]");
  });

  it("shows the home directory as ~", () => {
    const log = makeLog();
    log.info("process", `program resolved to ${HOME}/.local/bin/uvx`);
    expect(log.entries()[0].message).toBe("program resolved to ~/.local/bin/uvx");
  });

  it("ignores an empty or short secret rather than matching everywhere", () => {
    const log = new DebugLog(10, () => 0, undefined, HOME);
    log.setSecrets(() => [
      ["", "[token]"],
      ["ab", "[token]"],
    ]);
    log.info("t", "a plain line about abc");
    expect(log.entries()[0].message).toBe("a plain line about abc");
  });

  it("follows a token that changes after the log was set up", () => {
    let token = TOKEN;
    const log = new DebugLog(10, () => 0, undefined, HOME);
    log.setSecrets(() => [[token, "[token]"]]);
    token = "replaced-token-replaced-token";
    log.info("t", `now ${token}`);
    expect(log.entries()[0].message).toBe("now [token]");
  });

  it("redacts header values too", () => {
    const log = makeLog();
    expect(log.format({ command: `${VAULT}/bin/obsearch` })).toContain("command: <vault>/bin/obsearch");
  });
});

describe("DebugLog.format", () => {
  it("puts the header first, then a blank line, then one line per entry", () => {
    const log = makeLog();
    log.info("plugin", "loaded");
    log.warn("client", "index_status → ObsearchUnreachable");

    const lines = log.format({ plugin: "1.2.3", obsidian: "1.11.4" }).trimEnd().split("\n");
    expect(lines[0]).toBe("plugin: 1.2.3");
    expect(lines[1]).toBe("obsidian: 1.11.4");
    expect(lines[2]).toBe("");
    expect(lines[3]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} INFO  plugin  loaded$/);
    expect(lines[4]).toMatch(
      /^\d{2}:\d{2}:\d{2}\.\d{3} WARN  client  index_status → ObsearchUnreachable$/,
    );
  });

  it("is stable for an injected clock", () => {
    const build = () => {
      const log = makeLog();
      log.info("plugin", "a");
      log.debug("server", "b");
      return log.format({ k: "v" });
    };
    expect(build()).toBe(build());

    const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
    const two = (n: number) => String(n).padStart(2, "0");
    const clock = `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}.006`;
    expect(build()).toContain(`${clock} INFO  plugin  a`);
  });
});

describe("redactArgs", () => {
  it("never echoes a string argument, only its length", () => {
    const line = redactArgs("search_vault", {
      query: "sourdough starter",
      top_k: 10,
      verbose: true,
      folder: "Recipes/",
    });
    expect(line).toBe("search_vault query=<17 chars> top_k=10 verbose=true folder=<8 chars>");
    expect(line).not.toContain("sourdough");
    expect(line).not.toContain("Recipes");
  });

  it("shows a tool with no arguments as its name alone", () => {
    expect(redactArgs("index_status", {})).toBe("index_status");
  });

  it("does not echo nested values either", () => {
    expect(redactArgs("t", { a: { path: "secret.md" }, b: ["x"], c: null })).toBe(
      "t a=<object> b=<array> c=null",
    );
  });
});

describe("tildify", () => {
  it("replaces the home directory at a path boundary", () => {
    expect(tildify(`${HOME}/bin/obsearch`, HOME)).toBe("~/bin/obsearch");
    expect(tildify(HOME, HOME)).toBe("~");
    expect(tildify(`uvx --from ${HOME}/dist/x.whl obsearch`, HOME)).toBe(
      "uvx --from ~/dist/x.whl obsearch",
    );
  });

  it("leaves a longer name that merely starts with it alone", () => {
    expect(tildify("/Users/someoneelse/bin", HOME)).toBe("/Users/someoneelse/bin");
  });
});
