/**
 * An in-memory debug log, for bug reports.
 *
 * Before this the only trail was the server's stderr in the developer console,
 * at the Verbose level, and the plugin itself said nothing about what it did.
 * This keeps the last couple of thousand lines of both — the plugin's requests,
 * timings and decisions, interleaved with what the server printed — so a user
 * can copy one self-contained report from settings without opening devtools.
 *
 * Memory only, on purpose: nothing written to disk means nothing left behind,
 * and a reload losing the log is an accepted cost.
 *
 * Redaction happens as a line is written, not when the report is built, so a
 * secret never sits in the buffer in a copyable form — not even in a server
 * line that happened to print it.
 *
 * No Obsidian imports, so it runs under vitest.
 */

import { homedir } from "os";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  at: number;
  level: LogLevel;
  source: string;
  message: string;
}

/** What a module is handed instead of the whole log: one source, any level. */
export type LogFn = (level: LogLevel, message: string) => void;

/** A logger that discards everything — the default for every injected log parameter. */
export const noLog: LogFn = () => {};

/**
 * A value to scrub from every line, and what to show in its place.
 *
 * Pairs rather than bare strings because the reader of a report needs to know
 * *what* was there: `[token]` and `<vault>` say different things.
 */
export type Secret = readonly [value: string, replacement: string];

/** Long enough for any line worth reading; short enough that one traceback can't fill the buffer. */
const MAX_MESSAGE = 2000;

/**
 * Below this a "secret" is skipped rather than scrubbed.
 *
 * An empty token would otherwise match between every character, and a short
 * one would shred unrelated text. Every real token is far longer.
 */
const MIN_SECRET = 8;

/** Any bearer credential, including one this log was never told about. */
const BEARER = /Bearer\s+\S+/g;

export class DebugLog {
  private buffer: Array<LogEntry | undefined>;
  /** Where the next entry goes; once full, also the oldest entry. */
  private head = 0;
  private count = 0;
  private secrets: () => readonly Secret[] = () => [];

  /**
   * @param mirror Given each line as it is written. `main.ts` sends it to
   *   `console.debug`, which keeps the dev-console workflow working.
   * @param home The home directory, shown as `~`. A parameter so tests do not
   *   depend on whose machine they run on.
   */
  constructor(
    private capacity = 2000,
    private now: () => number = Date.now,
    private mirror?: (line: string) => void,
    private home: string = homedir(),
  ) {
    this.buffer = new Array<LogEntry | undefined>(capacity);
  }

  /**
   * Values to scrub from every line written from now on.
   *
   * A function, read on every write, because the token can be replaced while
   * the plugin runs and the log must follow it without being told.
   */
  setSecrets(secrets: () => readonly Secret[]): void {
    this.secrets = secrets;
  }

  debug(source: string, message: string): void {
    this.write("debug", source, message);
  }

  info(source: string, message: string): void {
    this.write("info", source, message);
  }

  warn(source: string, message: string): void {
    this.write("warn", source, message);
  }

  error(source: string, message: string): void {
    this.write("error", source, message);
  }

  /** A logger bound to one source, for a module that should not hold the whole log. */
  channel(source: string): LogFn {
    return (level, message) => this.write(level, source, message);
  }

  /** Every entry still held, oldest first. */
  entries(): readonly LogEntry[] {
    const out: LogEntry[] = [];
    const start = (this.head - this.count + this.capacity) % this.capacity;
    for (let i = 0; i < this.count; i++) {
      const entry = this.buffer[(start + i) % this.capacity];
      if (entry) out.push(entry);
    }
    return out;
  }

  size(): number {
    return this.count;
  }

  clear(): void {
    this.buffer = new Array<LogEntry | undefined>(this.capacity);
    this.head = 0;
    this.count = 0;
  }

  /**
   * The report: `key: value` header lines, a blank line, then one line per entry.
   *
   * Header values go through the same redaction as log lines — they are built
   * from settings, and a command path is as likely to hold the vault path as
   * anything the server prints.
   */
  format(header: Record<string, string>): string {
    const head = Object.entries(header).map(([key, value]) => `${key}: ${this.redact(value)}`);
    const body = this.entries().map(
      (entry) => `${clock(entry.at)} ${formatLine(entry.level, entry.source, entry.message)}`,
    );
    return [...head, "", ...body].join("\n") + "\n";
  }

  /** Scrub secrets, bearer credentials and the home directory out of a line. */
  redact(text: string): string {
    let out = text;
    // Longest first: a vault path inside the home directory must become
    // `<vault>`, not `~/…` with the rest of it still showing.
    const secrets = this.secrets()
      .filter(([value]) => value.length >= MIN_SECRET)
      .sort((a, b) => b[0].length - a[0].length);
    for (const [value, replacement] of secrets) out = out.split(value).join(replacement);
    out = out.replace(BEARER, "Bearer [token]");
    return tildify(out, this.home);
  }

  private write(level: LogLevel, source: string, message: string): void {
    let text = this.redact(message);
    if (text.length > MAX_MESSAGE) text = `${text.slice(0, MAX_MESSAGE)}… [truncated]`;
    const entry: LogEntry = { at: this.now(), level, source, message: text };
    this.buffer[this.head] = entry;
    this.head = (this.head + 1) % this.capacity;
    this.count = Math.min(this.count + 1, this.capacity);
    this.mirror?.(formatLine(level, source, text));
  }
}

function formatLine(level: LogLevel, source: string, message: string): string {
  return `${level.toUpperCase().padEnd(5)} ${source.padEnd(7)} ${message}`;
}

/** `HH:MM:SS.mmm`, local time. The date is in the report header, once. */
function clock(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.` +
    String(d.getMilliseconds()).padStart(3, "0")
  );
}

/**
 * A tool call as it may be logged: the name, then every argument with strings
 * replaced by their length.
 *
 * Strings are what carry content — the query, a note path, a folder — and their
 * length is all a bug report needs. Numbers and booleans are settings, kept.
 */
export function redactArgs(tool: string, args: Record<string, unknown>): string {
  const parts = Object.entries(args).map(([key, value]) => {
    if (typeof value === "string") return `${key}=<${value.length} chars>`;
    if (typeof value === "number" || typeof value === "boolean") return `${key}=${value}`;
    if (value === null || value === undefined) return `${key}=${String(value)}`;
    return `${key}=<${Array.isArray(value) ? "array" : "object"}>`;
  });
  return [tool, ...parts].join(" ");
}

/**
 * Show the home directory as `~` wherever it starts a path.
 *
 * Only at a path boundary: `/Users/tom` must not eat the front of `/Users/tommy`.
 */
export function tildify(path: string, home: string = homedir()): string {
  if (!home || home === "/" || home.length < 2) return path;
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return path.replace(new RegExp(`${escaped}(?=[\\\\/\\s"']|$)`, "g"), "~");
}
