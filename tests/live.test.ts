/**
 * End-to-end check of the transport against a real obsearch server.
 *
 * Skipped unless `OBSEARCH_LIVE=1`, because it needs a server running against
 * the test vault (see `tests/retrieval/expectations.md`) and each search costs an Ollama
 * embedding call. `npm test` stays fast and offline; this is the thing to run
 * when the parsers pass but Obsidian shows nothing.
 *
 *   OBSEARCH_LIVE=1 npm test
 *
 * Against a server started with `OBSEARCH_TOKEN`, export the same variable
 * here and the client sends it.
 */

import { describe, expect, it } from "vitest";

import { ObsearchClient } from "../src/mcp-client";
import { parseNoteLinks, parseSearchResults } from "../src/parse";

const ENDPOINT = process.env.OBSEARCH_ENDPOINT ?? "http://127.0.0.1:9000/mcp";

describe.skipIf(!process.env.OBSEARCH_LIVE)("live obsearch server", () => {
  const client = new ObsearchClient(ENDPOINT, process.env.OBSEARCH_TOKEN ?? null);

  it("handshakes, searches, and parses the reply", async () => {
    const hits = parseSearchResults(
      await client.searchVault("when I stopped working because I was worn out", 5),
    );

    expect(hits.length).toBeGreaterThan(0);
    // The paraphrase target: it contains none of the query's words.
    expect(hits[0].path).toBe("Journal/2024-03-12.md");
    expect(hits[0].excerpt).not.toBe("");
    expect(hits.every((h) => h.path.endsWith(".md"))).toBe(true);
  }, 120_000);

  it("reuses the cached session on a second call", async () => {
    const hits = parseSearchResults(await client.searchVault("how do we shard the database", 5));
    expect(hits.some((h) => h.path.startsWith("Projects/Atlas/"))).toBe(true);
  }, 120_000);

  it("reads a note's graph connections", async () => {
    const links = parseNoteLinks(await client.noteLinks("Journal/2024-03-12.md"));

    expect(links.path).toBe("Journal/2024-03-12.md");
    expect(links.backlinks).toContain("Rest/Sabbatical.md");
    expect(links.outlinks).toContain("Projects/Atlas/Atlas.md");
    expect(links.connected.length).toBeGreaterThan(0);
  }, 60_000);

  it("serves Private-Journal/ notes under --profile full", async () => {
    const links = parseNoteLinks(await client.noteLinks("Private-Journal/Reflections.md"));
    expect(links.path).toBe("Private-Journal/Reflections.md");
  }, 60_000);

  it("reports an unreachable server with an actionable message", async () => {
    const dead = new ObsearchClient("http://127.0.0.1:9099/mcp");
    await expect(dead.searchVault("anything", 3)).rejects.toThrow(
      /is 'obsearch serve --transport http' running\?/,
    );
  }, 30_000);
});
