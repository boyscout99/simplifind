/**
 * Finding the program a server command names, the way a shell would have.
 *
 * Obsidian launched from the Finder (or a desktop launcher) does not inherit
 * the login shell's `PATH`: on macOS it gets `/usr/bin:/bin:/usr/sbin:/sbin`.
 * uv's installer puts `uvx` in `~/.local/bin` and Homebrew in
 * `/opt/homebrew/bin`, neither of which is on that list — so the default
 * command, `uvx …`, failed with ENOENT on exactly the machines where a user had
 * done everything right. This module looks where those installers actually put
 * things, and returns an absolute path so the confirmation dialog shows the
 * binary that will really run.
 *
 * No Obsidian imports; the filesystem check is injected, so it runs under vitest
 * without touching disk.
 */

import { accessSync, constants } from "fs";
import { homedir } from "os";

/** Thrown when a command names a program that cannot be found anywhere we look. */
export class ProgramNotFound extends Error {
  constructor(public readonly program: string) {
    super(`Couldn't find "${program}".`);
    this.name = "ProgramNotFound";
  }
}

export interface ResolveOptions {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  /** True when `path` is an executable file. */
  exists: (path: string) => boolean;
}

/**
 * Where uv and Homebrew install binaries, in addition to whatever `PATH` holds.
 *
 * Ordered by how likely each is to hold a *user's* install: uv's own installer
 * first, then the package managers.
 */
export function fallbackDirs(home: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return [`${home}\\.local\\bin`, `${home}\\.cargo\\bin`];
  }
  return [
    `${home}/.local/bin`,
    `${home}/.cargo/bin`,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
  ];
}

/** True when the program is a path rather than a bare name to look up. */
function isPath(program: string, platform: NodeJS.Platform): boolean {
  return program.includes("/") || (platform === "win32" && program.includes("\\"));
}

/**
 * The absolute path a bare program name resolves to, or null when it is nowhere.
 *
 * A program that is already a path is returned unchanged: it is the user's
 * explicit choice, and if it is wrong `spawn` reports that more precisely than
 * a lookup could.
 */
export function resolveProgram(program: string, options: ResolveOptions): string | null {
  const { env, home, platform, exists } = options;
  if (isPath(program, platform)) return program;

  const windows = platform === "win32";
  const sep = windows ? "\\" : "/";
  const delimiter = windows ? ";" : ":";
  // Windows spells it `Path`, and Node's env object is only case-insensitive there
  // when it is the real `process.env`, not a copy.
  const pathVar = env.PATH ?? env.Path ?? "";
  const dirs = [...pathVar.split(delimiter).filter(Boolean), ...fallbackDirs(home, platform)];
  const names =
    windows && !/\.[a-z0-9]+$/i.test(program) ? [`${program}.exe`, `${program}.cmd`, program] : [program];

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir.endsWith(sep) ? dir + name : dir + sep + name;
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `resolveProgram` against this machine. */
export function resolveOnHost(program: string): string | null {
  return resolveProgram(program, {
    env: process.env,
    home: homedir(),
    platform: process.platform,
    exists: isExecutable,
  });
}
