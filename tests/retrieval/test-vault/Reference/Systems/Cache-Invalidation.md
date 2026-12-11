---
tags: [reference, systems]
---

# Cache invalidation

How entries stop being true. What to cache in the first place is
[[Caching]], and keeping the two notes apart has been worth it —
almost every argument we have had about "the cache" turned out to be an argument
about one of these two topics with someone talking about the other.

## Why it is hard

Not because expiring an entry is hard. Because knowing *which* entries a write
affects requires the writer to know the shape of every cache key derived from the
data it just changed, and that knowledge lives in the wrong place. The writer
knows about accounts; the cache knows about
`account:1234:status:v3:eu-west`.

Every strategy below is a different answer to the question of where that mapping
lives.

## Strategies

**TTL only.** The entry expires on a timer and nothing invalidates it. Correctness
is bounded by the TTL and nothing else. It is not a fallback — it is the correct
answer whenever the tolerable staleness window is longer than the useful lifetime
of the entry, and it is the only strategy with no distributed state.

**Write-through.** The writer updates the cache as part of the write. Sounds
correct, is not: two concurrent writers can land in one order at the store and
the other order at the cache, and the cache stays wrong forever with no timer to
save it. Only safe with a version number in the entry and a compare-and-set.

**Delete on write.** The writer removes the key and the next reader repopulates.
Simpler than write-through and has the same race, but the window is smaller and
the failure mode is a miss rather than a lie. This is what we use where we
invalidate explicitly.

**Event-driven.** The writer emits an event; a consumer maps the event to key
patterns and deletes them. The mapping now lives in one place, next to the cache
rather than smeared across writers. Ours consumes [[Beacon]], which
means invalidation inherits at-least-once delivery — fine, because deleting a key
twice is the definition of harmless, and see [[Idempotency]] for
where that reasoning stops working.

**Key versioning.** Never delete anything. Put a version in the key
(`account:1234:v7`) and bump the version on write; old entries fall out by TTL
with nobody watching. Turns invalidation into a write to a single counter, which
is a much easier distributed problem. The cost is memory holding entries nobody
will ever read again.

## The one that bit us

Delete on write, on the account status cache, with a read replica behind it.
Sequence: writer updates the primary, writer deletes the key, a reader misses,
the reader queries a replica that has not caught up yet, the reader caches the
old value. The cache is now confidently wrong until the TTL, and the TTL was
fifteen minutes.

The invalidation was correct. The repopulation was the bug. Delete-on-write
assumes the next read sees the write, and with a replica in the path it does not.

Three fixes exist: repopulate from the primary, delay the delete past the
replication lag, or shorten the TTL until nobody cares. We shortened the TTL to
five seconds, which removed the need for the invalidation entirely and deleted
more code than it added. This is the general pattern — most invalidation problems
are better solved by wanting less from the cache.

## Negative caching

Caching "this does not exist" is what stops a key-scan attack from becoming a
full table scan, and it is also how a race turns a transient 404 into a
five-minute one. Cache negatives with a much shorter TTL than positives, and
always invalidate them on create. We use 2 seconds against 300.

## What we do not do

We do not invalidate across regions. An entry written in one region expires in
the other on its own timer, and the resulting window is documented rather than
engineered away. Cross-region invalidation was priced at a week of work and a
permanent new failure mode to save a few seconds of staleness on data where
nobody could name a consequence.

## Related

- [[Caching]]
- [[Beacon]] — carries the invalidation events
- [[Idempotency]]
