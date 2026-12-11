---
tags: [project, meridian, search]
---

# Meridian — Overview

Meridian is the migration of product search off the single Elasticsearch 6
cluster and onto a sharded OpenSearch cluster with aliased indices. It has been
running for four months. Day-to-day is in [[Meridian-Log]]; the
retrieval design is in [[Meridian-Design]].

It is not [[Atlas]]. Atlas moves the billing store; Meridian moves
the search index. They share a vocabulary — dual write, backfill, cutover,
rollback, shards — because they are the same shape of problem, and the overlap
has already caused two standup misunderstandings, so the convention is that
"shard" unqualified means Atlas and search shards are always "search shards".

## Why we are doing this

Elasticsearch 6 went end of life in 2022 and we are three major versions behind
on a cluster that answers 400 queries per second at peak. The security argument
is the one that got it funded; the two that matter day to day are different.

First, relevance is stuck. The analyzer chain was configured in 2018 and cannot
be changed without a full reindex, and a full reindex on the current cluster
takes nineteen hours during which search is degraded. So nobody changes it, so
the ranking has not improved in six years while the catalogue tripled.

Second, one index serves every tenant, and a large tenant's bulk import makes
everyone else's queries slow. There is no isolation because there was no need for
isolation when there were forty tenants.

## Shape of the target

OpenSearch 2, six search shards, routed by tenant id, with every query going
through an alias rather than an index name. The alias is the whole point: a
reindex writes a new index, the alias flips atomically, and the old index stays
around for a week in case the new analyzer chain turns out to be worse.

Two replicas per search shard, one in each availability zone. Query traffic goes
to replicas, indexing goes to the primary, and the coordinating node is not also
a data node — the old cluster ran everything on three boxes and the memory
pressure from a heavy aggregation would slow indexing to a crawl.

## Migration mechanics

Dual write, then backfill, then dual read with comparison, then cut over per
tenant. Deliberately the same phase names as Atlas, because the team has run them
once and the second time is cheaper if it is the same dance.

1. **Dual write** — document updates go to both clusters. The new-cluster write
   is non-fatal and is fed from the [[Beacon]] event log rather than
   from the application, which means it survives a deploy that forgets it.
2. **Backfill** — tenant by tenant, largest last, throttled on indexing queue
   depth. Gate: document counts match per tenant and a sampled checksum of
   normalised fields agrees.
3. **Dual read** — the old cluster serves, the new one is queried in the shadow,
   and the two result lists are compared on rank-1 agreement and on
   set-overlap at 10. Gate: rank-1 agreement above 97% per tenant, with every
   disagreement class explained rather than merely rare.
4. **Cutover** — flip the alias per tenant, smallest first, with a rollback that
   is one alias write and takes about two seconds.

We are in the middle of phase three. Four tenants have been dual-read for three
weeks.

## What has gone wrong so far

The interesting failures have all been about text, not about throughput.

The old analyzer lowercases and strips accents; the new default does not strip
accents. Nobody noticed until a French tenant's rank-1 agreement came back at
61%. The fix is a custom normaliser, and the lesson is that "use the defaults" is
not a neutral choice when the old system's non-default was carrying meaning.

Stopword removal on short queries. A two-word query where one word is a stopword
becomes a one-word query and matches an order of magnitude more documents. The
old cluster had a hand-maintained stopword list with product terms removed from
it, and that file was not in version control anywhere. We reconstructed it from
the index mapping on the live cluster, which was luck.

Scoring drift from document frequency. Splitting one index into six search shards
changes the per-shard document frequencies that BM25 scores against, so the same
query against the same documents ranks differently depending on how the documents
are distributed. `dfs_query_then_fetch` fixes it and costs a round trip. We pay
the round trip.

## Open questions

- Whether tenant-per-shard routing survives the first tenant that outgrows a
  shard on its own, or whether we end up with a routing table like
  [[Atlas]] has.
- What we do about cross-tenant admin search, which currently fans out to all six
  search shards and is the slowest query we serve.
- Whether the week we keep the old index around is long enough. Nobody has needed
  it yet, which is not evidence.

## Related

- [[Meridian-Design]] — analyzers, aliases, and the ranking model
- [[Meridian-Log]]
- [[Beacon]] — feeds the dual write
- [[Rate-Limiting]] — bulk imports are what the per-tenant limits are for
