import { describe, expect, it } from "vitest";

import {
  countStale,
  formatDuration,
  parseIndexStatus,
  parseReindexProgress,
  parseReindexReport,
  relativeTime,
  type HasMtime,
} from "../src/index-status";

/** A real payload, captured from a running server. */
const LIVE_STATUS = JSON.stringify({
  vault_name: "notes",
  file_count: 210,
  chunk_count: 267,
  last_indexed_at: "2026-09-11T06:01:50.553603+00:00",
  bm25_ready: false,
  semantic_ready: false,
  embed_model: "ollama:qwen3-embedding:4b@8192",
  vector_count: 0,
  embeddable_count: 258,
  missing_count: 258,
});

const file = (mtime: number): HasMtime => ({ stat: { mtime } });

describe("parseIndexStatus", () => {
  it("reads every field off a live payload", () => {
    expect(parseIndexStatus(LIVE_STATUS)).toEqual({
      vaultName: "notes",
      fileCount: 210,
      chunkCount: 267,
      lastIndexedAt: Date.UTC(2026, 8, 11, 6, 1, 50, 553),
      embedModel: "ollama:qwen3-embedding:4b@8192",
      semanticReady: false,
      embeddableCount: 258,
      missingCount: 258,
    });
  });

  it("reads a backlog of zero as zero, not as absent", () => {
    // The difference that matters: 0 means "every note has vectors", null
    // means "this server does not report it".
    const status = parseIndexStatus(
      JSON.stringify({ embeddable_count: 201, missing_count: 0 }),
    );
    expect(status?.missingCount).toBe(0);
    expect(status?.embeddableCount).toBe(201);
  });

  it("reads the timestamp as the instant the server meant", () => {
    // The one real correctness hazard here: `Date.parse` reads an offset-less
    // timestamp as local time, which would shift the staleness boundary by
    // hours on any machine that is not on UTC.
    expect(parseIndexStatus(LIVE_STATUS)?.lastIndexedAt).toBe(
      Date.UTC(2026, 8, 11, 6, 1, 50, 553),
    );
  });

  it("treats a never-indexed vault as normal, not as an error", () => {
    const status = parseIndexStatus(JSON.stringify({ vault_name: "notes", last_indexed_at: null }));
    expect(status?.lastIndexedAt).toBeNull();
    expect(status?.vaultName).toBe("notes");
  });

  it("degrades field by field rather than throwing", () => {
    expect(parseIndexStatus("")).toBeNull();
    expect(parseIndexStatus("No results found.")).toBeNull();
    expect(parseIndexStatus("{}")).toEqual({
      vaultName: null,
      fileCount: null,
      chunkCount: null,
      lastIndexedAt: null,
      embedModel: null,
      semanticReady: false,
      embeddableCount: null,
      missingCount: null,
    });

    const odd = parseIndexStatus(
      JSON.stringify({ file_count: "210", chunk_count: -1, last_indexed_at: "never" }),
    );
    expect(odd).toEqual({
      vaultName: null,
      fileCount: null,
      chunkCount: null,
      lastIndexedAt: null,
      embedModel: null,
      semanticReady: false,
      embeddableCount: null,
      missingCount: null,
    });
  });
});

describe("countStale", () => {
  const indexedAt = Date.UTC(2026, 8, 11, 6, 0, 0);

  it("counts notes touched after the index was built", () => {
    expect(countStale([file(indexedAt + 1), file(indexedAt - 1), file(indexedAt + 9_000)], indexedAt)).toBe(2);
  });

  it("counts nothing when there is nothing to count", () => {
    expect(countStale([], indexedAt)).toBe(0);
    expect(countStale([file(indexedAt - 1)], indexedAt)).toBe(0);
  });

  it("counts every note when they are all newer", () => {
    expect(countStale([file(indexedAt + 1), file(indexedAt + 2)], indexedAt)).toBe(2);
  });

  it("does not count a note saved exactly at the boundary", () => {
    // Strict `>`: under-counting a note saved mid-run is the safe direction,
    // and the next edit to it fixes the count.
    expect(countStale([file(indexedAt)], indexedAt)).toBe(0);
  });

  it("reports unknown freshness as zero, not as everything", () => {
    expect(countStale([file(indexedAt + 1), file(indexedAt + 2)], null)).toBe(0);
  });
});

