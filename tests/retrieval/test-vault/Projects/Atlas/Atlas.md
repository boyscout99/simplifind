---
tags: [project, atlas, databases]
---

# Atlas — Overview

Atlas is the migration of the billing store off the single MySQL primary and onto
a partitioned Postgres cluster. It has been running for eleven months. This note
is the top of the tree; the day-to-day is in [[Atlas-Migration-Log]].

## Why we are doing this

The billing primary had become the single point of failure for every product
surface, not just billing. Anything that needed to know whether an account was in
good standing read from it, which meant a slow query in the invoice reconciler
could take the signup flow down. We measured this three times before anyone
believed it.

The second reason is write throughput. We were at roughly 4,000 writes per second
at peak against a box that started falling over around 5,200, and the growth
curve gave us seven months of headroom. Vertical scaling had one step left in it
and that step cost more per year than the whole migration.

The third reason is schema velocity. An `ALTER TABLE` on the invoices table took
fourteen hours and a maintenance window, so we stopped doing them, so the schema
accumulated nullable columns that mean different things depending on when the row
was written. That is a slow-motion outage waiting for the right query.

## Shape of the target

Postgres 16, three shards keyed on `account_id`, with a routing layer in the
application rather than a proxy. We looked hard at Citus and at Vitess and chose
neither, for reasons written up in [[Sharding]]. The short
version is that both solve a harder problem than we have and both put an
operational dependency in the hot path that nobody on the team has run before.

Each shard is a primary plus two streaming replicas, one synchronous. Reads that
tolerate staleness go to the async replica; anything that reads its own write
goes to the primary. The routing table lives in the application config and is
deployed, not discovered — this is deliberate and slightly painful, and it is the
decision most likely to be revisited.

## Indexing

The index strategy is the part that took longest to get right, and most of what
we learned is in [[Postgres-Indexes]]. The headline is that
the naive translation of the MySQL indexes was roughly forty percent larger on
disk and slower on the queries we actually run, because MySQL's clustered primary
key was doing work that Postgres does differently. We rebuilt the index set from
the query log rather than from the old schema.

## Migration mechanics

Dual write, then backfill, then dual read with comparison, then cut over, then
decommission. Each phase gated on a metric rather than a date:

1. **Dual write** — every write goes to both stores. Failures on the Postgres
   side are logged and do not fail the request. Gate: seven consecutive days with
   fewer than ten write divergences per million.
2. **Backfill** — historical rows copied in account-sized batches, oldest first,
   throttled to keep replication lag under two seconds. Gate: row counts and
   checksums match per shard.
3. **Dual read** — reads served from MySQL, shadowed against Postgres, results
   compared asynchronously. Gate: fourteen days under one mismatch per million,
   with every mismatch class explained rather than merely rare.
4. **Cutover** — flip the read path per shard, one shard a week, with a
   ten-minute rollback path that stays live for the whole week.
5. **Decommission** — MySQL kept in dual-write for thirty days after the last
   shard cuts over, then frozen, then archived.

We are at the start of phase four. Shard 0 flipped last week.

## What has gone wrong so far

The interesting failures have all been about time and about types, not about
throughput.

MySQL's `DATETIME` has no timezone and our application had been writing local
time for rows created before 2019 and UTC after, with no marker distinguishing
them. The backfill surfaced this on day two as a wave of checksum mismatches on
old accounts. Fixing it required reconstructing the deploy date of the change
from the git history and treating it as a cutoff, which is exactly the kind of
archaeology the schema-velocity argument above predicts.

Zero dates. MySQL happily stores `0000-00-00`; Postgres does not have such a
value and should not. There were 31,000 of them. Each one had to be classified as
"unknown" or "epoch" by looking at the surrounding columns.

Implicit string-to-number coercion in comparisons. A query filtering
`where account_ref = 12345` against a `varchar` column worked in MySQL and errors
in Postgres. We found these by running the whole query log against a shadow
instance, which is a technique worth remembering: the query log is the real
schema.

Connection storms during the phase-one rollout, because dual write doubled the
connection count and we had not moved pgbouncer in front of the writers yet. See
the entry for 2024-02-19 in [[Atlas-Migration-Log]].

## Open questions

- Whether the deployed routing table survives contact with the first emergency
  reshard, or whether we end up needing discovery after all.
- What we do about cross-shard reporting queries. Currently they fan out in the
  application and it is ugly. The alternative is a read-only aggregate built by
  logical replication, which is another moving part.
- Whether shard count three is right. Nobody wants to say four out loud because
  it implies a reshard.

## Related

- [[Beacon]] — shares the routing library
- [[Postgres-Indexes]]
- [[Sharding]]
- [[Sabbatical]] — cutover sign-off is the trigger
