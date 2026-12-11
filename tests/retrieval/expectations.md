# Test vault expectations

What the test vault is for and how to run it. **Rankings are not recorded here.**
They live in [`retrieval-report.md`](retrieval-report.md), which is generated
from [`retrieval-cases.yaml`](retrieval-cases.yaml) by
`tests/retrieval-report.test.ts` against a live server — this file used to list
five hand-pasted results, and hand-maintained expectations went stale the first
time the vault changed.

Kept in this repo rather than in the vault so it is not itself indexed and
cannot pollute results.

## The vault

[`tests/retrieval/test-vault`](test-vault) — 43 notes, all invented for this suite, and
versioned with the cases and reports, so a changed result always has a diff
behind it. Open it as a vault in Obsidian to try the plugin against it.

```
Home/          Bike-Maintenance, Boiler, Mortgage, Pickles
Journal/       2024-01-08, 2024-03-12, 2024-05-02, 2024-06-14,
               2024-08-19, 2024-09-30, 2024-11-05
People/        Dev-1-1s, Marta, Priya
Projects/      Atlas/{Atlas, Atlas-Migration-Log}
               Beacon/{Beacon, Beacon-Retro}
               Meridian/{Meridian, Meridian-Design, Meridian-Log}
Reading/       Deep-Work-Notes, Four-Thousand-Weeks, Thinking-In-Systems
Recipes/       Focaccia, Sourdough
Reference/     Glossary, Scratch
               Databases/{Postgres-Indexes, Sharding}
               Networking/{DNS-Notes, TCP-Congestion}
               Systems/{Cache-Invalidation, Caching, Idempotency,
                        Observability, Queues, Rate-Limiting}
Rest/          Sabbatical, Sabbatical-Debrief
Private-Journal/ Boundaries, Reflections, Reflections-Feb
```

Every note is deliberately adversarial in at least one way:

| Role | Note |
|---|---|
| Paraphrase target | `Journal/2024-03-12.md` — burnout without the words |
| Keyword decoy | `Recipes/Sourdough.md` — "burnout" is an oven fan motor |
| Entity confusion | `Projects/Meridian/*` — a second migration sharing Atlas's whole vocabulary |
| Near-duplicates | `Reference/Systems/{Caching, Cache-Invalidation}.md` |
| Homonyms | bike gear *indexing*, boiler *pressure*, pickle *starter* and *shards* |
| Keyword magnet | `Reference/Glossary.md` — every technical term once, answering none |
| Privacy, by folder | `Private-Journal/*` — excluded by `privacy.folders` |
| Privacy, by tag | `Home/Mortgage.md` — `tags: [private]`, **outside** `Private-Journal/` |
| Orphan | `Reference/Scratch.md` — no tags, no links |
| Em dash in title | `Atlas.md`, `TCP-Congestion.md` |

**Why `Home/Mortgage.md` exists.** The privacy config excludes the `Private-Journal`
folder *and* the `private` tag. A tagged note inside `Private-Journal/` proves nothing
about the tag rule, because the folder rule already excludes it. `Mortgage.md`
is tagged and outside that folder, so it is the only note whose absence under
`public` isolates the tag mechanism.

## Three things about the setup that are not obvious

**Wikilinks must be bare filenames.** obsearch's graph resolver
(`core/graph.py`) matches a wikilink target against a *filename stem* index but
compares it against the raw target string, so `[[Projects/Atlas/Atlas]]`
resolves to nothing and `[[Atlas]]` resolves. Every note here is uniquely named
and linked by bare name. Path-style links silently produce a graph with zero
edges — no error, no warning. **Every filename in the vault must be unique** for
the same reason.

**The vault has its own config — two of them.**
[`tests/retrieval/config/ollama/obsearch/config.toml`](config/ollama/obsearch/config.toml),
selected with `XDG_CONFIG_HOME`, so your own `~/.config/obsearch/config.toml` is
never touched. It carries no `[vault] path`; every command passes `--vault`. It differs in one substantive way:

