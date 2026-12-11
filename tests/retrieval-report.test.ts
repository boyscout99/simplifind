/**
 * Retrieval-quality harness.
 *
 * Drives a live obsearch server through the plugin's own client, parser and
 * passage-locator — not a mock — over the validation set in
 * `tests/retrieval/retrieval-cases.yaml`, and writes `tests/retrieval/retrieval-report.md` and
 * `tests/retrieval/retrieval-results.json`.
 *
 * The report is the deliverable: it is what a later session reads to decide
 * what to change in the obsearch server. So it records *why* each expectation
 * exists and what the evidence for each failure was, and its header states
 * which retrieval stages actually ran — a report that does not say whether the
 * cross-encoder was active is not reproducible.
 *
 * Skipped unless `OBSEARCH_LIVE=1`, like `tests/live.test.ts`: every case costs
 * an Ollama embedding call and needs a server per profile.
 *
 *   OBSEARCH_LIVE=1 npm run test:retrieval
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";
import { beforeAll, describe, expect, it } from "vitest";

import { ObsearchClient } from "../src/mcp-client";
import { findPassageLine } from "../src/open-note";
import { parseSearchResults, type Hit } from "../src/parse";

// --- configuration ----------------------------------------------------------

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The made-up vault committed at `tests/retrieval/test-vault`; override to run against a copy. */
const VAULT =
  process.env.OBSEARCH_VAULT ?? join(REPO_ROOT, "tests/retrieval/test-vault");

const ENDPOINTS = {
  full: process.env.OBSEARCH_ENDPOINT ?? "http://127.0.0.1:9000/mcp",
  public: process.env.OBSEARCH_ENDPOINT_PUBLIC ?? "http://127.0.0.1:9001/mcp",
} as const;

/** FlashRank is a silent no-op when its model is not cached, so the report has to say. */
const FLASHRANK_MODEL_DIR =
  process.env.OBSEARCH_FLASHRANK_DIR ??
  join(homedir(), ".cache/obsearch/flashrank/ms-marco-TinyBERT-L-2-v2");

/**
 * Display only — never for filesystem access.
 *
 * The report and the results JSON are committed, so an absolute path in either
 * publishes whoever generated them. The constants above stay real because they
 * feed `readFileSync` and `existsSync`; only what gets written out is rewritten.
 */
function tilde(path: string): string {
  const inRepo = relative(REPO_ROOT, path);
  if (inRepo && !inRepo.startsWith("..")) return inRepo;
  const home = homedir();
  if (path !== home && !path.startsWith(`${home}/`)) return path;
  return `~${path.slice(home.length)}`;
}

const CASES_PATH = fileURLToPath(new URL("./retrieval/retrieval-cases.yaml", import.meta.url));

/**
 * Where the artifacts land. Overridable because the same 42 cases have to be
 * runnable against a second backend without overwriting the primary report —
 * an absolute relevance floor is model-specific, so "how does this behave on
 * the model a fresh install actually uses" is a separate measurement, not a
 * rerun of the same one.
 */
const REPORT_PATH =
  process.env.OBSEARCH_REPORT ??
  fileURLToPath(new URL("./retrieval/retrieval-report.md", import.meta.url));
const RESULTS_PATH =
  process.env.OBSEARCH_RESULTS ??
  fileURLToPath(new URL("./retrieval/retrieval-results.json", import.meta.url));

/** Free-text note for the report header, e.g. which backend this run used. */
const RUN_LABEL = process.env.OBSEARCH_RUN_LABEL ?? "";

/** Each query is an embedding call against a local model; be generous. */
const PER_CASE_TIMEOUT_MS = 120_000;

/**
 * How much of rank 1's score the runner-up must reach for a result list to
 * count as "uncertain" on a query the vault cannot answer. Below this, one
 * passage dominates and the pipeline is asserting an answer that does not exist.
 */
const NO_ANSWER_MIN_RUNNER_UP = 0.25;

// --- the validation set -----------------------------------------------------

type Profile = keyof typeof ENDPOINTS;
type AssertKind = "rank1" | "ordered" | "set" | "absent" | "no-confident-answer";

interface Expectation {
  path: string;
  /** Exact rank, or an inclusive `[lo, hi]` band for positions dense retrieval jitters over. */
  rank?: number | [number, number];
  gain?: number;
  anchor?: string;
}

interface Forbidden {
  path: string;
  reason: string;
  /**
   * Violated when the note appears at this rank or better. Defaults to 1: a
   * decoy sitting at rank 4 with a score of 0.04 is not a failure, and calling
   * it one would report a healthy tail as a bug.
   */
  max_rank?: number;
}

