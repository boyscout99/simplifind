---
tags: [project, meridian, search, design]
---

# Meridian — Design

The parts of [[Meridian]] that are decisions rather than schedule.

## Aliases, never index names

Every read and every write names an alias. `products-read` points at exactly one
index; `products-write` may point at two during a reindex. Nothing in the
application ever learns an index name, which is what makes a reindex a
configuration change rather than a deploy.

The flip is a single atomic actions call that removes the old index from the
alias and adds the new one. It is the cheapest rollback path we have on any
system: two seconds, no data movement, and the old index is still there.

## The analyzer chain

Lowercase, ASCII-folding, a custom synonym filter, then a stemmer chosen per
tenant language. In that order, and the order matters — folding after stemming
gives different tokens for the same word depending on how it was accented, which
is exactly the bug that produced 61% agreement on the French tenant.

Synonyms are expanded at index time, not at query time. Query-time expansion is
more flexible and lets us change the synonym list without a reindex, and we chose
index time anyway because query-time expansion interacts badly with phrase
matching and because the reindex is now cheap. If reindexing ever stops being
cheap, this is the first decision to revisit.

The synonym file lives in the repo and is validated in CI: every line must be
parseable and no term may appear on both sides of two different rules, which is
how you get a synonym cycle that quietly matches the entire catalogue.

## Ranking

BM25 on the text fields, then a small set of multiplicative boosts:

- Exact match on the SKU field beats everything. It is the single most common
  query shape and getting it wrong is embarrassing in a way that a slightly
  mis-ordered result list is not.
- Title matches are worth roughly three times description matches. The number
  came from a week of click data, not from taste.
- In-stock items get a modest boost. Out-of-stock items are not filtered out,
  because "do you normally carry this" is a real question people ask search.
- Recency is deliberately absent. Products are not news.

We looked at learning-to-rank and decided the click volume per tenant is too thin
to train on for anything but the largest three, and a model that works for three
tenants and is guessing for the other two hundred is worse than a rule set
everyone can read.

## Field-level document frequency

Splitting into six search shards changed scoring, because BM25's inverse document
frequency is computed per shard by default and our documents are not uniformly
distributed across tenants. A term that is common in one tenant and rare overall
scores differently depending on which search shard it lands in.

`dfs_query_then_fetch` gathers global term statistics before scoring, at the cost
of one extra round trip per query. Measured at p99 it costs about 8ms on a 40ms
query. This is the same class of problem as the one described in
[[Sharding]] — a statistic that was global becomes per-shard when
you shard, and nothing warns you.

## Indexing path

Documents are built from [[Beacon]] events rather than read out of the
primary store. A product update emits one event; a small consumer projects it
into the search document shape and writes it to `products-write`.

Doing it this way means the search index cannot be more than a few seconds stale,
and it means a reindex is a replay of the event log rather than a scan of the
database. It also means search inherits Beacon's at-least-once delivery, so the
projection has to be idempotent on document id — see [[Idempotency]].

The one thing it costs us: search correctness now depends on Beacon retention. If
we ever need to rebuild an index older than thirty days we cannot replay, and we
fall back to a database scan that nobody has run in anger.

## Capacity

Six search shards was chosen so that the largest tenant fits comfortably in one
and the shard count divides evenly into the replica topology. It is not
future-proof. The reshard story is "reindex into a new index with a different
shard count and flip the alias", which is genuinely fine, and is the reason
nobody is anxious about the number the way they are about the three in
[[Atlas]].

## Related

- [[Meridian]]
- [[Meridian-Log]]
- [[Caching]] — the query-result cache in front of this
- [[Observability]] — what we measure on the query path
