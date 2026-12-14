/**
 * Starting `obsearch serve` from inside Obsidian.
 *
 * The plugin is useless without a server, and the server is a terminal command
 * you have to remember and re-run after every reboot. This module removes that
 * step: give it a path to the binary once and a button starts the process with
 * the right `--vault`, `--host` and `--port` for *this* vault, derived from the
 * endpoint already in settings so the two can never disagree.
 *
 * Only the spawning lives here. No Obsidian imports, so the argument-building
 * and command-splitting logic is testable under vitest; the process handle is
 * injected so tests never spawn anything.
 */

import { spawn, type ChildProcess } from "child_process";
import { createServer } from "net";
import { homedir } from "os";

import { noLog, type LogFn } from "./debug-log";
import { isLoopbackHost } from "./endpoint";
import { ObsearchEndpointOccupied } from "./errors";
import { ProgramNotFound, resolveOnHost } from "./resolve-program";
import { ObsearchUnauthorized, TOKEN_ENV_VAR } from "./token";

/**
 * How long a *silent* server gets to bind its port before it counts as failed.
 *
 * Kept short deliberately — but "silent" is the operative word. The first
 * `uvx` run downloads obsearch, its dependencies and an embedding model, which
 * takes minutes and says so on stderr the whole time. Every line of output
 * pushes the deadline out again (up to `READY_CAP_MS`), so a busy first run is
 * waited for while a hung one still fails fast.
 */
const READY_TIMEOUT_MS = 30_000;
/** The hard limit, however chatty the server is while it gets there. */
const READY_CAP_MS = 10 * 60_000;
const PROBE_INTERVAL_MS = 500;

/** How much stderr to keep for the failure message — enough for a traceback's last frames. */
const STDERR_LIMIT = 4_000;

/**
 * How long a server gets to shut down politely before it is killed outright.
 *
 * Long enough that a server finishing a write is not cut off mid-file, short
 * enough that quitting Obsidian does not feel hung.
 */
const KILL_GRACE_MS = 5_000;

/**
 * The obsearch releases this plugin is tested against.
 *
 * The plugin parses obsearch's text output (`parse.ts`), so a release that
 * changes it would quietly break search. Pinning the range in the default
 * command means a new major-of-zero release is only picked up once a plugin
 * release says it works. No spaces, and no shell between here and uv, so the
 * `>` and `<` reach uv as plain characters.
 */
export const OBSEARCH_RANGE = ">=0.1,<0.2";

/** The default **obsearch command**: uv fetches and caches a matching release on first use. */
export const DEFAULT_SERVER_COMMAND = `uvx --from obsearch${OBSEARCH_RANGE} obsearch`;

/** Defaults older plugin versions saved; upgraded to the current one on load. */
const LEGACY_SERVER_COMMANDS = ["uvx obsearch"];

/**
 * The command to use, given the one saved in settings.
 *
 * A saved value equal to an old default was never chosen by the user — it was
 * written back with every other setting — so it follows the new default. A
 * custom command is left exactly as it was.
 */
export function migrateServerCommand(saved: string): string {
  return LEGACY_SERVER_COMMANDS.includes(saved.trim()) ? DEFAULT_SERVER_COMMAND : saved;
}

export interface ServeTarget {
  host: string;
  port: number;
}

/**
 * Split a user-typed command into program and leading arguments.
 *
 * The setting holds a command, not just a path, because the two ways people
 * have obsearch are `/path/to/obsearch` and `uvx obsearch` — the second is two
 * words. Quoting is deliberately not supported; a path with spaces is rare
 * enough that the user can symlink around it, and a half-working quote parser
 * is worse than none.
 */
export function splitCommand(command: string): { program: string; args: string[] } | null {
  const parts = command.trim().split(/\s+/).filter(Boolean).map((part) => expandHome(part));
  if (!parts.length) return null;
  return { program: parts[0], args: parts.slice(1) };
}

/**
 * Expand a leading `~` to the home directory.
 *
 * There is no shell anywhere in this path — `spawn` runs the program directly
 * with an argv array — so a `~` reaches the filesystem as a literal character
 * and the file is simply not found. Every shell expands it, which is exactly why
 * people type it, so the plugin does it rather than failing on a path the user
 * can see is correct.
 *
 * `home` is a parameter so this is testable without depending on whose machine
 * the tests run on.
 */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return home + path.slice(1);
  return path;
}