```toml
ollama_num_ctx = 512
```

The default is 8192, which at 3 chars/token gives a ~24k-character chunk budget
— every note here would fit in one chunk, so each note would get a single
embedding covering ~1,200 words and the semantic signal would dilute to noise.
At 512 the vault chunks into 206 passages and ranking becomes meaningful. This
is also what gives jump-to-passage something to aim at.

The second config, [`tests/retrieval/config/fastembed/`](config/fastembed/obsearch/config.toml), is the same vault under
`backend = "fastembed"` — **the backend a fresh install actually runs**. Both
produce 206 chunks, so the two runs are comparable. See "Two backends" below
for why this exists.

**BM25 initialises lazily.** `index_status` on a freshly restarted server
reports `bm25_ready: false` until the first search, even though every subsequent
query is hybrid. The harness issues a warm-up search before reading the status,
so the report header does not claim the lexical stage was off while the tables
below it show `dense+bm25` hits.

## Commands

```bash
# from the repo root
export XDG_CONFIG_HOME=$PWD/tests/retrieval/config/ollama
V=$PWD/tests/retrieval/test-vault

uvx obsearch index --vault $V --profile full     # 43 files, 206 chunks
uvx obsearch index --vault $V --profile public   # 39 files, 195 chunks

# serve requires a token; the harness sends the same OBSEARCH_TOKEN
export OBSEARCH_TOKEN=$(openssl rand -hex 24)
uvx obsearch serve --transport http --profile full   --vault $V --port 9000
uvx obsearch serve --transport http --profile public --vault $V --port 9001

npm test                                  # offline parser suite
OBSEARCH_LIVE=1 npm run test:retrieval    # live run + regenerates the report
```

The default-backend run, into its own data directory so the qwen3 vectors
survive (the index dir is keyed by vault and profile, *not* by model — pointing
fastembed at the same one resets the store):

```bash
CFG=$PWD/tests/retrieval/config/fastembed
DATA=/tmp/fe-data

env XDG_CONFIG_HOME=$CFG XDG_DATA_HOME=$DATA obsearch index --vault $V --profile full
env XDG_CONFIG_HOME=$CFG XDG_DATA_HOME=$DATA obsearch index --vault $V --profile public
env XDG_CONFIG_HOME=$CFG XDG_DATA_HOME=$DATA obsearch serve \
    --transport http --profile full --vault $V --port 9002
env XDG_CONFIG_HOME=$CFG XDG_DATA_HOME=$DATA obsearch serve \
    --transport http --profile public --vault $V --port 9003

OBSEARCH_LIVE=1 \
OBSEARCH_ENDPOINT=http://127.0.0.1:9002/mcp \
OBSEARCH_ENDPOINT_PUBLIC=http://127.0.0.1:9003/mcp \
OBSEARCH_REPORT=$PWD/tests/retrieval/retrieval-report-fastembed.md \
OBSEARCH_RESULTS=$PWD/tests/retrieval/retrieval-results-fastembed.json \
OBSEARCH_RUN_LABEL='fastembed all-MiniLM-L6-v2 — the default backend' \
  npx vitest run tests/retrieval-report.test.ts
```

## Two backends

Every case ran on `backend = "ollama"` with `qwen3-embedding:4b` until
2026-09-10, while the shipped default is `backend = "fastembed"` with
`all-MiniLM-L6-v2` — so nothing in this suite had ever measured the
configuration a fresh install runs. That mattered because the relevance floor
(the thing that lets obsearch return *nothing* rather than a confident wrong
answer) is an absolute cosine, and two encoders put the same query/passage
pair at different cosines.

Measured on this vault, per query, best cosine:

| | qwen3-embedding:4b | all-MiniLM-L6-v2 |
|---|---|---|
| `nogood-passport` (unanswerable) | 0.30 | 0.23 |
| `nogood-kubernetes` (unanswerable) | 0.38 | **0.35** |
| weakest *answerable* query | 0.41 | **0.25** |

