import { chmodSync, mkdtempSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

import { describe, expect, it } from "vitest";

import { ObsearchEndpointOccupied } from "../src/errors";
import { ProgramNotFound } from "../src/resolve-program";
import { createServer } from "net";

import {
  DEFAULT_SERVER_COMMAND,
  PortInUse,
  ServerProcess,
  canListen,
  findFreePort,
  expandHome,
  migrateServerCommand,
  readyDeadline,
  serveArgs,
  serveEnv,
  serveTarget,
  splitCommand,
  withPort,
} from "../src/server-process";
import { ObsearchUnauthorized } from "../src/token";

/** A probe for a port nothing is listening on. */
const unreachable = async () => {
  throw new Error("connection refused");
};

const LOOPBACK = "http://127.0.0.1:9010/mcp";

describe("splitCommand", () => {
  it("splits a program from its leading arguments", () => {
    expect(splitCommand("uvx obsearch")).toEqual({ program: "uvx", args: ["obsearch"] });
  });

  it("handles a bare absolute path", () => {
    expect(splitCommand("  /opt/venv/bin/obsearch ")).toEqual({
      program: "/opt/venv/bin/obsearch",
      args: [],
    });
  });

  it("rejects an empty command rather than spawning nothing", () => {
    expect(splitCommand("   ")).toBeNull();
  });

  it("expands a leading ~, which no shell is present to expand", () => {
    // The path people actually type for a venv build.
    expect(splitCommand("~/dev/obsearch/.venv/bin/obsearch")).toEqual({
      program: `${homedir()}/dev/obsearch/.venv/bin/obsearch`,
      args: [],
    });
  });

  it("expands ~ in arguments too, not just the program", () => {
    expect(splitCommand("uvx --from ~/src/obsearch obsearch")?.args).toEqual([
      "--from",
      `${homedir()}/src/obsearch`,
      "obsearch",
    ]);
  });
});

describe("expandHome", () => {
  const home = "/Users/example";

  it("expands a leading ~/", () => {
    expect(expandHome("~/venv/bin/obsearch", home)).toBe("/Users/example/venv/bin/obsearch");
  });

  it("expands a bare ~", () => {
    expect(expandHome("~", home)).toBe(home);
  });

  it("leaves everything else alone", () => {
    expect(expandHome("/opt/venv/bin/obsearch", home)).toBe("/opt/venv/bin/obsearch");
    expect(expandHome("uvx", home)).toBe("uvx");
    expect(expandHome("--profile", home)).toBe("--profile");
    // `~user` means another user's home, which is a different feature entirely —
    // silently rewriting it would be worse than not supporting it.
    expect(expandHome("~root/bin/obsearch", home)).toBe("~root/bin/obsearch");
  });
});

describe("serveTarget", () => {
  it("reads host and port from the MCP endpoint", () => {
    expect(serveTarget("http://127.0.0.1:9010/mcp")).toEqual({ host: "127.0.0.1", port: 9010 });
  });

  it("falls back to the scheme's default port", () => {
    expect(serveTarget("http://localhost/mcp")).toEqual({ host: "localhost", port: 80 });
  });

  it("returns null for something that is not a URL", () => {
    expect(serveTarget("127.0.0.1:9000")).toBeNull();
  });
});

describe("serveArgs", () => {
  it("serves this vault on the endpoint's host and port", () => {
    expect(serveArgs({ host: "127.0.0.1", port: 9010 }, "/vaults/notes", "full")).toEqual([
      "serve",
      "--transport",
      "http",
      "--profile",
      "full",
      "--vault",
      "/vaults/notes",
      "--host",
      "127.0.0.1",
      "--port",
      "9010",
    ]);
  });

  it("passes the public profile through, so privacy rules are applied", () => {
    expect(serveArgs({ host: "127.0.0.1", port: 9010 }, "/vaults/notes", "public")).toContain(
      "public",
    );
    expect(serveArgs({ host: "127.0.0.1", port: 9010 }, "/vaults/notes", "public")).not.toContain(
      "full",
    );
  });
});

describe("ServerProcess", () => {
  it("spawns nothing when the confirmation is refused", async () => {
    let asked = 0;
    const server = new ServerProcess(unreachable, () => {}, async () => {
      asked += 1;
      return false;
    });

    const message = await server.start("/bin/echo", "/vaults/notes", LOOPBACK, "full");

    expect(asked).toBe(1);
    expect(message).toBe("obsearch was not started.");
    // The giveaway that nothing was spawned: there is no child to own or stop.
    expect(server.isOwned()).toBe(false);
    expect(server.getState()).toBe("stopped");
  });

  it("logs a declined confirmation, and that nothing was spawned", async () => {
    const traced: string[] = [];
    const server = new ServerProcess(
      unreachable,
      () => {},
      async () => false,
      () => {},
      undefined,
      { resolve: (program) => `/opt/homebrew/bin/${program}` },
      (_level, message) => traced.push(message),
    );

    await server.start("uvx obsearch", "/vaults/notes", LOOPBACK, "full");

    expect(traced).toContain("probe before start: down");
    expect(traced).toContain('program "uvx" resolved to /opt/homebrew/bin/uvx');
    expect(traced.some((l) => l.startsWith("argv: /opt/homebrew/bin/uvx obsearch serve"))).toBe(
      true,
    );
    expect(traced).toContain("spawn declined at the confirmation");
    expect(traced.some((l) => l.startsWith("spawned"))).toBe(false);
  });

  it("shows the real argv it is about to run, not just the command", async () => {
    const shown: Array<{ program: string; args: string[] }> = [];
    const server = new ServerProcess(
      unreachable,
      () => {},
      async (program, args) => {
        shown.push({ program, args });
        return false;
      },
      () => {},
      undefined,
      { resolve: (program) => `/opt/homebrew/bin/${program}` },
    );

    await server.start("uvx obsearch", "/vaults/notes", LOOPBACK, "public");

    expect(shown).toHaveLength(1);
    // The resolved path, not the bare name: the dialog names what will really run.
    expect(shown[0].program).toBe("/opt/homebrew/bin/uvx");
    // Leading arguments from the setting come first, then the derived serve flags.
    expect(shown[0].args[0]).toBe("obsearch");
    expect(shown[0].args).toContain("public");
    expect(shown[0].args).toContain("/vaults/notes");
  });

  it("tells the dialog the token is passed, by name only", async () => {
    const seen: Array<{ args: string[]; secretEnv: string[] }> = [];
    const server = new ServerProcess(unreachable, () => {}, async (_program, args, secretEnv) => {
      seen.push({ args, secretEnv });
      return false;
    });

    await server.start("/bin/echo", "/vaults/notes", LOOPBACK, "full", "s3cret-token");
    await server.start("/bin/echo", "/vaults/notes", LOOPBACK, "full", null);

    expect(seen[0].secretEnv).toEqual(["OBSEARCH_TOKEN"]);
    // The value reaches neither the argv nor the list the dialog renders.
    expect(JSON.stringify(seen[0])).not.toContain("s3cret-token");
    expect(seen[1].secretEnv).toEqual([]);
  });

  it("reports a program it cannot find before asking to run it", async () => {
    let asked = 0;
    const server = new ServerProcess(
      unreachable,
      () => {},
      async () => {
        asked += 1;
        return true;
      },
      () => {},
      undefined,
      { resolve: () => null },
    );

    const attempt = server.start("uvx obsearch", "/vaults/notes", LOOPBACK, "full");
    await expect(attempt).rejects.toBeInstanceOf(ProgramNotFound);
    await expect(attempt).rejects.toMatchObject({ program: "uvx" });
    expect(asked).toBe(0);
    expect(server.getState()).toBe("stopped");
  });

  it("waits for a server that keeps talking past the quiet timeout", async () => {
    // A first `uvx` run downloads for minutes and says so on stderr; it used to
    // be killed at 30 s for being slow while visibly busy.
    const script = join(mkdtempSync(join(tmpdir(), "obsearch-")), "chatty-server");
    writeFileSync(
      script,
      "#!/bin/sh\nfor i in 1 2 3 4 5 6 7 8; do echo \"Downloading $i\" >&2; sleep 0.1; done\nsleep 5\n",
    );
    chmodSync(script, 0o755);
    let spawnedAt = 0;
    const server = new ServerProcess(
      async () => {
        if (!spawnedAt || Date.now() - spawnedAt < 900) throw new Error("connection refused");
        return "{}";
      },
      () => {},
      async () => {
        spawnedAt = Date.now();
        return true;
      },
      () => {},
      50,
      { readyTimeoutMs: 600, readyCapMs: 5_000 },
    );

    await expect(server.start(script, tmpdir(), LOOPBACK, "full")).resolves.toMatch(/serving/);
    server.stop();
  });

  it("gives up on a server that goes quiet", async () => {
    const script = join(mkdtempSync(join(tmpdir(), "obsearch-")), "silent-server");
    writeFileSync(script, "#!/bin/sh\nsleep 5\n");
    chmodSync(script, 0o755);
    const server = new ServerProcess(unreachable, () => {}, async () => true, () => {}, 50, {
      readyTimeoutMs: 600,
      readyCapMs: 5_000,
    });

    await expect(server.start(script, tmpdir(), LOOPBACK, "full")).rejects.toThrow(
      /did not answer within/,
    );
  });

  it("never asks when a server is already answering, because it will not spawn", async () => {
    let asked = 0;
    const server = new ServerProcess(async () => "{}", () => {}, async () => {
      asked += 1;
      return true;
    });

    const message = await server.start("/bin/echo", "/vaults/notes", LOOPBACK, "full");

    // Named as foreign: nothing here spawned it, so the plugin will not stop it.
    expect(message).toBe("obsearch is already running — started outside Obsidian.");
    expect(asked).toBe(0);
    expect(server.getState()).toBe("running");
  });

  it("starts a server again after the one it had seen went away", async () => {
    // The bug this pins: readiness is only ever a probe, and a server the plugin
    // did not spawn has no exit handler to clear `running`. The state therefore
    // outlived the server, and every later click returned "already starting"
    // and spawned nothing — leaving the button permanently dead.
    let alive = true;
    let asked = 0;
    const server = new ServerProcess(
      async () => {
        if (!alive) throw new Error("connection refused");
        return "{}";
      },
      () => {},
      async () => {
        asked += 1;
        return true;
      },
    );

    // A real directory: `spawn` reports a missing cwd as ENOENT against the
    // program, which would look like a launch failure rather than a spawn.
    await server.start("/bin/echo", tmpdir(), LOOPBACK, "full");
    expect(server.getState()).toBe("running");

    alive = false;

    // /bin/echo exits at once, so this fails — but only *after* spawning, which
    // is the whole point: the stale `running` no longer short-circuits.
    await expect(server.start("/bin/echo", tmpdir(), LOOPBACK, "full")).rejects.toThrow(
      /exited immediately/,
    );
    expect(asked).toBe(1);
  });

  it("refuses a second start only while one is genuinely in flight", async () => {
    // Definite-assignment: it is set inside the executor, which runs
    // synchronously, but control-flow analysis cannot see that.
    let release!: () => void;
    // Hold the confirmation open, which is exactly when a second click lands.
    const prompt = new Promise<boolean>((resolve) => {
      release = () => resolve(false);
    });
    const server = new ServerProcess(unreachable, () => {}, () => prompt);

    const first = server.start("/bin/echo", "/vaults/notes", LOOPBACK, "full");
    // Let `start` reach the prompt.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(server.getState()).toBe("starting");

    expect(await server.start("/bin/echo", "/vaults/notes", LOOPBACK, "full")).toBe(
      "obsearch is already starting.",
    );

    release();
    await first;
  });

  it("names the port when something else is already holding it", async () => {
    // A conflict is the one startup failure the generic message cannot convey:
    // something *is* listening, so the endpoint looks alive while the probe fails.
    const script = join(mkdtempSync(join(tmpdir(), "obsearch-")), "fake-server");
    writeFileSync(script, "#!/bin/sh\necho 'ERROR: [Errno 48] address already in use' >&2\nexit 1\n");
    chmodSync(script, 0o755);

    const server = new ServerProcess(unreachable, () => {}, async () => true);

    await expect(server.start(script, tmpdir(), LOOPBACK, "full")).rejects.toThrow(
      /Port 9010 is already in use/,
    );
  });

  it("recognises Windows' wording for a port conflict, and shows the error line", async () => {
    // WSAEADDRINUSE, as uvicorn reports it on Windows — followed by three lines
    // of orderly shutdown that used to be all the message showed.
    const script = join(mkdtempSync(join(tmpdir(), "obsearch-")), "fake-server");
    writeFileSync(
      script,
      "#!/bin/sh\n" +
        "echo \"ERROR:    [Errno 10048] error while attempting to bind on address ('127.0.0.1', 9010): " +
        "[winerror 10048] only one usage of each socket address (protocol/network address/port) " +
        "is normally permitted\" >&2\n" +
        "echo 'INFO:     Waiting for application shutdown.' >&2\n" +
        "echo 'INFO:     Application shutdown complete.' >&2\n" +
        "exit 3\n",
    );
    chmodSync(script, 0o755);

    const server = new ServerProcess(unreachable, () => {}, async () => true);

    const failure = server.start(script, tmpdir(), LOOPBACK, "full");
    await expect(failure).rejects.toBeInstanceOf(PortInUse);
    await expect(failure).rejects.toThrow(/Port 9010 is already in use/);
    await expect(failure).rejects.toThrow(/Errno 10048/);
    await expect(failure).rejects.not.toThrow(/shutdown complete/);
  });

  it("refuses to spawn when another program answers on the port", async () => {
    // Something answered HTTP 404 to `initialize`: not obsearch, and not down.
    // A spawn there can only fail to bind, so it is not attempted.
    let asked = 0;
    const server = new ServerProcess(
      async () => {
        throw new ObsearchEndpointOccupied(LOOPBACK, 404);
      },
      () => {},
      async () => {
        asked += 1;
        return true;
      },
    );

    const failure = server.start("/bin/echo", tmpdir(), LOOPBACK, "full");
    await expect(failure).rejects.toBeInstanceOf(PortInUse);
    await expect(failure).rejects.toMatchObject({ host: "127.0.0.1", port: 9010 });
    expect(asked).toBe(0);
    expect(server.getState()).toBe("stopped");
  });

  it("reports a path it could not launch instead of waiting out the timeout", async () => {
    // ENOENT arrives as an async 'error' event, never as a throw from `spawn`,
    // so without handling it this case used to look like a slow boot and spend
    // the full 30 seconds blaming the server for a wrong setting.
    const server = new ServerProcess(unreachable, () => {}, async () => true);

    await expect(
      server.start("/nonexistent/bin/obsearch", "/vaults/notes", LOOPBACK, "full"),
    ).rejects.toThrow(/Could not run "\/nonexistent\/bin\/obsearch"/);
    expect(server.getState()).toBe("stopped");
  });

  it("forwards the server's stderr to the log sink", async () => {
    // Everything the server says about an index run goes to stderr, and it used
    // to be read once during startup and then discarded for the life of the
    // process. `/bin/sh` handed obsearch's serve flags fails and says so there.
    const lines: string[] = [];
    const server = new ServerProcess(
      unreachable,
      () => {},
      async () => true,
      (line) => lines.push(line),
    );

    await expect(server.start("/bin/sh", "/tmp", LOOPBACK, "full")).rejects.toThrow(
      /exited immediately/,
    );

    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain("serve");
  });

  it("kills a server that ignores SIGTERM, instead of stranding the port", async () => {
    // The failure this pins: SIGTERM is a request. A server that declines it
    // used to keep the port bound forever, because `stop()` dropped the handle
    // in the same breath as the signal — leaving nothing that could kill it.
    const dir = mkdtempSync(join(tmpdir(), "obsearch-"));
    const script = join(dir, "stubborn-server");
    writeFileSync(script, "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 0.1; done\n");
    chmodSync(script, 0o755);

    // Definite-assignment: set inside the executor, which runs synchronously.
    let ready!: () => void;
    const running = new Promise<void>((resolve) => {
      ready = resolve;
    });
    // Answer the probe once the process is up, so `start` resolves.
    let spawned = false;
    const server = new ServerProcess(
      async () => {
        if (!spawned) throw new Error("connection refused");
        return "{}";
      },
      () => {},
      async () => {
        spawned = true;
        ready();
        return true;
      },
      () => {},
      50,
    );

    const start = server.start(script, tmpdir(), LOOPBACK, "full");
    await running;
    await start;

    const pid = server.pid();
    expect(pid).toBeDefined();

    server.stop();
    // Past the grace period, SIGKILL has landed.
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(() => process.kill(pid as number, 0)).toThrow();
  });

  it("refuses to bind the vault to a non-loopback address", async () => {
    let asked = 0;
    const server = new ServerProcess(unreachable, () => {}, async () => {
      asked += 1;
      return true;
    });

    await expect(
      server.start("/bin/echo", "/vaults/notes", "http://192.168.1.50:9010/mcp", "full"),
    ).rejects.toThrow(/network/);
    // Refused before the prompt: this is not the user's call to make.
    expect(asked).toBe(0);
  });

  it("hands the token to the server in its environment, never in argv", async () => {
    // The script prints its environment's token and its arguments to stderr, then
    // fails — which is all the test needs from it.
    const script = join(mkdtempSync(join(tmpdir(), "obsearch-")), "echo-env");
    writeFileSync(script, '#!/bin/sh\necho "token=$OBSEARCH_TOKEN" >&2\necho "args=$*" >&2\nexit 1\n');
    chmodSync(script, 0o755);

    const lines: string[] = [];
    const shown: string[][] = [];
    const server = new ServerProcess(
      unreachable,
      () => {},
      async (_program, args) => {
        shown.push(args);
        return true;
      },
      (line) => lines.push(line),
    );
    const token = "t".repeat(32);

    await expect(server.start(script, tmpdir(), LOOPBACK, "full", token)).rejects.toThrow();

    expect(lines).toContain(`token=${token}`);
    expect(lines.find((line) => line.startsWith("args="))).not.toContain(token);
    expect(shown[0]).not.toContain(token);
  });

  it("does not spawn next to a server that answers with a token mismatch", async () => {
    // 401 means something holds the port. Treating it as "down" spawned a second
    // process that could only fail to bind.
    let asked = 0;
    const server = new ServerProcess(
      async () => {
        throw new ObsearchUnauthorized(LOOPBACK);
      },
      () => {},
      async () => {
        asked += 1;
        return true;
      },
    );

    const message = await server.start("/bin/echo", "/vaults/notes", LOOPBACK, "full", "x".repeat(32));

    expect(asked).toBe(0);
    expect(message).toMatch(/different access token/);
    expect(server.getState()).toBe("running");
  });
});

describe("serveEnv", () => {
  it("sets the token without touching the rest of the environment", () => {
    const env = serveEnv({ PATH: "/usr/bin" }, "secret-secret-secret");
    expect(env).toEqual({ PATH: "/usr/bin", OBSEARCH_TOKEN: "secret-secret-secret" });
  });

  it("drops an inherited token, which would make the server refuse its own plugin", () => {
    expect(serveEnv({ OBSEARCH_TOKEN: "inherited-inherited" }, "ours-ours-ours-ours")).toEqual({
      OBSEARCH_TOKEN: "ours-ours-ours-ours",
    });
    expect(serveEnv({ OBSEARCH_TOKEN: "inherited-inherited" }, null)).toEqual({});
  });
});

describe("readyDeadline", () => {
  it("is the quiet timeout after the last output", () => {
    expect(readyDeadline(1_000, 5_000, 30_000, 600_000)).toBe(35_000);
  });

  it("never runs past the hard cap, however chatty the server is", () => {
    expect(readyDeadline(0, 590_000, 30_000, 600_000)).toBe(600_000);
  });

  it("counts from the start when nothing has been said yet", () => {
    expect(readyDeadline(1_000, 0, 30_000, 600_000)).toBe(31_000);
  });
});

describe("default server command", () => {
  it("keeps the pinned version range as one argument", () => {
    // No shell and no quote parsing: a space in the range would split it.
    expect(splitCommand(DEFAULT_SERVER_COMMAND)).toEqual({
      program: "uvx",
      args: ["--from", "obsearch>=0.1,<0.2", "obsearch"],
    });
  });

  it("upgrades the old unpinned default", () => {
    expect(migrateServerCommand("uvx obsearch")).toBe(DEFAULT_SERVER_COMMAND);
  });

  it("leaves a command the user chose alone", () => {
    expect(migrateServerCommand("/opt/venv/bin/obsearch")).toBe("/opt/venv/bin/obsearch");
    expect(migrateServerCommand("uvx --from ~/dist/obsearch.whl obsearch")).toBe(
      "uvx --from ~/dist/obsearch.whl obsearch",
    );
  });
});

describe("withPort", () => {
  it("changes only the port", () => {
    expect(withPort("http://127.0.0.1:9000/mcp", 9001)).toBe("http://127.0.0.1:9001/mcp");
    expect(withPort("http://localhost:9000/mcp/", 9123)).toBe("http://localhost:9123/mcp/");
  });
});

describe("findFreePort", () => {
  it("takes the first free neighbour of the taken port", async () => {
    const busy = new Set([9001, 9002]);
    const tried: number[] = [];
    const port = await findFreePort("127.0.0.1", 9000, async (_host, candidate) => {
      tried.push(candidate);
      return !busy.has(candidate);
    });
    expect(port).toBe(9003);
    expect(tried).toEqual([9001, 9002, 9003]);
  });

  it("lets the OS choose when every neighbour is taken", async () => {
    const port = await findFreePort("127.0.0.1", 9000, async () => false);
    expect(port).toBeGreaterThan(0);
    expect(await canListen("127.0.0.1", port!)).toBe(true);
  });

  it("sees a port a real listener holds as taken", async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const address = holder.address();
    const held = address && typeof address === "object" ? address.port : 0;
    try {
      expect(await canListen("127.0.0.1", held)).toBe(false);
      const port = await findFreePort("127.0.0.1", held - 1);
      expect(port).not.toBe(held);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });
});