/**
 * Read the bind address out of the MCP endpoint.
 *
 * The endpoint is the one thing the user has definitely got right — the plugin
 * has been talking to it. Serving on anything else would start a server the
 * plugin then fails to reach.
 */
export function serveTarget(endpoint: string): ServeTarget | null {
  try {
    const url = new URL(endpoint);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (!Number.isInteger(port) || port <= 0) return null;
    return { host: url.hostname, port };
  } catch {
    return null;
  }
}

/**
 * The endpoint's port is held by something that is not this vault's obsearch.
 *
 * A class of its own, not a message to match on, so the plugin can offer the
 * one fix that works — another port — instead of only reporting the conflict.
 * `detail` is the server's own line, when the conflict surfaced as a failed bind.
 */
export class PortInUse extends Error {
  constructor(
    readonly host: string,
    readonly port: number,
    readonly detail = "",
  ) {
    super(
      `Port ${port} is already in use by another program, so obsearch cannot listen ` +
        `there. Stop that program, or change the endpoint's port in settings.${detail}`,
    );
    this.name = "PortInUse";
  }
}

/** The endpoint with only its port changed — path, scheme and host kept as written. */
export function withPort(endpoint: string, port: number): string {
  const url = new URL(endpoint);
  url.port = String(port);
  return url.toString();
}

/** Resolves true if a listener can be opened on `host:port` right now. */
export function canListen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ host, port, exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

/** How far past the taken port to look before letting the OS choose. */
const PORT_SEARCH_SPAN = 20;

/**
 * A port obsearch can listen on, near the taken one so it is easy to recognise.
 *
 * Only a snapshot: something may take it before obsearch binds. That race ends
 * in the same {@link PortInUse} this search answers, so it stays visible.
 */
export async function findFreePort(
  host: string,
  taken: number,
  listenable: (host: string, port: number) => Promise<boolean> = canListen,
): Promise<number | null> {
  for (let port = taken + 1; port <= Math.min(taken + PORT_SEARCH_SPAN, 65535); port++) {
    if (await listenable(host, port)) return port;
  }
  // Every neighbour is busy: ask the OS for any free port, then let it go.
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(null));
    probe.listen({ host, port: 0, exclusive: true }, () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : null;
      probe.close(() => resolve(port));
    });
  });
}

/** The two values obsearch's `--profile` accepts. `public` applies the privacy rules. */
export type ServerProfile = "full" | "public";

/** The `serve` invocation for this vault. The profile is a setting: see the README. */
export function serveArgs(
  target: ServeTarget,
  vaultPath: string,
  profile: ServerProfile,
): string[] {
  return [
    "serve",
    "--transport",
    "http",
    "--profile",
    profile,
    "--vault",
    vaultPath,
    "--host",
    target.host,
    "--port",
    String(target.port),
  ];
}

export type ServerState = "stopped" | "starting" | "running";

/** Seams for tests: none of these change in production. */
export interface ServerProcessOptions {
  /** Bare program name to absolute path, or null when it is nowhere. */
  resolve?: (program: string) => string | null;
  readyTimeoutMs?: number;
  readyCapMs?: number;
}

/**
 * When a starting server is given up on.
 *
 * `quietDeadline` moves out with every line of output; `hardDeadline` never
 * moves. Pure, so the extension rule is testable without a ten-minute test.
 */
export function readyDeadline(
  startedAt: number,
  lastActivityAt: number,
  timeoutMs: number,
  capMs: number,
): number {
  return Math.min(Math.max(startedAt, lastActivityAt) + timeoutMs, startedAt + capMs);
}

/**
 * What a probe found at the endpoint.
 *
 * `refused` is a server that answered 401: it is up and holding the port, it
 * just wants a different token. Folding it into `down` would make `start()`
 * spawn a second process that can only fail to bind.
 *
 * `occupied` is the same trap with a stranger in the chair: something answers
 * HTTP on the port, but not as obsearch.
 */
type Reachability = "up" | "refused" | "occupied" | "down";

/**
 * The environment for a spawned server: ours, plus the access token.
 *
 * In the environment rather than on the command line, for the reason obsearch
 * gives for reading it from there — argv shows up in `ps` for every user on the
 * machine, and in the confirmation dialog, which has no business displaying it.
 */