interface Case {
  id: string;
  query: string;
  category: string;
  top_k: number;
  profile: Profile;
  folder?: string | null;
  expected?: Expectation[];
  forbidden?: Forbidden[];
  assert: AssertKind;
  known_failure?: boolean;
  pair?: string;
  rationale?: string;
}

const CASES: Case[] = parseYaml(readFileSync(CASES_PATH, "utf8"));

// --- results ----------------------------------------------------------------

type Verdict = "pass" | "fail" | "known-fail" | "unexpected-pass" | "not-run";

/** Where the excerpt on the top hit landed. Three outcomes, kept apart on purpose. */
type ExcerptOutcome =
  | "anchor-match" // resolved to a line, and the passage carries the expected anchor
  | "wrong-passage" // resolved, but somewhere else in the note
  | "unresolved" // could not be located at all — a formatting/parser bug, not a ranking one
  | "no-anchor" // the case did not pin an anchor for this note
  | "n/a"; // no hits, or the top hit is not the expected note

interface CaseResult {
  case: Case;
  verdict: Verdict;
  reason: string;
  hits: Hit[];
  forbiddenHits: Array<{ path: string; rank: number; reason: string }>;
  excerpt: { outcome: ExcerptOutcome; line: number | null; detail: string };
  metrics: { p1: number; rr: number; ndcg5: number };
  error?: string;
}

interface StatusHeader {
  profile: Profile;
  endpoint: string;
  raw: string;
  reachable: boolean;
}

const results: CaseResult[] = [];
const statuses: StatusHeader[] = [];
const specErrors: string[] = [];

// --- helpers ----------------------------------------------------------------

/** Notes are hard-wrapped, so anchors are compared with runs of whitespace collapsed. */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function noteText(path: string): string {
  return readFileSync(join(VAULT, path), "utf8");
}

/**
 * Minimal stand-ins for the two Obsidian types `findPassageLine` touches, so
 * excerpt validation exercises the plugin's real jump-to-passage code rather
 * than a reimplementation of it.
 */
function passageLocator(path: string) {
  const file = { path } as never;
  const app = {
    vault: { cachedRead: async () => noteText(path) },
  } as never;
  return (excerpt: string) => findPassageLine(app, file, excerpt);
}

function rankMatches(rank: number, want: Expectation["rank"]): boolean {
  if (want === undefined) return true;
  if (typeof want === "number") return rank === want;
  return rank >= want[0] && rank <= want[1];
}

/** First 1-based rank at which `path` appears, or null. Notes may hit more than once. */
function firstRankOf(hits: Hit[], path: string): number | null {
  const index = hits.findIndex((h) => h.path === path);
  return index === -1 ? null : index + 1;
}

/** Paths any of which satisfy an `assert: rank1` case. */
function rank1Candidates(kase: Case): string[] {
  const expected = kase.expected ?? [];
  const pinned = expected.filter((e) => e.rank === 1);
  return (pinned.length ? pinned : expected.filter((e) => (e.gain ?? 0) >= 3)).map((e) => e.path);
}

/**
 * The line range a verbatim anchor occupies in its note, or null.
 *
 * Notes are hard-wrapped, so the anchor is located in a whitespace-collapsed
 * rendering of the note with a per-character map back to line numbers.
 */
function anchorLines(text: string, anchor: string): [number, number] | null {
  const lines = text.split("\n");
  let doc = "";
  const lineOf: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const collapsed = collapse(lines[i]);
    if (!collapsed) continue;
    if (doc) {
      doc += " ";
      lineOf.push(i);
    }
    doc += collapsed;
    for (let j = 0; j < collapsed.length; j++) lineOf.push(i);
  }
  const needle = collapse(anchor);
  const start = doc.indexOf(needle);
  if (start === -1) return null;
  return [lineOf[start], lineOf[Math.min(start + needle.length - 1, lineOf.length - 1)]];
}

/**
 * Verdict for a case, by its `assert` mode.
 *
 * Expectations outside the asserted criterion are deliberately not part of the
 * pass/fail decision — they carry `gain` for nDCG and `anchor` for the excerpt
 * check. Encoding the jittery tail as a requirement would report noise as a bug.
 */
