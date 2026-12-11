/**
 * Parsers for obsearch's formatted tool output.
 *
 * obsearch renders `search_vault` and `note_links` as markdown sized for an
 * LLM's context window rather than as JSON, so the plugin reads that text back
 * into structures. These parsers are the plugin's contract with
 * `server/formatting.py`: if that file's output drifts, the fixture tests fail
 * here rather than the modal silently going empty.
 *
 * No Obsidian imports — this module is pure so it runs under vitest.
 */

export interface Hit {
  /** 1-based position in the ranked list, as obsearch numbered it. */
  rank: number;
  /** Vault-relative path, including the `.md` suffix. */
  path: string;
  /** Note title (first H1, or the filename stem). May contain em dashes. */
  title: string;
  score: number;
  /** Retrieval source: `dense`, `bm25`, `dense+bm25`, `graph`. Empty in compact output. */
  source: string;
  /** Set only on graph-expanded hits: the note that pulled this one in. */
  via?: string;
  /** Quoted passage, newlines preserved. Empty when the hit carried no excerpt. */
  excerpt: string;
}

export interface NoteLinks {
  path: string;
  tags: string[];
  backlinks: string[];
  outlinks: string[];
  connected: string[];
}

/** `1. ` — everything after the rank number is picked apart from both ends. */
const HIT_HEADER = /^(\d+)\.\s+(.*)$/;

/** Path is anchored on its `.md` suffix, never on the em dash: titles contain em dashes. */
const PATH_PREFIX = /^(.*?\.md)\s+—\s+(.*)$/;

/** Trailing ` (via Some/Note.md)` on graph-expanded hits. */
const VIA_SUFFIX = /^(.*)\s+\(via\s+(.+?)\)$/;

/** Verbose tail: ` (score 0.82, dense+bm25)`. */
const VERBOSE_TAIL = /^(.*)\s+\(score\s+(-?[\d.]+),\s*([^)]*)\)$/;

/** Compact tail: ` (0.82)`. */
const COMPACT_TAIL = /^(.*)\s+\((-?[\d.]+)\)$/;

/**
 * Parse `search_vault` output — compact or verbose — into ranked hits.
 *
 * Returns `[]` for obsearch's `No results found.` sentinel and for anything
 * else it cannot make sense of; a malformed line is skipped rather than
 * throwing, so one odd hit never costs the user the whole result list.
 */
export function parseSearchResults(text: string): Hit[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed === "No results found.") return [];

  const hits: Hit[] = [];
  let current: Hit | null = null;
  const excerptLines: string[] = [];

  const flush = () => {
    if (!current) return;
    // Drop blank quoted lines at either end; keep the ones in between, because
    // they are the note's own line structure and Slice 4 anchors on it.
    while (excerptLines.length && !excerptLines[0].trim()) excerptLines.shift();
    while (excerptLines.length && !excerptLines[excerptLines.length - 1].trim()) excerptLines.pop();
    current.excerpt = excerptLines.join("\n");
    hits.push(current);
    excerptLines.length = 0;
    current = null;
  };

  for (const line of trimmed.split("\n")) {
    if (line.startsWith(">")) {
      // `> ` on content lines, bare `>` on blank ones.
      excerptLines.push(line.slice(line.startsWith("> ") ? 2 : 1));
      continue;
    }
    const header = HIT_HEADER.exec(line);
    if (!header) continue; // blank separators and anything unexpected
    flush();
    const parsed = parseHitHeader(Number(header[1]), header[2]);
    if (parsed) current = parsed;
  }
  flush();
  return hits;
}

/**
 * Pick a hit header apart from both ends: path off the front (anchored on
 * `.md`), then `(via …)` and the score tail off the back. Whatever survives in
 * the middle is the title, em dashes and all.
 */
function parseHitHeader(rank: number, rest: string): Hit | null {
  const pathMatch = PATH_PREFIX.exec(rest);
  if (!pathMatch) return null;
  const path = pathMatch[1];
  let remainder = pathMatch[2];

  let via: string | undefined;
  const viaMatch = VIA_SUFFIX.exec(remainder);
  if (viaMatch) {
    remainder = viaMatch[1];
    via = viaMatch[2];
  }

  let score: number;
  let source = "";
  const verbose = VERBOSE_TAIL.exec(remainder);
  if (verbose) {
    remainder = verbose[1];
    score = Number(verbose[2]);
    source = verbose[3].trim();
  } else {
    const compact = COMPACT_TAIL.exec(remainder);
    if (!compact) return null;
    remainder = compact[1];
    score = Number(compact[2]);
  }

  const title = remainder.trim();
  if (!title) return null;
  return { rank, path, title, score, source, via, excerpt: "" };
}

const LINK_SECTIONS: ReadonlyArray<[keyof NoteLinks, string]> = [
  ["backlinks", "Backlinks"],
  ["outlinks", "Outgoing links"],
  ["connected", "Connected notes"],
];

/**
 * Parse `note_links` output into a note's graph connections.
 *
 * Section counts appear in the header lines but are ignored: the `- ` lines are
 * the truth, and the literal `- none` placeholder maps to an empty list.
 */
export function parseNoteLinks(text: string): NoteLinks {
  const links: NoteLinks = { path: "", tags: [], backlinks: [], outlinks: [], connected: [] };
  let section: "backlinks" | "outlinks" | "connected" | null = null;

  for (const line of text.split("\n")) {
    if (line.startsWith("# ")) {
      links.path = line.slice(2).trim();
      section = null;
      continue;
    }
    if (line.startsWith("Tags:")) {
      const raw = line.slice("Tags:".length).trim();
      links.tags =
        raw === "none"
          ? []
          : raw
              .split(",")
              .map((t) => t.trim().replace(/^#/, ""))
              .filter(Boolean);
      section = null;
      continue;
    }
    const heading = LINK_SECTIONS.find(([, label]) => line.startsWith(label) && line.endsWith("):"));
    if (heading) {
      section = heading[0] as "backlinks" | "outlinks" | "connected";
      continue;
    }
    if (section && line.startsWith("- ")) {
      const value = line.slice(2).trim();
      if (value && value !== "none") links[section].push(value);
    }
  }
  return links;
}
