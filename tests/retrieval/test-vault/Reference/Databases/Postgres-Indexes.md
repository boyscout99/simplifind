---
tags: [reference, databases, postgres]
---

# Postgres Indexes — Working Notes

Accumulated while doing the [[Atlas]] migration. Biased
towards OLTP on Postgres 16.

## The mental model that helped most

A B-tree index in Postgres is a separate structure from the table. This sounds
obvious and it is the root of most of the surprises coming from MySQL, where the
primary key index *is* the table. Two consequences follow immediately.

First, every index lookup that needs a column not in the index has to go to the
heap for the row. That second hop is a random page read. An index that "covers" a
query — contains every column the query touches — avoids it entirely, which is
what `INCLUDE` is for.

Second, there is no such thing as a free secondary index. In MySQL a secondary
index implicitly carries the primary key, so `(status)` is really
`(status, id)`. In Postgres it carries a tuple pointer instead, and if you want
`id` in there you say so.

## Index-only scans and the visibility map

An index-only scan is not guaranteed by having a covering index. Postgres also
has to know the page is all-visible, which it learns from the visibility map,
which is maintained by vacuum. On a heavily-updated table that is not being
vacuumed aggressively enough, the same query plan will report
`Heap Fetches: 0` on a quiet table and `Heap Fetches: 2.1M` on a busy one, and
the difference is two orders of magnitude in latency.

If a query is fast in staging and slow in production and the plans look
identical, check `Heap Fetches` before anything else.

## Column order

For a composite index `(a, b, c)`: equality predicates on a leading prefix are
free, one range predicate can be used, and everything after the range predicate
is dead weight for filtering — though it may still be useful for covering or for
ordering.

The rule we settled on: equality columns first, ordered by nothing in particular
since they are all free; then the single most selective range column; then
covering columns via `INCLUDE`.

The rule we abandoned: "most selective column first". It is not wrong so much as
it is answering a question nobody asked. Selectivity matters for *whether* the
planner uses the index, not for the ordering within it.

## Partial indexes

The biggest single win in Atlas. Ninety-four percent of the invoices table is in
a terminal state and is never queried by the hot path, which only cares about
`status IN ('pending', 'processing')`. A partial index

```sql
CREATE INDEX CONCURRENTLY invoices_active
  ON invoices (account_id, due_at)
  WHERE status IN ('pending', 'processing');
```

is 6% of the size of the full index, fits in cache, and is maintained only for
the rows that change state. The catch is that the planner only uses it when it
can prove the query's predicate implies the index's predicate, and that proof is
syntactic and easily defeated — a parameterised `status = $1` will not match, so
the predicate has to be a literal in the query.

## BRIN, and when it is a trap

BRIN on an append-only, time-ordered table is remarkable: a 40GB table's
timestamp index goes from 900MB to under 2MB. It works because it stores min/max
per block range and physical order tracks logical order.

It stops working the moment anything updates old rows, because the update writes
the new tuple wherever there is space, physical order decorrelates from logical
order, and every block range's min/max widens until the index matches
everything. Nothing warns you. The index still exists, the plan still uses it,
and it scans the whole table.

Check `correlation` in `pg_stats` before reaching for BRIN, and check it again
periodically afterwards.

## GIN for tags and JSONB

`jsonb_path_ops` over the default `jsonb_ops` when you only need containment:
roughly a third of the size and faster, at the cost of not supporting key-exists
queries. We use containment exclusively, so this was free.

`fastupdate` is on by default and batches index insertions into a pending list
that is flushed by vacuum or when it exceeds `gin_pending_list_limit`. The flush
is synchronous for whichever unlucky transaction triggers it, which shows up as a
periodic latency spike with no obvious cause. On a write-heavy table, either turn
`fastupdate` off or lower the limit so the spikes are small and frequent rather
than large and rare.

## Maintenance

- `CREATE INDEX CONCURRENTLY` always, in production. It takes two table scans and
  can fail, leaving an invalid index behind; check `pg_index.indisvalid` after.
- `REINDEX CONCURRENTLY` exists since 12 and makes bloat recoverable without a
  lock. Bloat over 30% is worth acting on; under 20% is noise.
- Unused indexes are not free. `pg_stat_user_indexes.idx_scan = 0` after a full
  business cycle is the signal. We dropped eleven this way and the write path got
  measurably quicker.

## Things I got wrong

I spent a week convinced the planner was ignoring a perfectly good index on a
join, and it was a type mismatch: `bigint` column, `integer` parameter, no
implicit cast that preserves index usability. `EXPLAIN` showed the cast in the
filter and I read past it four times.

Related: [[Sharding]], [[Atlas-Migration-Log]].