function judge(kase: Case, hits: Hit[]): { ok: boolean; reason: string } {
  const expected = kase.expected ?? [];

  switch (kase.assert) {
    case "rank1": {
      // More than one `rank: 1` entry means "any of these"; several cases care
      // which *note cluster* wins rather than which note inside it.
      const wanted = rank1Candidates(kase);
      if (!wanted.length) return { ok: false, reason: "spec has no rank-1 expectation" };
      if (hits.length === 0) return { ok: false, reason: "no results" };
      return wanted.includes(hits[0].path)
        ? { ok: true, reason: `rank 1 is ${hits[0].path}` }
        : { ok: false, reason: `rank 1 is ${hits[0].path}, wanted ${wanted.join(" or ")}` };
    }
    case "ordered": {
      const ranks = expected.map((e) => ({ path: e.path, rank: firstRankOf(hits, e.path) }));
      const missing = ranks.filter((r) => r.rank === null).map((r) => r.path);
      if (missing.length) return { ok: false, reason: `absent: ${missing.join(", ")}` };
      const seq = ranks.map((r) => r.rank as number);
      const ordered = seq.every((r, i) => i === 0 || seq[i - 1] < r);
      return ordered
        ? { ok: true, reason: `order held: ${seq.join(" < ")}` }
        : { ok: false, reason: `order broken: ${seq.join(", ")}` };
    }
    case "set": {
      const missing = expected.filter((e) => firstRankOf(hits, e.path) === null);
      return missing.length
        ? { ok: false, reason: `absent: ${missing.map((e) => e.path).join(", ")}` }
        : { ok: true, reason: "all expected notes present" };
    }
    case "absent": {
      const present = expected.filter((e) => firstRankOf(hits, e.path) !== null);
      return present.length
        ? { ok: false, reason: `present but must not be: ${present.map((e) => e.path).join(", ")}` }
        : { ok: true, reason: "none of the listed notes appear" };
    }
    case "no-confident-answer": {
      // The vault cannot answer these. Returning something is fine — returning
      // something *confidently* is the failure. Scores are normalised so rank 1
      // is always 1.00, which makes the gap to rank 2 the only usable signal.
      if (hits.length === 0) return { ok: true, reason: "no results at all" };
      const second = hits[1]?.score ?? 0;
      return second >= NO_ANSWER_MIN_RUNNER_UP
        ? { ok: true, reason: `no dominant hit — rank 2 scores ${fmt(second)}` }
        : {
            ok: false,
            reason:
              `confidently wrong: ${hits[0].path} at 1.00 with rank 2 down at ` +
              `${fmt(second)}, so the pipeline is certain about an answer the vault does not hold`,
          };
    }
  }
}

/**
 * Graded metrics for one case.
 *
 * Hits are deduplicated by path first, keeping the best rank: obsearch returns
 * several passages of the same note as separate hits, and counting one note
 * three times would inflate nDCG for a result list that answered once.
 */
function score(kase: Case, hits: Hit[]): CaseResult["metrics"] {
  const gains = new Map((kase.expected ?? []).map((e) => [e.path, e.gain ?? 0]));
  const seen = new Set<string>();
  const ranked = hits.filter((h) => !seen.has(h.path) && seen.add(h.path));

  const p1 = ranked.length > 0 && (gains.get(ranked[0].path) ?? 0) >= 2 ? 1 : 0;
  const firstRelevant = ranked.findIndex((h) => (gains.get(h.path) ?? 0) >= 2);
  const rr = firstRelevant === -1 ? 0 : 1 / (firstRelevant + 1);

  const dcg = ranked
    .slice(0, 5)
    .reduce((sum, h, i) => sum + (gains.get(h.path) ?? 0) / Math.log2(i + 2), 0);
  const ideal = [...gains.values()]
    .sort((a, b) => b - a)
    .slice(0, 5)
    .reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0);

  return { p1, rr, ndcg5: ideal === 0 ? 0 : dcg / ideal };
}

/**
 * Where the top hit's excerpt landed, when the top hit is the note the case
 * expected. Kept separate from the ranking verdict: "right note, wrong passage"
 * and "excerpt does not resolve at all" are different bugs in different files.
 */
async function checkExcerpt(kase: Case, hits: Hit[]): Promise<CaseResult["excerpt"]> {
  if (hits.length === 0) return { outcome: "n/a", line: null, detail: "no results" };
  const top = hits[0];
  const expectation = (kase.expected ?? []).find((e) => e.path === top.path);
  if (!expectation) {
    return { outcome: "n/a", line: null, detail: `top hit ${top.path} is not an expected note` };
  }
  const line = await passageLocator(top.path)(top.excerpt);
  if (line === null) {
    return {
      outcome: "unresolved",
      line: null,
      detail: "findPassageLine could not locate the excerpt in the note",
    };
  }
  if (!expectation.anchor) {
    return { outcome: "no-anchor", line, detail: `resolved to line ${line}; case pins no anchor` };
  }

  // The excerpt is compared by the lines it covers, not by string containment:
  // obsearch truncates excerpts with a leading `…` that eats the first word, so
  // the passage can be exactly right and still not contain the anchor verbatim.
  const anchor = anchorLines(noteText(top.path), expectation.anchor);
  if (!anchor) {
    return { outcome: "wrong-passage", line, detail: `line ${line}; anchor not found in the note` };
  }
  const span: [number, number] = [line - 1, line + top.excerpt.split("\n").length];
  const covers = anchor[0] <= span[1] && anchor[1] >= span[0];
  return covers
    ? { outcome: "anchor-match", line, detail: `lines ${span[0]}–${span[1]} cover the anchor` }
    : {
        outcome: "wrong-passage",
        line,
        detail:
          `excerpt covers lines ${span[0]}–${span[1]}, anchor is at ` +
          `${anchor[0]}${anchor[1] === anchor[0] ? "" : `–${anchor[1]}`}`,
      };
}