Under qwen3, 0.40 separates the two groups — barely: `homonym-pressure-work`
clears it by 0.008. Under MiniLM **no value separates them at all**, because an
unanswerable query outscores three answerable ones. Normalising by the corpus's
own similarity distribution (z-score, ratio-to-median) was measured and does not
help — the overlap is a property of the encoder.

So the floor is now a per-model input resolved by `resolve_dense_floor()` in
`retrieval/search.py`: 0.40 for qwen3-embedding, **none** for MiniLM and for any
model nobody has measured, overridable with `[retrieval] dense_relevance_floor`.
An uncalibrated model gets no floor rather than an inherited one, and says so in
the log at startup, because "never fires" and "fires on everything" are
indistinguishable from outside the process.

**What this means for the plugin:** the "returns nothing when unsure" behaviour
is a property of the qwen3 configuration, not of obsearch. On the zero-setup
default, obsearch always answers. `tests/retrieval/retrieval-report-fastembed.md` is that
measurement; `tests/retrieval/retrieval-report.md` remains the pass/fail gate.

**After an out-of-band `obsearch index` run, any running server must be
restarted** or it keeps serving the old index, and the harness will faithfully
report stale results as retrieval regressions. This applies to the CLI only: the
`reindex_vault` tool — what the plugin's **Reindex now** button calls — rebuilds
inside the running process, so a server that reindexes through it needs no
restart.

Ollama must be running with `qwen3-embedding:4b` pulled. The `public` profile
needs its own index; index data is per profile under
`~/.local/share/obsearch/test-vault-<hash-of-path>/<profile>/`.

## The harness

`tests/retrieval/retrieval-cases.yaml` is the source of truth: query, expected ranks,
graded relevance, the passage each hit should have carried, the decoys that must
lose, and *why each expectation exists*. The runner drives the plugin's own
`src/mcp-client.ts`, `src/parse.ts` and `src/open-note.ts` against the live
server, so excerpt checking exercises the real jump-to-passage path rather than
a reimplementation of it.

The report separates three things that are easy to conflate:

- **ranking failures** — grouped by hypothesised root cause, each naming the
  server constant to look at;
- **known failures** — flagged in the spec, so a new regression is visible
  against a noisy baseline, and an unexpected *pass* is also reported;
- **excerpt failures** — an excerpt that will not resolve is a formatting or
  parser bug, not a ranking one, and is never counted as a retrieval regression.

Negative controls (`lexical-decoy-must-win`) exist so that a change which fixes
the decoy cases by suppressing BM25 fails visibly instead of looking like
progress.

## What this suite still does not tell you

**Scale.** 43 notes. Real vaults run to thousands, and there is direct evidence
here that size is where this breaks: `person-marta-handover` passed on the
34-note vault and regressed at 43, because nine notes mentioning Marta in
passing pushed her own note off rank 1. A 27% corpus increase cost a rank-1
answer. Nothing in these 42 cases lets you extrapolate to a 2,000-note vault,
and `person-scoped` sits at P@1 0.00 today. Running this harness against a real
vault — not to score 35/42, but to find out *which* failure categories are
size-driven — is the open question, and it is the ship/no-ship one.

**The threshold is fitted, not held out.** 0.40 was chosen while looking at all
42 answers. It is a sanity check on this data, not an accuracy estimate. The one
genuinely out-of-sample check performed on it is cross-model: applying the same
reasoning to MiniLM, where it fails outright — which is why that model gets no
floor rather than a tuned one.

## Known caveat when switching profiles under a running Obsidian

The related pane caches `note_links` per path and only invalidates on
`vault.on("modify")`, so a note looked up under `full` keeps showing its private
neighbours until it is edited or the plugin is reloaded
(`obsidian plugin:reload id=simplifind`). Nothing private is fetched after the
switch — it is a stale local render, not a leak — but it will mislead anyone
checking the profile boundary by eye.
