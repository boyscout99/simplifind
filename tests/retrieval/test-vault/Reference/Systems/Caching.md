---
tags: [reference, systems]
---

# Caching

What to cache and where. How entries stop being true is a separate problem and
lives in [[Cache-Invalidation]] — the two get conflated constantly
and they have almost nothing in common.

## The only question that matters first

What is the read-to-write ratio, and what does a stale answer cost? Everything
else follows from those two numbers. A 200:1 read ratio on data where staleness
costs nothing is a cache. A 3:1 ratio on data where staleness means a wrong
invoice is not a cache, it is a bug you have not written yet.

We have been wrong about this twice, both times by caching something with a
mediocre hit rate and then spending months on the invalidation.

## Layers, cheapest first

- **In-process.** A map with a size bound, in the application. Nanoseconds, no
  network, no serialisation. Also unshared, so the hit rate divides by the number
  of pods and every entry is stale differently on every pod.
- **Shared, out of process.** Redis. Sub-millisecond, one network hop, shared hit
  rate, and a new dependency in your read path that will one day be slow.
- **At the edge.** A CDN or a reverse proxy, keyed on the URL. Free bandwidth and
  free latency for anything that is the same for everyone.

The mistake is skipping the first layer. A 5ms Redis call to avoid a 6ms query is
not a cache, it is a lateral move with an extra failure mode.

## Hit rate is the whole economics

A cache at 50% halves the load and does nothing for the tail, because the misses
are the slow requests and they are all still there. A cache at 99% changes the
shape of the system. Between those, the honest question is whether the operational
cost of the cache is smaller than just making the underlying query faster — which
for us, on the account-status path, it was not: the index work in
[[Postgres-Indexes]] beat every cache we prototyped.

Measure hit rate per key prefix, not globally. A global 80% can be one prefix at
99% and three at 20%, and only the first one is earning its keep.

## Stampede

The failure that will actually page you. A popular key expires, a thousand
concurrent requests all miss, all of them hit the origin, and the origin falls
over — and then nothing can repopulate the cache, so it stays down.

Three fixes, in increasing order of how much we like them:

1. Jitter the TTL. Ten percent random spread stops synchronised expiry, which is
   most of the problem and costs one line.
2. Single-flight. One request per key recomputes, everyone else waits on it. A
   per-key lock or a promise map; both are easy to get subtly wrong on timeout.
3. Serve stale while revalidating. The cache returns the expired value
   immediately and refreshes in the background. This is the right answer whenever
   the data model tolerates it, and it turns a thundering herd into one
   background request.

## What we cache

- Query results from [[Meridian-Design]], keyed on the normalised query
  string plus tenant plus filter set, 60 second TTL, edge layer. Hit rate 71%,
  which is unremarkable and still saves the search cluster a third of its load.
- Account status, in process, 5 second TTL, bounded at 50,000 entries. Short
  enough that no invalidation is needed at all, which is the cheapest form of
  correctness available.
- Rendered invoice PDFs, at the edge, immutable, keyed on a content hash. The
  only cache we have that can never be wrong.

## Related

- [[Cache-Invalidation]]
- [[Rate-Limiting]] — a cache in front of a limiter changes what the limiter
  sees, which has surprised us
- [[Observability]]
