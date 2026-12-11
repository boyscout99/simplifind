import { describe, expect, it, vi } from "vitest";

import { IndexFreshness } from "../src/freshness";
import type { HasMtime } from "../src/index-status";

const INDEXED_AT = Date.UTC(2026, 8, 11, 6, 0, 0);

const status = (lastIndexedAt: string | null = new Date(INDEXED_AT).toISOString()) =>
  JSON.stringify({
    vault_name: "notes",
    file_count: 210,
    chunk_count: 267,
    last_indexed_at: lastIndexedAt,
    semantic_ready: true,
    embed_model: "ollama:qwen3-embedding:4b@8192",
  });

const file = (mtime: number): HasMtime => ({ stat: { mtime } });

/** A promise plus the handles to settle it, so a call can be held open mid-test. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A `reindex_progress` payload, mid-embed by default. */
const progress = (done = 0, total = 0) =>
  JSON.stringify({
    running: true,
    done,
    total,
    phase: "embedding",
    embedded: done,
    error: null,
  });

/** A freshness instance with every injected function spied on. */
function harness(options: { files?: HasMtime[] } = {}) {
  const fetchStatus = vi.fn(async () => status());
  const runReindex = vi.fn(async () => JSON.stringify({ files: 210, chunks: 267 }));
  const fetchProgress = vi.fn(async () => progress());
  const listFiles = vi.fn(() => options.files ?? []);
  const onChange = vi.fn();
  const freshness = new IndexFreshness(
    fetchStatus,
    runReindex,
    fetchProgress,
    listFiles,
    onChange,
  );
  return { freshness, fetchStatus, runReindex, fetchProgress, listFiles, onChange };
}

