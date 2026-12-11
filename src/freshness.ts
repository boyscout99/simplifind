/**
 * The single owner of index-freshness state.
 *
 * Both the status bar and the settings tab read freshness, and both redraw for
 * reasons of their own. If either fetched for itself, the settings tab's
 * `display()` → fetch → redraw → `display()` cycle would spin forever, and the
 * status bar would issue a second HTTP call for a number it already had. So
 * neither fetches: they read `getSnapshot()` and are told when it changed.
 *
 * Takes injected functions rather than the client and the vault, like
 * `VaultGuard` and `ServerProcess` — that is what keeps it testable without
 * Obsidian.
 */

import { noLog, type LogFn } from "./debug-log";
import {
  countStale,
  parseIndexStatus,
  parseReindexProgress,
  type HasMtime,
  type IndexStatus,
  type ReindexProgress,
} from "./index-status";

/**
 * How long a fetched status is treated as current.
 *
 * `last_indexed_at` only moves when something reindexes, and the stale count
 * only moves when the vault changes — which vault events report for free. This
 * window exists to absorb repeated `display()` calls, not to poll.
 */
const THROTTLE_MS = 30_000;

/**
 * How often to ask a running rebuild how far it has got.
 *
 * A note takes seconds to embed, so anything faster redraws the same numbers;
 * anything much slower and the bar visibly lags the work.
 */
const PROGRESS_POLL_MS = 1500;

export interface FreshnessSnapshot {
  status: IndexStatus | null;
  staleCount: number;
  reindexing: boolean;
  /** Why the last fetch failed; null when it worked or has not run. */
  error: string | null;
  /**
   * Whether a fetch has finished since the last `clear()`.
   *
   * What tells "still reading" apart from "read, but got nothing usable": both
   * have no status and no error, and only the second is worth a warning.
   */
  loaded: boolean;
  /** How far the running rebuild has got; null when none is running. */
  progress: ReindexProgress | null;
  /**
   * When the running rebuild started, as epoch ms — the clock an ETA is
   * measured against.
   *
   * Kept out of the change key deliberately: it is read live, and folding a
   * value that moves every millisecond into the key would redraw the settings
   * tab continuously.
   */
  progressStartedAt: number | null;
}

export class IndexFreshness {
  private status: IndexStatus | null = null;
  private staleCount = 0;
  private reindexing = false;
  private error: string | null = null;
  private progress: ReindexProgress | null = null;
  private progressStartedAt: number | null = null;

  private lastFetchAt: number | null = null;
  /** The in-flight fetch, so concurrent callers share one round trip. */
  private inflight: Promise<void> | null = null;
  /** The generation `inflight` was started under; a fetch from an older one is not worth joining. */
  private inflightGeneration = -1;
  /** Bumped by `clear()`, so a reply for a discarded endpoint is dropped. */
  private generation = 0;
  /** The last snapshot the listener was told about, as a comparable key. */
  private announced = "";

  constructor(
    private fetchStatus: () => Promise<string>,
    private runReindex: () => Promise<string>,
    private fetchProgress: () => Promise<string>,
    private listFiles: () => readonly HasMtime[],
    private onChange: () => void,
    private log: LogFn = noLog,
  ) {
    this.announced = this.key();
  }

  getSnapshot(): FreshnessSnapshot {
    return {
      status: this.status,
      staleCount: this.staleCount,
      reindexing: this.reindexing,
      error: this.error,
      loaded: this.lastFetchAt !== null,
      progress: this.progress,
      progressStartedAt: this.progressStartedAt,
    };
  }

  /**
   * Fetch the index status, at most once per {@link THROTTLE_MS} unless forced.
   *
   * Never throws: a settings tab drawing itself has nothing useful to do with a
   * rejected promise, and the endpoint being down is already reported by the
   * server-state row right above. Same stance as `VaultGuard.check()`.
   *
   * De-duplication and throttling are both needed. The throttle alone would
   * still let the redraw loop run once per window; de-duplication alone would
   * let every `display()` fetch.
   */
  async refresh(force = false): Promise<void> {
    // Only a fetch from the current generation is worth joining. One started
    // before a `clear()` will drop its own reply, so joining it would make the
    // refresh that follows a clear — a new token, a new endpoint, a server that
    // just came up — a no-op, and leave the snapshot empty with nothing left to
    // redraw it.
    if (this.inflight && this.inflightGeneration === this.generation) return this.inflight;
    if (!force && this.lastFetchAt !== null && Date.now() - this.lastFetchAt < THROTTLE_MS) {
      return;
    }
    const fetch: Promise<void> = this.fetchOnce().finally(() => {
      // A superseded fetch settling late must not unhook its replacement.
      if (this.inflight === fetch) this.inflight = null;
    });
    this.inflight = fetch;
    this.inflightGeneration = this.generation;
    return fetch;
  }

