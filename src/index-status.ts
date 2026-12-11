/**
 * Reading the `index_status` payload, and answering "how stale is this index?".
 *
 * The plugin is a pure consumer of an index built out of band, so nothing in
 * Obsidian says when that index was last built. A vault that has drifted for
 * weeks looks exactly like a fresh one — searches just quietly miss recent
 * notes. This module turns the payload the server already sends into the two
 * numbers that make that visible: when it was built, and how many notes have
 * changed since.
 *
 * Separate from `vault-identity.ts`, which answers one unrelated question ("am I
 * searching the wrong vault?") and would gain a second reason to change.
 *
 * No Obsidian imports — pure, so it runs under vitest.
 */

export interface IndexStatus {
  vaultName: string | null;
  fileCount: number | null;
  chunkCount: number | null;
  /** Epoch ms; null when never indexed, or when the server's timestamp is unreadable. */
  lastIndexedAt: number | null;
  embedModel: string | null;
  semanticReady: boolean;
  /** Notes the manifest says should have vectors; null when the server is older. */
  embeddableCount: number | null;
  /**
   * How many of those have none.
   *
   * The number that makes a silently-failed index visible: a run that found no
   * embedding backend still reports its file and chunk counts, and only this
   * stays pinned at the size of the vault.
   */
  missingCount: number | null;
}

/** What a reindex actually did. */
export interface ReindexReport {
  files: number;
  chunks: number;
  added: number;
  changed: number;
  removed: number;
  embeddedFiles: number;
  semantic: boolean;
  /** Why this run wrote no vectors, when it did not; null when all was well. */
  warning: string | null;
}

/** How far a running reindex has got, from the `reindex_progress` tool. */
export interface ReindexProgress {
  running: boolean;
  done: number;
  total: number;
  /** `"scanning"` | `"embedding"` | `"idle"` — treated as opaque text here. */
  phase: string;
  embedded: number;
  error: string | null;
}

/**
 * Structural on purpose, so `TFile` satisfies it and nothing here needs an
 * obsidian import.
 */
export interface HasMtime {
  stat: { mtime: number };
}

/**
 * Parse an `index_status` payload; null when it is not JSON at all.
 *
 * Per-field fallbacks rather than an all-or-nothing schema check: a server that
 * grows or drops a field should cost the one row that reads it, not the whole
 * freshness display. Total, like `serverVaultName` — the callers are UI paths
 * that have nothing useful to do with a throw.
 */
export function parseIndexStatus(json: string): IndexStatus | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  return {
    vaultName: text(parsed.vault_name),
    fileCount: count(parsed.file_count),
    chunkCount: count(parsed.chunk_count),
    lastIndexedAt: instant(parsed.last_indexed_at),
    embedModel: text(parsed.embed_model),
    semanticReady: parsed.semantic_ready === true,
    embeddableCount: count(parsed.embeddable_count),
    missingCount: count(parsed.missing_count),
  };
}

/** Parse a `reindex_vault` report; null when it is unreadable. */
export function parseReindexReport(json: string): ReindexReport | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const files = count(parsed.files);
  const chunks = count(parsed.chunks);
  if (files === null || chunks === null) return null;

  return {
    files,
    chunks,
    added: count(parsed.added) ?? 0,
    changed: count(parsed.changed) ?? 0,
    removed: count(parsed.removed) ?? 0,
    embeddedFiles: count(parsed.embedded_files) ?? 0,
    semantic: parsed.semantic === true,
    warning: text(parsed.warning),
  };
}

/**
 * Parse a `reindex_progress` payload; null when it is unreadable.
 *
 * Total, like the parsers above — this one is polled on a timer while a
 * rebuild runs, and a throw there would surface as an unhandled rejection
 * once a second rather than as anything a user could act on.
 *
 * A server without the tool answers with an error, never with a payload, so
 * the caller sees the rejection rather than a zeroed bar.
 */
export function parseReindexProgress(json: string): ReindexProgress | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  return {
    running: parsed.running === true,
    done: count(parsed.done) ?? 0,
    total: count(parsed.total) ?? 0,
    phase: text(parsed.phase) ?? "idle",
    embedded: count(parsed.embedded) ?? 0,
    error: text(parsed.error),
  };
}

/**
 * A short duration: `9s`, `1m04s`, `2h11m`.
 *
 * Deliberately the same shape as the CLI's `_format_duration`, so a rebuild
 * watched in a terminal and one watched in the settings tab read alike.
 */
export function formatDuration(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m${pad(total % 60)}s`;
  return `${Math.floor(total / 3600)}h${pad(Math.floor((total % 3600) / 60))}m`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * How many of these files changed after the index was built.
 *
 * Counts edited notes as well as new ones: an edited note is just as stale in
 * the index as a new one, and the plugin has no list of indexed paths to diff
 * against without a much heavier round trip.
 *
 * Strict `>`, so a note saved during the index run is under-counted rather than
 * over-counted — the conservative direction, and the next edit fixes it.
 * Unknown `lastIndexedAt` means unknown freshness, which is reported as 0 and
 * rendered as nothing at all, never as "everything is stale".
 *
 * Takes the files rather than an array of numbers so recounting thousands of
 * notes on every vault event allocates nothing.
 */
export function countStale(files: readonly HasMtime[], lastIndexedAt: number | null): number {
  if (lastIndexedAt === null) return 0;
  let stale = 0;
  for (const file of files) {
    if (file.stat.mtime > lastIndexedAt) stale += 1;
  }
  return stale;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * "2 days ago", for an instant in the past.
 *
 * Hand-rolled rather than `Intl.RelativeTimeFormat` so the tests do not depend
 * on the machine's locale. A future timestamp is clock skew, not the future, so
 * it reads as "just now" rather than "in -3 minutes".
 */
export function relativeTime(thenMs: number, nowMs: number): string {
  const elapsed = nowMs - thenMs;
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return plural(Math.floor(elapsed / MINUTE), "minute");
  if (elapsed < DAY) return plural(Math.floor(elapsed / HOUR), "hour");
  return plural(Math.floor(elapsed / DAY), "day");
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** "1 note" / "3 notes" — shared by the status bar and the settings row. */
export function noteCount(n: number): string {
  return `${n} note${n === 1 ? "" : "s"}`;
}

/** A non-empty trimmed string, or null. */
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** A finite non-negative count, or null. */
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * An ISO timestamp as epoch ms, or null.
 *
 * The server always sends a timezone (`datetime.now(UTC).isoformat()`), but
 * `Date.parse` reads an offset-less timestamp as *local* time, which would
 * silently shift the staleness boundary by hours. Anything unparseable degrades
 * to "unknown" instead.
 */
function instant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
