---
tags: [project, atlas, log]
---

# Atlas — Migration Log

Reverse-chronological. Context in [[Atlas]].

## 2024-03-04 — shard 0 read cutover

Flipped the read path for shard 0 at 06:40, which is the quietest ten minutes of
our week. Error rate flat. p99 on the account-status endpoint went from 84ms to
31ms, which is larger than the improvement we predicted and worth understanding
rather than celebrating — the suspicion is that we were measuring MySQL queue
time as query time.

Rollback path stayed armed for seven days and was not used.

## 2024-02-27 — dual-read gate met

Fourteen days, 0.4 mismatches per million, three mismatch classes, all explained:

- Rounding on partial refunds (Postgres `numeric` vs MySQL `decimal` behaviour on
  a half-cent). Correct in Postgres, wrong in MySQL, and we have been quietly
  under-refunding by a fraction of a cent since 2021.
- Ordering of equal-keyed rows without an explicit `ORDER BY`. Our fault.
- Two accounts whose rows were written during the connection storm below and
  never reconciled. Repaired by hand.

## 2024-02-19 — connection storm

Dual write doubled our connection count and the writers were talking to Postgres
directly. At 14:10 a deploy restarted every application pod within ninety
seconds; each one opened its full pool on boot; Postgres hit `max_connections`
and started refusing. Because the Postgres write path is non-fatal by design, no
user request failed — we found out from the divergence metric forty minutes
later, which is both a relief and an indictment of the alerting.

pgbouncer in transaction mode went in front of the writers the same evening.
`max_connections` back down to 200 from the 800 we had panic-raised it to.

Lesson recorded: a non-fatal failure path needs an alert with the same urgency as
a fatal one, because it will otherwise be discovered by whoever happens to look
at a dashboard.

## 2024-01-30 — backfill complete

Eleven days, oldest accounts first, throttled on replica lag. Peak lag 1.7s.
Checksums matched per shard on the second attempt; the first attempt failed on
shard 2 because the checksum job and the backfill were racing on accounts that
were being written to concurrently. Fixed by checksumming a snapshot rather than
the live table.

## 2024-01-12 — zero dates

31,412 rows with `0000-00-00`. Classified by looking at neighbouring columns:
28,900 were "never invoiced" and became `NULL`; 2,500 had a payment row with a
real timestamp and took that date; 12 were unexplainable and were referred to
finance, who did not reply, and are now `NULL` with a comment.

## 2023-12-05 — the timezone cutoff

Checksum mismatches on every account created before 2019-04-17. Traced to a
deploy on that date which switched the application from local time to UTC without
a migration or a marker column. Everything before the cutoff is Europe/Berlin,
everything after is UTC, and there is no way to tell from the data alone.

The fix is a constant in the backfill code. The uncomfortable part is that this
had been silently wrong in every report we have produced for five years.

## 2023-11-20 — dual write on

Enabled behind a flag, 1% of accounts, ramped to 100% over nine days. Divergences
started at 4,000 per million and settled at 6 per million once the type coercion
issues were fixed. See [[Postgres-Indexes]] for the index
changes made during this window.