export function serveEnv(
  base: NodeJS.ProcessEnv,
  token: string | null,
): NodeJS.ProcessEnv {
  // An inherited OBSEARCH_TOKEN would otherwise win silently, and the server
  // would refuse the very plugin that started it.
  const env = { ...base };
  delete env[TOKEN_ENV_VAR];
  if (token) env[TOKEN_ENV_VAR] = token;
  return env;
}

/**
 * Owns at most one child `obsearch serve`.
 *
 * Deliberately only manages a server *it* started. A server you launched in a
 * terminal is not ours to kill, and the probe cannot tell the two apart — so
 * `start()` checks reachability first and reports "already running" rather than
 * spawning a second process that would fail to bind the port.
 */
export class ServerProcess {
  private child: ChildProcess | null = null;
  private state: ServerState = "stopped";
  private stderr = "";
  /** Set when the process could not be launched at all — a bad path, usually. */
  private spawnError: Error | null = null;
  /** When the server last wrote anything; it extends the readiness deadline. */
  private lastActivityAt = 0;
  private resolve: (program: string) => string | null;
  private readyTimeoutMs: number;
  private readyCapMs: number;

  /**
   * @param probe Resolves when the endpoint answers; rejects while it does not.
   * @param onStateChange Fired on every transition so the UI can redraw.
   * @param confirm Asked before every spawn of a command this module has not
   *   already been told is trusted. `secretEnv` names the variables the spawn
   *   sets on top of the inherited environment — names only, never values, so
   *   the dialog can say a secret is passed without being able to show it. Injected rather than imported so this file
   *   stays free of `obsidian`, which is what keeps its logic unit-testable.
   * @param onLog Called with each stderr line the server writes. Everything the
   *   server has to say about an index run — including why one wrote no
   *   vectors — arrives here, and before this it was read once at startup and
   *   then discarded for the life of the process.
   * @param trace Where this module records its own decisions — the probe, the
   *   resolved program, the argv, the confirm, readiness and exit. Last, so the
   *   positional test seams before it stay where they are. The argv includes
   *   the vault path; the log is what redacts it.
   */
  constructor(
    private probe: () => Promise<unknown>,
    private onStateChange: (state: ServerState) => void = () => {},
    private confirm: (
      program: string,
      args: string[],
      secretEnv: string[],
    ) => Promise<boolean> = async () => true,
    private onLog: (line: string) => void = () => {},
    /** Injected so the escalation is testable without a five-second test. */
    private killGraceMs: number = KILL_GRACE_MS,
    options: ServerProcessOptions = {},
    private trace: LogFn = noLog,
  ) {
    this.resolve = options.resolve ?? resolveOnHost;
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.readyCapMs = options.readyCapMs ?? READY_CAP_MS;
  }

  getState(): ServerState {
    return this.state;
  }

  /** True when this plugin spawned the running server, so stopping it is ours to offer. */
  isOwned(): boolean {
    return this.child !== null;
  }

  /**
   * The process id of the server we own, if any.
   *
   * Read it before calling `stop()`: the handle is released as the signal goes
   * out, so afterwards there is deliberately nothing left to report.
   */
  pid(): number | undefined {
    return this.child?.pid;
  }