// --- report -----------------------------------------------------------------

function fmt(n: number): string {
  return n.toFixed(2);
}

function excerptFirstLine(hit: Hit): string {
  const line = hit.excerpt.split("\n").find((l) => l.trim().length > 0) ?? "";
  const trimmed = line.trim();
  return trimmed.length > 90 ? `${trimmed.slice(0, 89)}…` : trimmed || "*(empty)*";
}

function md(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function header(): string {
  const flashrank = existsSync(FLASHRANK_MODEL_DIR);
  const lines = [
    "# obsearch retrieval report",
    "",
    "Generated by `tests/retrieval-report.test.ts` from `tests/retrieval/retrieval-cases.yaml`.",
    "Do not edit by hand — rerun `OBSEARCH_LIVE=1 npm run test:retrieval`.",
    "",
    "## Run",
    "",
    `- Run at: ${new Date().toISOString()}`,
    ...(RUN_LABEL ? [`- Run: ${RUN_LABEL}`] : []),
    `- Vault: \`${tilde(VAULT)}\``,
    `- Cases: ${CASES.length}`,
    `- FlashRank cross-encoder: ${
      flashrank
        ? "**active** — `ms-marco-TinyBERT-L-2-v2` is cached, so `serve` loads it"
        : "**NOT ACTIVE** — model missing from cache; it is a silent no-op, so every " +
          "ranking below is pre-cross-encoder and not comparable to a normal run"
    } (\`${tilde(FLASHRANK_MODEL_DIR)}\`)`,
    "",
    "### Index status",
    "",
    "| Profile | Endpoint | Status |",
    "|---|---|---|",
  ];
  for (const s of statuses) {
    lines.push(
      `| \`${s.profile}\` | \`${s.endpoint}\` | ${
        s.reachable ? md(s.raw.replace(/\s+/g, " ").trim()) : `**unreachable** — ${md(s.raw)}`
      } |`,
    );
  }
  return lines.join("\n");
}

function summary(): string {
  const ran = results.filter((r) => r.verdict !== "not-run");
  const agg = (rows: CaseResult[]) => {
    // Anchor accuracy is only defined over cases whose top hit was the expected
    // note *and* which pinned an anchor; elsewhere it is `—`, not zero.
    const anchorEligible = rows.filter((r) =>
      ["anchor-match", "wrong-passage", "unresolved"].includes(r.excerpt.outcome),
    );
    // `absent` and `no-confident-answer` cases assert that something is *not*
    // there. They have no graded relevance to measure, so averaging their
    // unavoidable zeroes into P@1 would report correct behaviour as poor quality.
    const ranked = rows.filter(
      (r) => r.case.assert !== "absent" && r.case.assert !== "no-confident-answer",
    );
    const mean = (pick: (r: CaseResult) => number) =>
      ranked.length === 0 ? "—" : fmt(ranked.reduce((s, r) => s + pick(r), 0) / ranked.length);
    return {
      p1: mean((r) => r.metrics.p1),
      mrr: mean((r) => r.metrics.rr),
      ndcg: mean((r) => r.metrics.ndcg5),
      forbidden: fmt(rows.filter((r) => r.forbiddenHits.length > 0).length / rows.length),
      anchor:
        anchorEligible.length === 0
          ? "—"
          : fmt(
              anchorEligible.filter((r) => r.excerpt.outcome === "anchor-match").length /
                anchorEligible.length,
            ),
    };
  };

  const lines = [
    "",
    "## Summary",
    "",
    `Passed ${results.filter((r) => r.verdict === "pass").length} · ` +
      `known failures ${results.filter((r) => r.verdict === "known-fail").length} · ` +
      `**new failures ${results.filter((r) => r.verdict === "fail").length}** · ` +
      `unexpected passes ${results.filter((r) => r.verdict === "unexpected-pass").length} · ` +
      `not run ${results.filter((r) => r.verdict === "not-run").length}`,
    "",
    "| Scope | Cases | P@1 | MRR | nDCG@5 | Forbidden-hit rate | Anchor accuracy |",
    "|---|---|---|---|---|---|---|",
  ];
  const row = (label: string, rows: CaseResult[]) => {
    const a = agg(rows);
    return `| ${label} | ${rows.length} | ${a.p1} | ${a.mrr} | ${a.ndcg} | ${a.forbidden} | ${a.anchor} |`;
  };
  if (ran.length) lines.push(row("**overall**", ran));
  for (const category of [...new Set(ran.map((r) => r.case.category))].sort()) {
    lines.push(row(category, ran.filter((r) => r.case.category === category)));
  }

  const pairs = [...new Set(results.filter((r) => r.case.pair).map((r) => r.case.pair as string))];
  if (pairs.length) {
    lines.push("", "### Paired cases", "", "| Pair | Cases | Rank 1 |", "|---|---|---|");
    for (const pair of pairs) {
      const rows = results.filter((r) => r.case.pair === pair);
      const tops = rows.map((r) => r.hits[0]?.path ?? "—");
      const stable = new Set(tops).size === 1;
      lines.push(
        `| \`${pair}\` | ${rows.map((r) => `\`${r.case.id}\``).join(", ")} | ` +
          `${stable ? "stable" : "**moves**"}: ${tops.map((t) => `\`${t}\``).join(" vs ")} |`,
      );
    }
  }
  return lines.join("\n");
}

const VERDICT_LABEL: Record<Verdict, string> = {
  pass: "✅ pass",
  fail: "❌ **fail**",
  "known-fail": "⚠️ known failure",
  "unexpected-pass": "🎉 unexpected pass (was a known failure)",
  "not-run": "⏭️ not run",
};

function perCase(): string {
  const lines = ["", "## Cases", ""];
  for (const r of results) {
    const k = r.case;
    lines.push(`### \`${k.id}\` — ${VERDICT_LABEL[r.verdict]}`, "");
    lines.push(
      `**Query:** \`${md(k.query)}\`  `,
      `**Category:** ${k.category} · **top_k:** ${k.top_k} · **profile:** \`${k.profile}\`` +
        `${k.folder ? ` · **folder:** \`${k.folder}\`` : ""} · **assert:** \`${k.assert}\`  `,
      `**Verdict:** ${r.reason}`,
      "",
    );
    if (r.error) {
      lines.push(`> Error: ${md(r.error)}`, "");
      continue;
    }

    lines.push("| # | Path | Score | Source | via | Excerpt |", "|---|---|---|---|---|---|");
    if (r.hits.length === 0) lines.push("| — | *no results* | | | | |");
    for (const hit of r.hits.slice(0, 5)) {
      lines.push(
        `| ${hit.rank} | \`${hit.path}\` | ${fmt(hit.score)} | ${hit.source} | ` +
          `${hit.via ? `\`${hit.via}\`` : "—"} | ${md(excerptFirstLine(hit))} |`,
      );
    }
    lines.push("", "**Expected** | Rank | Gain | Observed rank", "|---|---|---|---|");
    for (const e of k.expected ?? []) {
      const want = e.rank === undefined ? "any" : Array.isArray(e.rank) ? `${e.rank[0]}–${e.rank[1]}` : `${e.rank}`;
      const got = firstRankOf(r.hits, e.path);
      const ok = got !== null && rankMatches(got, e.rank);
      lines.push(
        `\`${e.path}\` | ${want} | ${e.gain ?? 0} | ${got === null ? "absent" : got}${ok ? " ✅" : " ❌"}`,
      );
    }
    if (k.forbidden?.length) {
      lines.push("", "**Forbidden**", "");
      for (const f of k.forbidden) {
        const limit = f.max_rank ?? 1;
        const rank = firstRankOf(r.hits, f.path);
        const status =
          rank === null
            ? "absent ✅"
            : rank <= limit
              ? `**at rank ${rank}, must be worse than ${limit}** ❌`
              : `at rank ${rank}, below the rank-${limit} bar ✅`;
        lines.push(`- \`${f.path}\` — ${status} — ${md(f.reason)}`);
      }
    }
    lines.push(
      "",
      `**Excerpt on top hit:** \`${r.excerpt.outcome}\` — ${md(r.excerpt.detail)}`,
      "",
      `**Metrics:** P@1 ${r.metrics.p1} · RR ${fmt(r.metrics.rr)} · nDCG@5 ${fmt(r.metrics.ndcg5)}`,
      "",
    );
    if (k.rationale) lines.push(`**Why this case exists.** ${k.rationale.trim()}`, "");
  }
  return lines.join("\n");
}

