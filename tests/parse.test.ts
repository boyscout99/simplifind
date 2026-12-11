/**
 * Fixtures under `tests/fixtures/` are captured verbatim from a live obsearch
 * server against the vault described in `tests/retrieval/expectations.md`. They are not
 * hand-written: their job is to fail this suite if `server/formatting.py`
 * changes shape, instead of the search modal quietly going empty in Obsidian.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { parseNoteLinks, parseSearchResults } from "../src/parse";

const fixture = (name: string) =>
  readFileSync(join(__dirname, "fixtures", name), "utf8");

describe("parseSearchResults", () => {
  it("parses verbose hits with score, source and multi-line excerpts", () => {
    const hits = parseSearchResults(fixture("search-verbose.txt"));

    expect(hits.length).toBeGreaterThan(1);
    expect(hits[0]).toMatchObject({
      rank: 1,
      path: "Recipes/Focaccia.md",
      title: "Focaccia",
      score: 1,
      source: "dense+bm25",
    });
    expect(hits[0].via).toBeUndefined();
    expect(hits[0].excerpt).toContain("500g flour");
    // Ranks are consecutive and every path keeps its .md suffix.
    expect(hits.map((h) => h.rank)).toEqual(hits.map((_, i) => i + 1));
    expect(hits.every((h) => h.path.endsWith(".md"))).toBe(true);
  });

  it("keeps em dashes inside a title instead of splitting the path on them", () => {
    const hits = parseSearchResults(fixture("search-verbose-graph.txt"));

    expect(hits[0]).toMatchObject({
      path: "Projects/Atlas/Atlas.md",
      title: "Atlas — Overview",
    });
    const tcp = parseSearchResults(fixture("search-verbose-via.txt")).find((h) =>
      h.path.endsWith("TCP-Congestion.md"),
    );
    expect(tcp?.title).toBe("TCP congestion control — a working model");
  });

  it("reads the (via …) suffix on graph-expanded hits", () => {
    const hits = parseSearchResults(fixture("search-verbose-via.txt"));
    const expanded = hits.filter((h) => h.via !== undefined);

    expect(expanded).toHaveLength(1);
    expect(expanded[0]).toMatchObject({
      path: "Reference/Databases/Sharding.md",
      title: "Sharding",
      source: "graph",
      via: "Projects/Atlas/Atlas.md",
    });
  });

  it("parses compact output, including hits that carry no excerpt", () => {
    const hits = parseSearchResults(fixture("search-compact.txt"));

    expect(hits).toHaveLength(5);
    expect(hits[0]).toMatchObject({
      rank: 1,
      path: "Journal/2024-03-12.md",
      title: "Tuesday, quiet",
      score: 1,
      source: "", // compact output states no retrieval source
    });
    expect(hits[0].excerpt).not.toBe("");
    // Compact mode excerpts only the top 3; the tail must still parse.
    expect(hits[3].excerpt).toBe("");
    expect(hits[4].path).toBe("Projects/Atlas/Atlas-Migration-Log.md");
  });

  it("returns [] for the no-results sentinel and for empty input", () => {
    expect(parseSearchResults(fixture("search-empty.txt"))).toEqual([]);
    expect(parseSearchResults("")).toEqual([]);
    expect(parseSearchResults("   \n  ")).toEqual([]);
  });

  it("skips a malformed line rather than losing the whole list", () => {
    const hits = parseSearchResults(
      [
        "1. Notes/Good.md — Good (score 0.90, dense)",
        "> kept",
        "",
        "2. this line has no path at all",
        "",
        "3. Notes/Also.md — Also (score 0.10, bm25)",
      ].join("\n"),
    );

    expect(hits.map((h) => h.path)).toEqual(["Notes/Good.md", "Notes/Also.md"]);
    expect(hits[0].excerpt).toBe("kept");
  });

  it("preserves blank lines inside an excerpt but trims them at the edges", () => {
    const [hit] = parseSearchResults(
      ["1. Notes/A.md — A (score 0.5, dense)", "> ## Heading", ">", "> body text", ">"].join("\n"),
    );

    expect(hit.excerpt).toBe("## Heading\n\nbody text");
  });
});

describe("parseNoteLinks", () => {
  it("parses a fully connected note", () => {
    const links = parseNoteLinks(fixture("note-links-connected.txt"));

    expect(links).toEqual({
      path: "Journal/2024-03-12.md",
      tags: ["health", "journal"],
      backlinks: [
        "Journal/2024-05-02.md",
        "Journal/2024-08-19.md",
        "Rest/Sabbatical.md",
        "Private-Journal/Reflections.md",
      ],
      outlinks: ["Journal/2024-05-02.md", "Projects/Atlas/Atlas.md", "Rest/Sabbatical.md"],
      connected: [
        "Journal/2024-05-02.md",
        "Journal/2024-08-19.md",
        "Rest/Sabbatical.md",
        "Private-Journal/Reflections.md",
        "Projects/Atlas/Atlas.md",
      ],
    });
  });

  it("maps the '- none' placeholder and 'Tags: none' to empty lists", () => {
    const links = parseNoteLinks(fixture("note-links-orphan.txt"));

    expect(links).toEqual({
      path: "Reference/Scratch.md",
      tags: [],
      backlinks: [],
      outlinks: [],
      connected: [],
    });
  });

  it("trusts the '- ' lines rather than the count in the section header", () => {
    const links = parseNoteLinks(
      [
        "# Notes/A.md",
        "Tags: #one",
        "Backlinks (99):",
        "- Notes/B.md",
        "Outgoing links (0):",
        "- none",
        "Connected notes (links or shared tags, strongest first) (1):",
        "- Notes/B.md",
      ].join("\n"),
    );

    expect(links.backlinks).toEqual(["Notes/B.md"]);
    expect(links.outlinks).toEqual([]);
    expect(links.connected).toEqual(["Notes/B.md"]);
    expect(links.tags).toEqual(["one"]);
  });

  it("parses a note with links but no shared-tag cluster", () => {
    const links = parseNoteLinks(fixture("note-links-sparse.txt"));

    expect(links.path).toBe("Reference/Networking/DNS-Notes.md");
    expect(links.tags).toEqual(["networking", "reference"]);
    expect(links.backlinks).toEqual(["Reference/Networking/TCP-Congestion.md"]);
    expect(links.outlinks).toEqual(["Reference/Networking/TCP-Congestion.md"]);
    expect(links.connected).toHaveLength(3);
  });
});
