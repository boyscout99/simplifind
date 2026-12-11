---
tags: [project, meridian, search, log]
---

# Meridian — Log

Reverse-chronological. Context in [[Meridian]], decisions in
[[Meridian-Design]].

## 2024-08-02 — dual read on for tenant four

Rank-1 agreement 98.6% on the first day, which is the best any tenant has started
at. The difference is that this is the first tenant onboarded after the
normaliser fix, so its documents were never indexed with the broken accent
handling.

Set-overlap at 10 is 94%, and the disagreements are all ordering below rank 5,
where nobody looks and nobody complains.

## 2024-07-18 — the stopword file

Discovered the old cluster is running a stopword list that does not exist in any
repository. It was uploaded through the API in 2019 and has been living in
cluster state ever since. We pulled it out of the live mapping, diffed it against
the standard English list, and found eleven product terms removed by hand —
"case", "kit", "set", "pack" among them.

If we had reindexed before finding this, every two-word query containing one of
those words would have silently matched an order of magnitude more documents, and
the failure would have looked like a ranking problem rather than a configuration
one.

Lesson recorded, and it is the same lesson as the timezone cutoff in
[[Atlas-Migration-Log]]: configuration that lives only in a running
system is data you will lose, and you will not notice until you migrate.

## 2024-06-21 — accent folding, 61% agreement

Dual read on the French tenant came back at 61% rank-1 agreement, against 97% for
the two English tenants already running. Three days of suspecting the shard
routing before someone searched for a word with an acute accent by hand.

The old analyzer strips accents. The new one, on defaults, does not. Every query
containing an accented character was matching a different set of documents.

Fixed with a custom normaliser in the analyzer chain and a reindex of that
tenant, which took eleven minutes — the number that makes the whole alias design
worth it. On the old cluster this would have been a nineteen-hour degraded
window and we would have argued about whether to do it at all.

## 2024-06-03 — scoring drift after the split

Same documents, same query, different order. Took most of a day because the
obvious suspects — analyzer, boosts, mapping — were all identical.

BM25 computes inverse document frequency per shard. One index became six search
shards, the documents are not evenly distributed, and so a term's apparent rarity
now depends on which search shard is scoring it. Switched to
`dfs_query_then_fetch`, which gathers global term statistics first. Costs a round
trip, about 8ms at p99, and we pay it.

The general version of this is in [[Sharding]]: sharding turns
global statistics into per-shard statistics, silently.

## 2024-05-14 — backfill throttling

First backfill attempt saturated the indexing queue and pushed query p99 from
40ms to 900ms for eleven minutes before anyone reacted. Throttled on queue depth
rather than on a fixed document rate — a fixed rate is wrong as soon as document
size varies, and ours varies by two orders of magnitude between tenants.

This is the same control-loop shape as the one in
[[TCP-Congestion]]: do not guess the capacity, watch the queue and
back off when it grows. Naming it that way made the fix obvious to everyone in
the room, which is an argument for having read the note.

Query p99 has not gone above 60ms during a backfill since.

## 2024-04-30 — dual write on

Enabled behind a flag, one small tenant, ramped to all tenants over six days. The
writes are projected from [[Beacon]] events rather than issued by the
application, so a deploy cannot forget them.

Divergences started at 1,200 per million documents and settled at 40, almost all
of which are documents updated twice within the same second where the two
clusters disagree about which update was last. The projection is idempotent but
not ordered; ordering per entity comes from Beacon's partition key, and the
remaining 40 are entities whose events crossed a partition rebalance.

## 2024-04-09 — cluster stood up

Six data nodes, three dedicated coordinating nodes, two availability zones.
Notable only because separating the coordinating role from the data role
immediately removed the effect where a heavy aggregation slowed indexing — which
the old cluster had been doing for years and which we had filed as "search is
slow on Mondays".