/**
 * Group failures by hypothesised root cause, naming the server code to look at.
 *
 * The classification is mechanical — it reads the evidence this run produced
 * (which retriever sourced the winning hit, whether the wanted note was ranked
 * low or absent entirely) — so that the follow-up session starts from a shortlist
 * rather than from the raw tables.
 */
function failureAnalysis(): string {
  const failures = results.filter((r) => r.verdict === "fail" || r.verdict === "known-fail");
  const groups = new Map<string, { where: string; notes: string[] }>();
  const add = (cause: string, where: string, note: string) => {
    if (!groups.has(cause)) groups.set(cause, { where, notes: [] });
    (groups.get(cause) as { notes: string[] }).notes.push(note);
  };

  for (const r of failures) {
    const k = r.case;
    const top = r.hits[0];
    // For diagnosis, the best-placed acceptable rank-1 note is the one to reason
    // about: it is the one the ranking came closest to getting right.
    const candidates = rank1Candidates(k)
      .map((path) => ({ path, rank: firstRankOf(r.hits, path) }))
      .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
    const wanted = candidates[0]?.path;
    const wantedRank = candidates[0]?.rank ?? null;

    if (k.pair) {
      const others = results.filter((o) => o.case.pair === k.pair && o.case.id !== k.id);
      const moved = others.some((o) => o.hits[0]?.path !== top?.path);
      if (moved) {
        add(
          "Pool-size sensitivity",
          "`retrieval/search.py` — `_OVERSAMPLE_FACTOR = 5` and the `max(top_k * 5, 25)` floor. " +
            "Both rerankers score relative to the candidate pool, so growing `top_k` feeds them " +
            "a different pool and moves rank 1. Top-1 should not depend on how many results the " +
            "caller asked for.",
          `\`${k.id}\` — rank 1 is \`${top?.path ?? "—"}\` at top_k=${k.top_k}, ` +
            `\`${others[0].hits[0]?.path ?? "—"}\` at top_k=${others[0].case.top_k}.`,
        );
        continue;
      }
    }

    // A lexical-only winner sitting above a note the dense side found is the
    // same defect as a named decoy taking rank 1, whether or not the case
    // happened to enumerate that particular note as forbidden.
    const lexicalWinner =
      top?.source === "bm25" && wantedRank !== null && wantedRank > 1;

    if (r.forbiddenHits.some((f) => f.rank === 1) || lexicalWinner) {
      const f = r.forbiddenHits.find((x) => x.rank === 1) ?? {
        path: top?.path ?? "—",
        reason: `matched on lexical residue only (source \`${top?.source}\`)`,
      };
      add(
        "RRF rank-1 lexical dominance",
        "`retrieval/search.py` — `_rrf` and `_RRF_K = 60`. `_rrf(rank) = 1 / (60 + rank + 1)` " +
          "consumes rank and discards score, so BM25's top hit contributes the same fusion weight " +
          "whether it matched a rare term decisively or merely outscored everything else on " +
          "leftover common words. BM25 never abstains, and fusion cannot tell a confident list " +
          "from a meaningless one. The other half is `index/embeddings.py`: obsearch calls " +
          "`qwen3-embedding` without the query-instruction prefix the model is trained to expect, " +
          "which keeps the dense side too weakly separated to win the tie.",
        `\`${k.id}\` — \`${f.path}\` took rank 1 (source \`${top?.source}\`); ${f.reason.trim()}. ` +
          `Wanted \`${wanted}\`${wantedRank === null ? " (absent)" : ` at rank ${wantedRank}`}.`,
      );
      continue;
    }

    if (wanted && wantedRank === null) {
      add(
        "Recall — the right note never entered the pool",
        "Not an ordering problem: the wanted note is absent from the results entirely. Look at " +
          "the candidate pool (`_OVERSAMPLE_FACTOR` in `retrieval/search.py`), at " +
          "`_BM25_STOP_WORDS` stripping the query down to nothing useful before BM25 sees it, " +
          "and at dense quality in `index/embeddings.py`.",
        `\`${k.id}\` — \`${wanted}\` absent from top ${k.top_k}; rank 1 was ` +
          `\`${top?.path ?? "—"}\` (source \`${top?.source ?? "—"}\`).`,
      );
      continue;
    }

    if (wanted && wantedRank !== null && wantedRank > 1) {
      add(
        "Ordering, not recall",
        "The right note was retrieved but outranked. Suspects in order: `FlashRankReranker` " +
          "(`ms-marco-TinyBERT-L-2-v2` is the smallest model flashrank ships and is the final " +
          "arbiter, so it can overrule a correct graph ordering — a larger flashrank model is " +
          "the cheapest experiment), then " +
          "`GraphReranker` weights (0.50 semantic / 0.20 title / 0.15 graph / 0.10 backlink / " +
          "0.05 recency), then `_GRAPH_EXPANSION_FACTOR = 0.6`.",
        `\`${k.id}\` — \`${wanted}\` at rank ${wantedRank} behind \`${top?.path}\` ` +
          `(scores ${fmt(top?.score ?? 0)} vs ${fmt(r.hits[wantedRank - 1]?.score ?? 0)}, ` +
          `sources \`${top?.source}\` vs \`${r.hits[wantedRank - 1]?.source}\`).`,
      );
      continue;
    }

    if (k.assert === "no-confident-answer") {
      add(
        "Confident answer to a question the vault cannot answer",
        "There is no relevance floor anywhere in the pipeline. Final scores are normalised as " +
          "`score / top_score` in `retrieval/search.py`, so rank 1 reads 1.00 whether it is a " +
          "genuine answer or the least bad of a bad pool — the number describes position, not " +
          "confidence, and nothing downstream can tell the difference. An absolute minimum score, " +
          "measured before normalisation, is what would let obsearch return nothing. Worth " +
          "checking whether the winning list had any dense support at all: a pool sourced " +
          "entirely from `bm25` is a strong signal that no note is actually relevant.",
        `\`${k.id}\` — ${r.reason}. Sources across the top five: ` +
          `${r.hits.slice(0, 5).map((h) => `\`${h.source}\``).join(", ") || "none"}.`,
      );
      continue;
    }

    add(
      "Unclassified",
      "The evidence does not fit any of the shapes above — read the case table.",
      `\`${k.id}\` — ${r.reason}.`,
    );
  }

  const unresolved = results.filter((r) => r.excerpt.outcome === "unresolved");
  if (unresolved.length) {
    add(
      "Excerpt would not resolve — not a ranking bug",
      "The excerpt could not be located in the note it came from. That is a formatting or parser " +
        "problem (`server/formatting.py` versus `src/parse.ts` / `src/open-note.ts`), it breaks " +
        "jump-to-passage rather than ranking, and it must not be counted as a retrieval regression.",
      unresolved.map((r) => `\`${r.case.id}\` (\`${r.hits[0]?.path}\`)`).join(", "),
    );
  }

  const lines = ["", "## Failure analysis", ""];
  if (groups.size === 0) {
    lines.push("No failures in this run.");
    return lines.join("\n");
  }
  for (const [cause, { where, notes }] of groups) {
    lines.push(`### ${cause}`, "", where, "");
    for (const n of notes) lines.push(`- ${n}`);
    lines.push("");
  }
  return lines.join("\n");
}