  private async fetchOnce(): Promise<void> {
    const generation = this.generation;
    try {
      const status = parseIndexStatus(await this.fetchStatus());
      if (generation !== this.generation) return; // endpoint changed under us
      this.status = status;
      this.staleCount = countStale(this.listFiles(), status?.lastIndexedAt ?? null);
      this.error = null;
    } catch (error) {
      if (generation !== this.generation) return;
      this.log("warn", `status fetch failed: ${(error as Error).message}`);
      this.status = null;
      this.staleCount = 0;
      this.error = (error as Error).message;
    } finally {
      if (generation === this.generation) this.lastFetchAt = Date.now();
    }
    this.notify();
  }

  /**
   * Recount stale notes against the timestamp already in hand — no HTTP.
   *
   * This is the whole reason vault events are cheap enough to listen to: the
   * count can only change when the vault changes, and answering that needs
   * nothing from the server.
   */
  recount(): void {
    this.staleCount = countStale(this.listFiles(), this.status?.lastIndexedAt ?? null);
    this.notify();
  }

  /**
   * Rebuild the index, then refresh from the result.
   *
   * `reindexing` lives here rather than in a settings-tab local because
   * `display()` rebuilds the tab from scratch: a local flag would be lost the
   * moment anything else redrew, the button would pop back to "Reindex now"
   * mid-run, and a second click would queue a second rebuild behind the index
   * lock.
   *
   * Throws what the client threw. The status fetch that follows is what updates
   * the numbers, and it is deliberately inside the flag, so the button stays
   * disabled until the row it redraws into is true.
   *
   * The rebuild request itself stays open for the whole run and carries no
   * progress, so a timer asks the server separately — which only answers
   * because the tool runs off the server's event loop.
   */
  async reindex(): Promise<string> {
    if (this.reindexing) throw new Error("A reindex is already running.");
    this.reindexing = true;
    this.progress = null;
    const startedAt = Date.now();
    this.progressStartedAt = startedAt;
    this.notify();
    this.log("info", "reindex started");
    const timer = setInterval(() => void this.pollProgress(), PROGRESS_POLL_MS);
    try {
      const report = await this.runReindex();
      this.log("info", `reindex finished in ${Date.now() - startedAt} ms`);
      await this.refresh(true);
      return report;
    } catch (error) {
      this.log(
        "error",
        `reindex failed after ${Date.now() - startedAt} ms: ${(error as Error).name}`,
      );
      throw error;
    } finally {
      clearInterval(timer);
      this.reindexing = false;
      this.progress = null;
      this.progressStartedAt = null;
      this.notify();
    }
  }

  /**
   * Read the running rebuild's progress into the snapshot.
   *
   * Never throws and never reports: a poll that fails changes nothing the user
   * can act on, the rebuild is still running, and it is the rebuild's own
   * result that reports the outcome. Same never-throws stance as `refresh()`.
   */
  private async pollProgress(): Promise<void> {
    const generation = this.generation;
    try {
      const progress = parseReindexProgress(await this.fetchProgress());
      // A reply that outlived the run it described — or the endpoint it came
      // from — would otherwise leave a finished bar on screen.
      if (generation !== this.generation || !this.reindexing) return;
      this.progress = progress;
      this.notify();
    } catch {
      // An older server has no `reindex_progress` tool at all. The rebuild
      // still works; it just has no bar.
    }
  }

  /** Forget everything — the server stopped, or the endpoint changed. */
  clear(): void {
    this.generation += 1;
    this.status = null;
    this.staleCount = 0;
    this.error = null;
    this.lastFetchAt = null;
    this.notify();
  }

  /**
   * Tell the listener, but only when something it renders actually changed.
   *
   * This is what breaks the redraw loop: `display()` → `refresh()` → `onChange`
   * → `settingTab.refresh()` → `display()` → … An unchanged payload — the
   * common case — ends the chain here.
   */
  private notify(): void {
    const key = this.key();
    if (key === this.announced) return;
    this.announced = key;
    this.onChange();
  }

  private key(): string {
    return [
      this.status?.lastIndexedAt ?? "-",
      this.status?.fileCount ?? "-",
      this.status?.chunkCount ?? "-",
      this.staleCount,
      this.reindexing,
      this.error ?? "-",
      // A fetch that parsed to nothing leaves every other field as it was, so
      // without this the tab would keep saying "reading" forever.
      this.lastFetchAt !== null,
      // Without these the bar would be drawn once and then never redrawn,
      // because every poll would announce a payload the key called identical.
      this.progress?.done ?? "-",
      this.progress?.total ?? "-",
      this.progress?.phase ?? "-",
      this.progress?.error ?? "-",
    ].join("|");
  }
}
