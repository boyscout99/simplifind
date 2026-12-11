---
tags: [reference, systems]
---

# Queues

Notes on work queues, as distinct from the event log in [[Beacon]].
A log is a record of things that happened and many consumers read it; a queue is
a list of things to do and one worker takes each item. Using one where you meant
the other is a recurring source of confusion here.

## A queue is a buffer, and buffers hide problems

A queue absorbs a mismatch between arrival rate and service rate. If the mismatch
is temporary — a spike — the queue is doing its job. If the mismatch is
structural, the queue only changes the symptom: instead of errors you get
latency, and instead of a fast failure you get a slow one, which is worse because
nobody alerts on it until it is hours deep.

This is exactly the bufferbloat argument in
[[TCP-Congestion]]. A big buffer in front of a bottleneck does not
add capacity, it adds delay, and it delays the signal that you are out of
capacity. The queue analogue of active queue management is a maximum depth with
rejection at the edge — see [[Rate-Limiting]].

Queue depth alone is not a health metric. Depth divided by drain rate is: it is
time, it is comparable across queues, and it is what you would tell a person.

## Delivery semantics, honestly

At-most-once is a fire and forget. At-least-once is a delivery plus a retry.
Exactly-once does not exist over an unreliable network; what exists is
at-least-once delivery with idempotent processing, and pretending otherwise moves
the deduplication somewhere you cannot see it. See [[Idempotency]].

The practical consequence: every consumer must tolerate seeing the same message
twice. Not "should" — the retry will happen, on a network blip or a deploy in the
middle of an ack.

## Visibility timeouts

The subtle one. A worker takes a message, the message becomes invisible for N
seconds, the worker must finish or extend before N or the message reappears and
someone else takes it.

Set N too low and slow jobs are silently processed twice, concurrently, which is
how we ended up sending 400 duplicate invoices in 2023. Set it too high and a
crashed worker's messages sit unavailable for that long.

The right answer is a short timeout plus a heartbeat that extends it while the
work is genuinely progressing. The wrong answer, which we shipped first, is a
timeout sized for the slowest job you can imagine.

## Retries

Exponential backoff with jitter, a retry limit, and a dead-letter queue. All
three, always.

Without jitter, everything that failed during an outage retries in lockstep and
takes the recovering service straight back down. Without a limit, a permanently
poisoned message retries forever and occupies a worker slot for the rest of time.
Without a dead-letter queue, the limit means silent data loss.

Nobody reads the dead-letter queue. Alert on its depth or it is a wastebasket
that occasionally contains a customer's money.

## Ordering

Global ordering costs a single consumer, which costs your throughput. Per-entity
ordering with a partition key gives ordering where it matters and parallelism
everywhere else, which is what [[Beacon]] does and what nearly every
system actually needs.

Be careful when the partition set changes: a rebalance can put two events for the
same entity in different partitions for a moment, and ordering breaks exactly
then. It cost us forty divergences per million during the
[[Meridian-Log]] dual write and we chose to live with them.

## Priority

Two queues beat a priority field. A priority field means every consumer
implements the policy and they will drift; two queues with two worker pools means
the policy is the deployment. It is also the only version where you can starve
the low-priority queue on purpose and know that you did.

## Related

- [[Rate-Limiting]]
- [[Idempotency]]
- [[Observability]] — queue depth over drain rate is the metric to graph