function notARegression(): string {
  const lines = ["", "## Not a regression", ""];
  const known = results.filter((r) => r.case.known_failure);
  const controls = results.filter((r) => r.case.category === "lexical-decoy-must-win");
  if (known.length === 0 && controls.length === 0) {
    lines.push("Nothing in this run is expected to fail by design.");
    return lines.join("\n");
  }
  if (known.length) {
    lines.push("Cases flagged `known_failure` in the spec — failing here is the status quo, and a",
      "sudden pass is itself worth reading:", "");
    for (const r of known) {
      lines.push(`- \`${r.case.id}\` — ${VERDICT_LABEL[r.verdict]}: ${r.reason}`);
    }
    lines.push("");
  }
  if (controls.length) {
    lines.push(
      "Negative controls — the query really is lexical, so the keyword note **should** win.",
      "If these start failing alongside a fix to the decoy cases, the fix over-corrected.",
      "",
    );
    for (const r of controls) {
      lines.push(`- \`${r.case.id}\` — ${VERDICT_LABEL[r.verdict]}: ${r.reason}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// --- the run ----------------------------------------------------------------

describe.skipIf(!process.env.OBSEARCH_LIVE)("retrieval validation set", () => {
  beforeAll(async () => {
    // 1. Validate the spec against disk before spending a single embedding call.
    //    A typo'd path would otherwise score as a silent miss and poison the report.
    const ids = new Set<string>();
    for (const k of CASES) {
      if (ids.has(k.id)) specErrors.push(`duplicate case id: ${k.id}`);
      ids.add(k.id);
      if (!(k.profile in ENDPOINTS)) specErrors.push(`${k.id}: unknown profile ${k.profile}`);
      for (const e of [...(k.expected ?? []), ...(k.forbidden ?? [])]) {
        if (!existsSync(join(VAULT, e.path))) {
          specErrors.push(`${k.id}: no such note in the vault: ${e.path}`);
          continue;
        }
        const anchor = (e as Expectation).anchor;
        if (anchor && !collapse(noteText(e.path)).includes(collapse(anchor))) {
          specErrors.push(`${k.id}: anchor is not a substring of ${e.path}: ${anchor}`);
        }
      }
    }
    if (specErrors.length) throw new Error(`invalid spec:\n  ${specErrors.join("\n  ")}`);

    // 2. Header material: a stale index or a silently disabled cross-encoder must
    //    never be mistakable for a retrieval regression.
    const clients = {} as Record<Profile, ObsearchClient>;
    const reachable = {} as Record<Profile, boolean>;
    for (const profile of [...new Set(CASES.map((k) => k.profile))]) {
      const endpoint = ENDPOINTS[profile];
      clients[profile] = new ObsearchClient(endpoint, process.env.OBSEARCH_TOKEN ?? null);
      try {
        // Warm up before reading the status. obsearch builds the BM25 index
        // lazily on the first search, so a status read against a freshly
        // restarted server reports `bm25_ready: false` even though every
        // subsequent query is hybrid. Capturing that would put a header on the
        // report claiming the lexical stage was off while the tables below it
        // show `dense+bm25` hits.
        await clients[profile].searchVault("warm up the lazily built bm25 index", 1);
        const raw = await clients[profile].indexStatus();
        statuses.push({ profile, endpoint, raw, reachable: true });
        reachable[profile] = true;
      } catch (error) {
        statuses.push({ profile, endpoint, raw: String(error), reachable: false });
        reachable[profile] = false;
      }
    }

    // 3. Run every case. Sequential: the server embeds one query at a time anyway.
    for (const kase of CASES) {
      if (!reachable[kase.profile]) {
        results.push({
          case: kase,
          verdict: "not-run",
          reason: `\`${kase.profile}\` server unreachable at ${ENDPOINTS[kase.profile]}`,
          hits: [],
          forbiddenHits: [],
          excerpt: { outcome: "n/a", line: null, detail: "not run" },
          metrics: { p1: 0, rr: 0, ndcg5: 0 },
        });
        continue;
      }
      try {
        const text = await clients[kase.profile].searchVault(
          kase.query,
          kase.top_k,
          kase.folder ?? undefined,
        );
        const hits = parseSearchResults(text);
        const { ok, reason } = judge(kase, hits);
        results.push({
          case: kase,
          verdict: ok
            ? kase.known_failure
              ? "unexpected-pass"
              : "pass"
            : kase.known_failure
              ? "known-fail"
              : "fail",
          reason,
          hits,
          forbiddenHits: (kase.forbidden ?? [])
            .map((f) => ({ ...f, rank: firstRankOf(hits, f.path) }))
            .filter(
              (f): f is Forbidden & { rank: number } =>
                f.rank !== null && f.rank <= (f.max_rank ?? 1),
            ),
          excerpt: await checkExcerpt(kase, hits),
          metrics: score(kase, hits),
        });
      } catch (error) {
        results.push({
          case: kase,
          verdict: "fail",
          reason: "the search call itself failed",
          hits: [],
          forbiddenHits: [],
          excerpt: { outcome: "n/a", line: null, detail: "search failed" },
          metrics: { p1: 0, rr: 0, ndcg5: 0 },
          error: String(error),
        });
      }
    }

    // 4. Write the artifacts *before* asserting, so one marginal case turning the
    //    run red never suppresses the deliverable.
    writeFileSync(
      RESULTS_PATH,
      `${JSON.stringify(
        { generatedAt: new Date().toISOString(), vault: tilde(VAULT), statuses, results },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      REPORT_PATH,
      `${[header(), summary(), perCase(), failureAnalysis(), notARegression()].join("\n")}\n`,
    );
  }, PER_CASE_TIMEOUT_MS * (CASES.length + 2));

  it("ran every case against a reachable server", () => {
    const notRun = results.filter((r) => r.verdict === "not-run");
    expect(notRun.map((r) => `${r.case.id}: ${r.reason}`)).toEqual([]);
  });

  it.each(CASES.map((k) => [k.id, k] as const))(
    "%s",
    (id) => {
      const result = results.find((r) => r.case.id === id) as CaseResult;
      // `known-fail` is the documented status quo and `unexpected-pass` is good
      // news; only a case that fails without being flagged turns the run red.
      expect(
        { id, verdict: result.verdict, reason: result.reason, error: result.error },
        `see tests/retrieval/retrieval-report.md#${id}`,
      ).toMatchObject({ verdict: expect.not.stringMatching(/^fail$/) });
    },
  );
});