  /**
   * Start a server and wait until it answers, or explain why it did not.
   *
   * Resolves with a message fit for a `Notice`. Throws with one too — every
   * failure here is something the user can act on (wrong path, no vault on
   * disk, server crashed on startup), so none of them are swallowed.
   */
  async start(
    command: string,
    vaultPath: string | null,
    endpoint: string,
    profile: ServerProfile,
    token: string | null = null,
  ): Promise<string> {
    // Only `starting` is genuinely in flight — a second spawn would race the
    // first. Every other state gets re-probed, because it may be out of date.
    if (this.state === "starting") return "obsearch is already starting.";

    const found = await this.reachable();
    this.trace("info", `probe before start: ${found}`);
    if (found === "refused") {
      this.setState("running");
      return (
        "obsearch is already running on this port, but it was started with a different " +
        "access token. Restart it with the token from settings, or paste its token there."
      );
    }
    if (found === "occupied") {
      const target = serveTarget(endpoint);
      if (target) throw new PortInUse(target.host, target.port);
      throw new Error(`Something other than obsearch is answering at ${endpoint}.`);
    }
    if (found === "up") {
      this.setState("running");
      return this.isOwned()
        ? "obsearch is already running — started by this plugin."
        : "obsearch is already running — started outside Obsidian.";
    }

    // Nothing answered, so a `running` we were still holding is stale: readiness
    // is only ever an HTTP probe, and a server this plugin did not spawn has no
    // exit handler to clear it. Without this, a server that died during the
    // session left the state stuck at `running`, and every later click returned
    // early instead of starting anything — the button stopped working for good.
    // `stop()` is what also clears a dead child handle, so `isOwned()` stops lying.
    if (this.state === "running") this.stop();

    const parsed = splitCommand(command);
    if (!parsed) throw new Error("Set the obsearch command in settings first.");
    if (!vaultPath) throw new Error("This vault is not on the local filesystem.");
    const target = serveTarget(endpoint);
    if (!target) throw new Error(`Can't read a host and port out of "${endpoint}".`);
    // The bind address comes from the endpoint, so a non-loopback endpoint would
    // publish this vault to the network. The access token does not make that
    // safe: obsearch speaks plain HTTP, so the token and every note it returns
    // cross the network in cleartext for anyone on the path to read. Refused
    // outright rather than confirmed: it is a much larger action than
    // connecting outward.
    if (!isLoopbackHost(target.host)) {
      throw new Error(
        `Refusing to serve this vault on ${target.host} — that binds it to the network ` +
          "over unencrypted HTTP. Use a 127.0.0.1 endpoint.",
      );
    }

    // Resolved before the prompt, so the dialog names the binary that will
    // actually run — and so a missing uv is reported as exactly that, with the
    // guidance to fix it, rather than as a spawn error after an approval.
    const program = this.resolve(parsed.program);
    this.trace("info", `program "${parsed.program}" resolved to ${program ?? "nothing"}`);
    if (!program) throw new ProgramNotFound(parsed.program);

    // Claim `starting` before the prompt so a second click cannot open a second
    // dialog while this one is open.
    this.setState("starting");
    this.stderr = "";
    this.spawnError = null;

    const args = [...parsed.args, ...serveArgs(target, vaultPath, profile)];
    this.trace("info", `argv: ${program} ${args.join(" ")}`);
    if (!(await this.confirm(program, args, token ? [TOKEN_ENV_VAR] : []))) {
      this.trace("info", "spawn declined at the confirmation");
      this.setState("stopped");
      return "obsearch was not started.";
    }
    this.trace("info", "spawn approved");

    let child: ChildProcess;
    try {
      child = spawn(program, args, {
        // Inherit nothing from the vault's cwd; the server is told its vault explicitly.
        cwd: vaultPath,
        // Obsidian's renderer has a minimal PATH, hence the full-path setting;
        // pass the environment through so a venv or uv cache still resolves.
        env: serveEnv(process.env, token),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      this.trace("error", `spawn threw: ${(error as Error).message}`);
      this.setState("stopped");
      throw new Error(`Could not run "${program}": ${(error as Error).message}`, {
        cause: error,
      });
    }

    this.child = child;
    this.trace("info", `spawned, pid ${child.pid ?? "unknown"}`);
    // Startup failures (bad flag, missing index, port in use) print to stderr and
    // exit — without this the user would only see "timed out", which misdiagnoses.
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.lastActivityAt = Date.now();
      this.stderr = (this.stderr + text).slice(-STDERR_LIMIT);
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) this.onLog(trimmed);
      }
    });
    // Nothing reads the server's stdout, but the pipe is still there: once the
    // OS buffer fills (64 KB) an unread pipe blocks the writer — the server —
    // for good. Draining discards it, which is what we want and what an
    // unattached pipe does not do.
    child.stdout?.resume();
    // A program that does not exist fails *here*, asynchronously: `spawn` only
    // throws on bad arguments, never on ENOENT. Without recording it, a wrong
    // path would look exactly like a slow boot and time out after 30 seconds.
    child.on("error", (error) => {
      this.trace("error", `process error: ${error.message}`);
      this.spawnError = error;
      this.stderr += `\n${error.message}`;
    });
    child.on("exit", (code, signal) => {
      this.trace(
        code === 0 || signal === "SIGTERM" ? "info" : "warn",
        `process ${child.pid ?? "?"} exited, code ${code ?? "none"}, signal ${signal ?? "none"}`,
      );
      // Only clear if this is still the current child: a restart may have replaced it.
      if (this.child === child) {
        this.child = null;
        this.setState("stopped");
      }
    });

    try {
      await this.waitUntilReady(child, program, target);
    } catch (error) {
      this.trace("error", `not ready: ${(error as Error).message}`);
      this.stop();
      throw error;
    }

    this.setState("running");
    return `obsearch is serving this vault on ${target.host}:${target.port}.`;
  }

  /**
   * Terminate the server we started. A server started elsewhere is left alone.
   *
   * SIGTERM reaches the real server even through a `uvx` wrapper — uv forwards
   * it and the port comes back. But SIGTERM is a *request*: a server busy
   * embedding, or one that ignores it, keeps the port bound. Because the handle
   * was dropped in the same breath as the signal, nothing could then kill it —
   * `isOwned()` went false, the Stop button vanished, and the port stayed held
   * until the machine was rebooted. So the child is followed until it is
   * actually gone, and escalated to a signal it cannot decline.
   */
  stop(): void {
    const child = this.child;
    this.child = null;
    this.setState("stopped");
    if (!child || child.killed || child.exitCode !== null) return;

    this.trace("info", `sending SIGTERM to ${child.pid ?? "?"}`);
    child.kill("SIGTERM");

    const escalate = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        this.trace("warn", `still running ${this.killGraceMs} ms after SIGTERM, sending SIGKILL`);
        child.kill("SIGKILL");
      }
    }, this.killGraceMs);
    // A server that goes quietly must not hold a timer open behind it.
    child.once("exit", () => clearTimeout(escalate));
  }

  private async waitUntilReady(
    child: ChildProcess,
    program: string,
    target: ServeTarget,
  ): Promise<void> {
    const startedAt = Date.now();
    this.lastActivityAt = startedAt;
    const deadline = () =>
      readyDeadline(startedAt, this.lastActivityAt, this.readyTimeoutMs, this.readyCapMs);
    while (Date.now() < deadline()) {
      // Give it a moment before the first probe: nothing is listening yet, and a
      // failed probe costs a connection refusal either way.
      await sleep(PROBE_INTERVAL_MS);
      // Report a path that could not be launched immediately. Waiting out the
      // full timeout would blame the server for the setting being wrong.
      if (this.spawnError) {
        throw new Error(`Could not run "${program}": ${this.spawnError.message}`);
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw this.exitReason(target);
      }
      // `refused` counts: our own server is up. A token mismatch with a server
      // we just started cannot happen, and if it somehow did, every request
      // would say so far more usefully than a 30-second timeout.
      // `occupied` is not ready: a stranger holds the port, and our child will
      // exit on the bind error, which the check above then reports.
      const state = await this.reachable();
      if (state === "up" || state === "refused") {
        this.trace("info", `ready after ${Date.now() - startedAt} ms`);
        return;
      }
    }
    const waited = Math.round((Date.now() - startedAt) / 1000);
    throw new Error(`obsearch did not answer within ${waited}s.${this.stderrTail()}`);
  }

  private async reachable(): Promise<Reachability> {
    try {
      await this.probe();
      return "up";
    } catch (error) {
      if (error instanceof ObsearchUnauthorized) return "refused";
      if (error instanceof ObsearchEndpointOccupied) return "occupied";
      return "down";
    }
  }

  /**
   * Why the server exited during startup.
   *
   * A port conflict earns its own sentence because it is the one failure the
   * user cannot read off the generic message: something *is* listening, so the
   * endpoint looks alive, but it is not obsearch — a stale process holding the
   * port, or a `serve` in a terminal on a different transport.
   */
  private exitReason(target: ServeTarget): Error {
    // Windows words it differently: WSAEADDRINUSE is errno 10048, "only one
    // usage of each socket address ... is normally permitted".
    if (
      /EADDRINUSE|address already in use|Errno 10048|only one usage of each socket address/i.test(
        this.stderr,
      )
    ) {
      return new PortInUse(target.host, target.port, this.stderrTail());
    }
    return new Error(`obsearch exited immediately.${this.stderrTail()}`);
  }

  /**
   * The actionable part of stderr: the last line logged as an error, else the
   * last couple of lines (the tail of a Python traceback).
   *
   * Uvicorn logs a bind failure and then three lines of orderly shutdown, so a
   * plain tail showed "Application shutdown complete." and hid the cause.
   */
  private stderrTail(): string {
    const lines = this.stderr
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const error = lines.filter((line) => /^(ERROR|CRITICAL)\b/.test(line)).pop();
    const tail = error ? [error] : lines.slice(-2);
    return tail.length ? ` ${tail.join(" ")}` : "";
  }

  private setState(state: ServerState) {
    if (this.state === state) return;
    this.state = state;
    this.onStateChange(state);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