describe("relativeTime", () => {
  const now = Date.UTC(2026, 8, 13, 12, 0, 0);

  it("does not bother with seconds", () => {
    expect(relativeTime(now - 1_000, now)).toBe("just now");
    expect(relativeTime(now - 59_000, now)).toBe("just now");
  });

  it("steps up through minutes, hours and days", () => {
    expect(relativeTime(now - 60_000, now)).toBe("1 minute ago");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 minutes ago");
    expect(relativeTime(now - 3_600_000, now)).toBe("1 hour ago");
    expect(relativeTime(now - 5 * 3_600_000, now)).toBe("5 hours ago");
    expect(relativeTime(now - 86_400_000, now)).toBe("1 day ago");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2 days ago");
    expect(relativeTime(now - 90 * 86_400_000, now)).toBe("90 days ago");
  });

  it("reads a future timestamp as clock skew, not as the future", () => {
    expect(relativeTime(now + 3 * 60_000, now)).toBe("just now");
  });
});

describe("parseReindexReport", () => {
  it("reads a real report", () => {
    expect(
      parseReindexReport(
        JSON.stringify({
          files: 210,
          chunks: 267,
          added: 3,
          changed: 5,
          removed: 1,
          embedded_files: 8,
          semantic: true,
        }),
      ),
    ).toEqual({
      files: 210,
      chunks: 267,
      added: 3,
      changed: 5,
      removed: 1,
      embeddedFiles: 8,
      semantic: true,
      warning: null,
    });
  });

  it("carries the warning that stops a vector-less run reading as success", () => {
    const report = parseReindexReport(
      JSON.stringify({
        files: 210,
        chunks: 267,
        embedded_files: 0,
        semantic: false,
        warning: "embedding backend ollama:qwen3-embedding:4b unavailable — no vectors written",
      }),
    );
    expect(report?.semantic).toBe(false);
    expect(report?.warning).toMatch(/unavailable/);
  });

  it("returns null rather than throwing on anything unreadable", () => {
    expect(parseReindexReport("")).toBeNull();
    expect(parseReindexReport("Reindexed.")).toBeNull();
    // Without file and chunk counts there is no sentence worth showing.
    expect(parseReindexReport(JSON.stringify({ added: 3 }))).toBeNull();
  });
});

describe("parseReindexProgress", () => {
  it("reads a mid-run payload", () => {
    expect(
      parseReindexProgress(
        JSON.stringify({
          running: true,
          done: 138,
          total: 258,
          phase: "embedding",
          started_at: "2026-09-14T08:00:00+00:00",
          finished_at: null,
          embedded: 138,
          error: null,
        }),
      ),
    ).toEqual({
      running: true,
      done: 138,
      total: 258,
      phase: "embedding",
      embedded: 138,
      error: null,
    });
  });

  it("reads an idle server as idle rather than as a stalled run", () => {
    const idle = parseReindexProgress(JSON.stringify({ running: false, phase: "idle" }));
    expect(idle).toEqual({
      running: false,
      done: 0,
      total: 0,
      phase: "idle",
      embedded: 0,
      error: null,
    });
  });

  it("degrades rather than throwing, like every other parser here", () => {
    expect(parseReindexProgress("")).toBeNull();
    expect(parseReindexProgress("not json")).toBeNull();
    // A payload with nothing usable still parses: the bar just has no fraction.
    expect(parseReindexProgress("{}")?.total).toBe(0);
  });
});

describe("formatDuration", () => {
  it("matches the CLI bar's wording", () => {
    expect(formatDuration(9)).toBe("9s");
    expect(formatDuration(59)).toBe("59s");
    expect(formatDuration(64)).toBe("1m04s");
    expect(formatDuration(3599)).toBe("59m59s");
    expect(formatDuration(7860)).toBe("2h11m");
  });

  it("never renders a negative or nonsensical duration", () => {
    expect(formatDuration(-5)).toBe("0s");
    expect(formatDuration(Number.NaN)).toBe("0s");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0s");
  });
});