describe("IndexFreshness.refresh", () => {
  it("reads the index status into a snapshot", async () => {
    const { freshness } = harness({ files: [file(INDEXED_AT + 1), file(INDEXED_AT - 1)] });

    await freshness.refresh();

    const snapshot = freshness.getSnapshot();
    expect(snapshot.status?.fileCount).toBe(210);
    expect(snapshot.status?.lastIndexedAt).toBe(INDEXED_AT);
    expect(snapshot.staleCount).toBe(1);
    expect(snapshot.error).toBeNull();
  });

  it("shares one round trip between concurrent callers", async () => {
    const pending = deferred<string>();
    const { freshness, fetchStatus } = harness();
    fetchStatus.mockReturnValue(pending.promise);

    // The status bar and the settings tab can ask at the same instant.
    const both = Promise.all([freshness.refresh(), freshness.refresh()]);
    pending.resolve(status());
    await both;

    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it("throttles, and forcing gets through anyway", async () => {
    const { freshness, fetchStatus } = harness();

    await freshness.refresh();
    await freshness.refresh();
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    await freshness.refresh(true);
    expect(fetchStatus).toHaveBeenCalledTimes(2);
  });

  it("does not announce a change when the same payload comes back", async () => {
    // The regression test for the settings redraw loop: display() → refresh() →
    // onChange → settingTab.refresh() → display() → … An unchanged index has to
    // end that chain.
    const { freshness, onChange } = harness();

    await freshness.refresh();
    expect(onChange).toHaveBeenCalledTimes(1); // null → populated is a real change

    await freshness.refresh(true);
    await freshness.refresh(true);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("announces a change when the index was actually rebuilt", async () => {
    const { freshness, fetchStatus, onChange } = harness();

    await freshness.refresh();
    fetchStatus.mockResolvedValue(status(new Date(INDEXED_AT + 60_000).toISOString()));
    await freshness.refresh(true);

    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("never rejects when the server is unreachable", async () => {
    const { freshness, fetchStatus } = harness({ files: [file(INDEXED_AT + 1)] });
    fetchStatus.mockRejectedValue(new Error("Can't reach obsearch at http://127.0.0.1:9000/mcp"));

    await expect(freshness.refresh()).resolves.toBeUndefined();

    const snapshot = freshness.getSnapshot();
    expect(snapshot.status).toBeNull();
    expect(snapshot.staleCount).toBe(0);
    expect(snapshot.error).toMatch(/Can't reach obsearch/);
  });

  it("counts nothing when the vault was never indexed", async () => {
    const { freshness, fetchStatus } = harness({ files: [file(INDEXED_AT + 1)] });
    fetchStatus.mockResolvedValue(status(null));

    await freshness.refresh();

    expect(freshness.getSnapshot().staleCount).toBe(0);
  });
});

describe("IndexFreshness.recount", () => {
  it("recounts without touching the server", async () => {
    const files = [file(INDEXED_AT - 1)];
    const { freshness, fetchStatus, onChange } = harness({ files });

    await freshness.refresh();
    expect(freshness.getSnapshot().staleCount).toBe(0);

    files.push(file(INDEXED_AT + 5_000));
    freshness.recount();

    expect(freshness.getSnapshot().staleCount).toBe(1);
    expect(fetchStatus).toHaveBeenCalledTimes(1); // the refresh above, and nothing since
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("stays quiet when the count did not move", async () => {
    const { freshness, onChange } = harness({ files: [file(INDEXED_AT - 1)] });

    await freshness.refresh();
    onChange.mockClear();
    freshness.recount();

    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("IndexFreshness.reindex", () => {
  it("flags the rebuild while it runs, then refreshes from the result", async () => {
    const pending = deferred<string>();
    const { freshness, runReindex, fetchStatus } = harness();
    runReindex.mockReturnValue(pending.promise);
    fetchStatus.mockResolvedValue(status(new Date(INDEXED_AT + 60_000).toISOString()));

    const running = freshness.reindex();
    expect(freshness.getSnapshot().reindexing).toBe(true);

    pending.resolve(JSON.stringify({ files: 210, chunks: 267 }));
    await running;

    expect(freshness.getSnapshot().reindexing).toBe(false);
    // The follow-up fetch is what makes the numbers true again.
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    expect(freshness.getSnapshot().status?.lastIndexedAt).toBe(INDEXED_AT + 60_000);
  });

  it("clears the flag even when the rebuild fails", async () => {
    // A button stuck on "Reindexing…" forever is worse than the failure itself.
    const { freshness, runReindex } = harness();
    runReindex.mockRejectedValue(new Error("reindex_vault failed"));

    await expect(freshness.reindex()).rejects.toThrow("reindex_vault failed");
    expect(freshness.getSnapshot().reindexing).toBe(false);
  });

  it("keeps the previous numbers when the rebuild fails", async () => {
    const { freshness, runReindex } = harness();
    await freshness.refresh();
    runReindex.mockRejectedValue(new Error("reindex_vault failed"));

    await expect(freshness.reindex()).rejects.toThrow();

    // Stale numbers beat no numbers.
    expect(freshness.getSnapshot().status?.fileCount).toBe(210);
  });

  it("refuses to queue a second rebuild behind the first", async () => {
    const pending = deferred<string>();
    const { freshness, runReindex } = harness();
    runReindex.mockReturnValue(pending.promise);

    const running = freshness.reindex();
    await expect(freshness.reindex()).rejects.toThrow(/already running/);

    pending.resolve("{}");
    await running;
    expect(runReindex).toHaveBeenCalledTimes(1);
  });
});

describe("IndexFreshness.reindex progress", () => {
  /** Runs the body with fake timers, restoring real ones whatever happens. */
  async function withFakeTimers(body: () => Promise<void>): Promise<void> {
    vi.useFakeTimers();
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
  }

  it("polls while the rebuild runs, and stops once it ends", async () => {
    await withFakeTimers(async () => {
      const pending = deferred<string>();
      const { freshness, runReindex, fetchProgress } = harness();
      runReindex.mockReturnValue(pending.promise);

      const running = freshness.reindex();
      await vi.advanceTimersByTimeAsync(3200);
      expect(fetchProgress).toHaveBeenCalledTimes(2);

      pending.resolve(JSON.stringify({ files: 210, chunks: 267 }));
      await running;

      // The `finally` has to clear the interval, or the plugin polls a server
      // about a rebuild that ended, forever.
      const polls = fetchProgress.mock.calls.length;
      await vi.advanceTimersByTimeAsync(6000);
      expect(fetchProgress).toHaveBeenCalledTimes(polls);
      expect(freshness.getSnapshot().progress).toBeNull();
      expect(freshness.getSnapshot().progressStartedAt).toBeNull();
    });
  });

  it("redraws for a progress change, and only for a change", async () => {
    // The frozen-bar regression: progress has to be part of the change key, or
    // notify() calls every poll identical and the UI never redraws.
    await withFakeTimers(async () => {
      const pending = deferred<string>();
      const { freshness, runReindex, fetchProgress, onChange } = harness();
      runReindex.mockReturnValue(pending.promise);
      fetchProgress.mockResolvedValue(progress(3, 258));

      const running = freshness.reindex();
      onChange.mockClear(); // the reindexing flag already announced itself

      await vi.advanceTimersByTimeAsync(1500);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(freshness.getSnapshot().progress?.done).toBe(3);
      expect(freshness.getSnapshot().progress?.total).toBe(258);

      // Same numbers again: nothing on screen would differ.
      await vi.advanceTimersByTimeAsync(1500);
      expect(onChange).toHaveBeenCalledTimes(1);

      fetchProgress.mockResolvedValue(progress(4, 258));
      await vi.advanceTimersByTimeAsync(1500);
      expect(onChange).toHaveBeenCalledTimes(2);

      pending.resolve("{}");
      await running;
    });
  });

  it("never lets a failed poll reject the rebuild", async () => {
    // An older server has no `reindex_progress` tool; the rebuild still works.
    await withFakeTimers(async () => {
      const pending = deferred<string>();
      const { freshness, runReindex, fetchProgress } = harness();
      runReindex.mockReturnValue(pending.promise);
      fetchProgress.mockRejectedValue(new Error("Unknown tool: reindex_progress"));

      const running = freshness.reindex();
      await vi.advanceTimersByTimeAsync(3200);

      pending.resolve(JSON.stringify({ files: 210, chunks: 267 }));
      await expect(running).resolves.toBeTruthy();
      expect(freshness.getSnapshot().progress).toBeNull();
      expect(freshness.getSnapshot().error).toBeNull();
    });
  });
});

describe("IndexFreshness.clear", () => {
  it("forgets the snapshot when the server stops", async () => {
    const { freshness, onChange } = harness({ files: [file(INDEXED_AT + 1)] });
    await freshness.refresh();

    freshness.clear();

    expect(freshness.getSnapshot().status).toBeNull();
    expect(freshness.getSnapshot().staleCount).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("re-fetches immediately after a clear, throttle notwithstanding", async () => {
    const { freshness, fetchStatus } = harness();
    await freshness.refresh();

    freshness.clear();
    await freshness.refresh();

    expect(fetchStatus).toHaveBeenCalledTimes(2);
  });

  it("drops a reply that arrives after the endpoint changed", async () => {
    const pending = deferred<string>();
    const { freshness, fetchStatus } = harness();
    fetchStatus.mockReturnValue(pending.promise);

    const running = freshness.refresh();
    freshness.clear();
    pending.resolve(status());
    await running;

    // That payload described the old endpoint's index, not this one's.
    expect(freshness.getSnapshot().status).toBeNull();
  });

  it("starts a fresh fetch when refreshed during a fetch the clear discarded", async () => {
    // The token-change path: `clear()` then `refresh(true)` while a fetch made
    // with the old token is still open. Joining that fetch left the snapshot
    // empty with no error — "Could not read the index status." for good.
    const stale = deferred<string>();
    const { freshness, fetchStatus, onChange } = harness();
    fetchStatus.mockReturnValueOnce(stale.promise);

    const first = freshness.refresh();
    freshness.clear();
    const second = freshness.refresh(true);
    await second;

    expect(fetchStatus).toHaveBeenCalledTimes(2);
    expect(freshness.getSnapshot().status?.fileCount).toBe(210);
    expect(onChange).toHaveBeenCalled();

    // The superseded reply landing late changes nothing.
    stale.resolve(status(null));
    await first;
    expect(freshness.getSnapshot().status?.lastIndexedAt).toBe(INDEXED_AT);
  });

  it("does not let a superseded fetch unhook its replacement", async () => {
    const stale = deferred<string>();
    const current = deferred<string>();
    const { freshness, fetchStatus } = harness();
    fetchStatus.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);

    const first = freshness.refresh();
    freshness.clear();
    const second = freshness.refresh(true);
    stale.resolve(status());
    await first;

    // Still in flight, so a third caller shares it rather than fetching again.
    const third = freshness.refresh(true);
    current.resolve(status());
    await Promise.all([second, third]);
    expect(fetchStatus).toHaveBeenCalledTimes(2);
  });
});

describe("IndexFreshness loaded", () => {
  it("is false until a fetch lands, and again after a clear", async () => {
    const { freshness } = harness();
    expect(freshness.getSnapshot().loaded).toBe(false);

    await freshness.refresh();
    expect(freshness.getSnapshot().loaded).toBe(true);

    freshness.clear();
    expect(freshness.getSnapshot().loaded).toBe(false);
  });

  it("announces a fetch that parsed to nothing, so the tab stops saying it is reading", async () => {
    const { freshness, fetchStatus, onChange } = harness();
    fetchStatus.mockResolvedValue("not json");

    await freshness.refresh();

    const snapshot = freshness.getSnapshot();
    expect(snapshot.status).toBeNull();
    expect(snapshot.error).toBeNull();
    expect(snapshot.loaded).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
