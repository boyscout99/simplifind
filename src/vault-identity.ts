/**
 * Guard against searching the wrong vault.
 *
 * Plugin settings live *inside* the vault
 * (`.obsidian/plugins/obsearch/data.json`), so every vault already gets its own
 * endpoint — but they all start at the same default, `127.0.0.1:9000`. One
 * obsearch process serves exactly one vault, fixed at startup by `--vault`, so
 * a second vault left on the default silently searches the first one. Nothing
 * looks wrong: the hits render normally and only fail when opened, because the
 * path does not exist in this vault.
 *
 * `index_status` has always reported `vault_name`; nothing called it. This
 * module is that call.
 *
 * No Obsidian imports — pure, so it runs under vitest.
 */

import { noLog, type LogFn } from "./debug-log";
import { parseIndexStatus } from "./index-status";

/** Read `vault_name` out of an `index_status` payload; null when unreadable. */
export function serverVaultName(statusJson: string): string | null {
  return parseIndexStatus(statusJson)?.vaultName ?? null;
}

/**
 * Warning text when the endpoint serves some other vault; null when it matches
 * or when the answer is unknowable.
 *
 * Deliberately advisory. `vault_name` is obsearch's `[vault] name`, which a
 * user may legitimately set to something other than the folder name, so a
 * mismatch is reported alongside the results rather than replacing them —
 * a false positive must never cost someone their search.
 */
export function vaultMismatchWarning(
  serverName: string | null,
  localName: string,
): string | null {
  if (!serverName || !localName.trim()) return null;
  if (serverName.toLowerCase() === localName.trim().toLowerCase()) return null;
  return `Results are from the "${serverName}" vault, not "${localName}"`;
}

/**
 * One `index_status` call per endpoint, cached, never fatal.
 *
 * Takes a status-fetching function rather than the client so it stays pure of
 * transport concerns and is trivial to test.
 */
export class VaultGuard {
  /** `undefined` = not yet checked; `null` = checked and fine. */
  private verdict: string | null | undefined;

  constructor(
    private fetchStatus: () => Promise<string>,
    private localVaultName: string,
    private log: LogFn = noLog,
  ) {}

  /** Forget the cached verdict — the endpoint changed, so the answer may have. */
  reset(): void {
    this.verdict = undefined;
  }

  async check(): Promise<string | null> {
    if (this.verdict !== undefined) return this.verdict;
    try {
      this.verdict = vaultMismatchWarning(
        serverVaultName(await this.fetchStatus()),
        this.localVaultName,
      );
      this.log(
        this.verdict ? "warn" : "debug",
        this.verdict ? `vault mismatch: ${this.verdict}` : "vault check: endpoint serves this vault",
      );
    } catch {
      // The server is unreachable or the tool failed. Whatever the caller was
      // doing will report that itself; a mismatch warning would be noise on
      // top of a real error.
      this.verdict = null;
    }
    return this.verdict;
  }
}
