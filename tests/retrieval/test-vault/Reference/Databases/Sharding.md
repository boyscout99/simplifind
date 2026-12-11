---
tags: [reference, databases]
---

# Sharding

Notes on why [[Atlas]] shards in the application rather
than using Citus or Vitess: both are excellent at the problem of *many* shards
changing *often*, and we have three shards that we hope never change. The cost of
either is an operational dependency in the write path that nobody here has run
before, and the benefit is elasticity we do not need yet.

Revisit if shard count goes above eight or if resharding stops being a
once-a-year event.

The general trap, which is not about databases: sharding turns global statistics
into per-shard statistics and nothing warns you. Uniqueness, counts, and anything
computed across the whole set now needs a decision. [[Meridian-Log]]
has the search version — BM25 scoring against per-shard document frequencies
after one index became six — and it cost a day to find because the analyzer and
the mapping were identical on both sides.

See also [[Postgres-Indexes]].
