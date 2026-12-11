---
tags: [reference]
---

# Glossary

One-line definitions for the terms that turn up across these notes. Written for
someone new to the team who keeps hitting a word in a document and not wanting to
ask. Deliberately shallow — every entry here is explained properly somewhere
else, and the point of this note is to be a signpost rather than an answer.

**AQM** — active queue management; dropping or marking packets by how long they
have been queued rather than by how full the queue is.

**Alias** — a name that points at a search index, so the index can be swapped
without changing anything that reads from it.

**At-least-once** — delivery that may repeat a message; requires the consumer to
be idempotent.

**Backfill** — copying historical rows into a new store after dual write is on.

**BBR** — a congestion control algorithm that models bandwidth and round-trip
time instead of treating loss as the signal.

**BM25** — the ranking function behind keyword search; scores on term frequency
and inverse document frequency.

**BRIN** — a block-range index; tiny on disk, useful when the table is
physically ordered by the indexed column.

**Bufferbloat** — high latency caused by an oversized buffer in front of a
bottleneck link.

**Cardinality** — the number of distinct values a metric label can take; the
thing that determines your observability bill.

**CUBIC** — the default Linux congestion control algorithm; window growth
follows a cubic curve in time since the last loss.

**Cutover** — the moment traffic moves from the old system to the new one.

**Dead-letter queue** — where a message goes after exhausting its retries.

**Dual read** — serving from the old store while querying the new one in the
shadow and comparing results.

**Dual write** — writing to both the old and new stores during a migration.

**Idempotency key** — a client-generated identifier that lets a server recognise
a retry and return the original result.

**IDF** — inverse document frequency; how rare a term is across the corpus.

**Kahm yeast** — harmless surface film on a ferment, distinct from mould.

**pgbouncer** — a connection pooler that sits in front of Postgres.

**Rate limiting** — refusing requests above an agreed rate, per client.

**Reshard** — changing the number of shards, and redistributing data to match.

**RRF** — reciprocal rank fusion; merging two ranked lists by position rather
than by score.

**Shard** — one horizontal partition of a dataset, holding a subset of rows.

**Single-flight** — collapsing concurrent identical cache misses into one
recomputation.

**Stampede** — the load spike when a popular cache entry expires and every
request misses at once.

**Token bucket** — a rate limiter holding N tokens and refilling at R per
second, so burst and sustained rate are separate numbers.

**Visibility timeout** — how long a taken queue message stays invisible before
it reappears for another worker.

**Write-through** — updating the cache as part of the write that changes the
underlying data.
