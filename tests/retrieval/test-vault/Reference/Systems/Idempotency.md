---
tags: [reference, systems]
---

# Idempotency

Doing a thing twice and having it count once. The property that makes retries
safe, and therefore the property that makes every other distributed pattern in
this folder work.

## Where it comes from

You cannot tell the difference between a request that failed and a response that
was lost. The client sees a timeout either way. So the client must retry, and the
server must therefore be able to receive the same request twice — this is not a
design choice, it is a consequence of the network, and every system that pretends
otherwise has simply pushed the duplicate somewhere it is harder to see.

Hence at-least-once delivery in [[Queues]] and in
[[Beacon]], and hence idempotent consumers everywhere.

## Naturally idempotent operations

Setting a value. Deleting a key. Adding to a set. Any assignment where the input
fully determines the result. These need nothing.

Incrementing a counter. Appending to a list. Sending an email. Charging a card.
These need a key, because the result depends on the prior state.

Most bugs come from an operation that looks like the first kind and is the
second. "Set status to paid" is idempotent; "set status to paid **and** emit a
receipt" is not, and the second half is usually written three functions away.

## Idempotency keys

The client generates a key per logical operation and sends it with every attempt.
The server records the key with the result of the first attempt and, on seeing it
again, returns the recorded result without redoing the work.

Details that are not optional:

- **The key is the client's, not the server's.** A server-generated key cannot
  help, because the client that timed out never received it.
- **Store the response, not just the fact.** A retry must get the same answer,
  including the same generated ids, or the client sees two different truths.
- **Record the key in the same transaction as the effect.** Two writes means a
  crash between them, and the crash is exactly the case you are defending
  against.
- **Give keys a retention window** and document it. Ours is 24 hours. A retry
  after that is a new operation, and that is a deliberate choice rather than an
  oversight.
- **A key must be scoped to the request body.** The same key with different
  content is a client bug and should be a `409`, not a silently returned stale
  result.

## Deduplication in consumers

A consumer of an at-least-once stream has the same problem without a client to
generate the key, so the key is the event id.

The cheap version is a bounded set of recently-seen ids in memory. It works,
until a pod restarts or the duplicate arrives an hour later on a different pod.
The correct version stores the id alongside whatever the consumer writes, in one
transaction, so the write and the record of having written cannot diverge.

[[Meridian-Design]] does this by making the projection an assignment:
building a whole search document from the event and writing it under the document
id. Replaying the event produces byte-identical output, so no deduplication is
needed at all. Making the operation naturally idempotent beats tracking keys
whenever the shape allows it.

## The one we got wrong

Invoice generation, 2023. The job was idempotent on invoice id, which was correct,
and the email send was a separate step after the transaction committed, which was
not. A visibility timeout that was too short — see [[Queues]] — meant
two workers processed the same batch concurrently. One invoice each, correctly
deduplicated. Four hundred emails, twice.

The fix was not a better key. It was moving the send into an outbox row written
in the same transaction, with a separate sender that is idempotent on the outbox
row id. The general lesson: an idempotent write followed by a non-idempotent side
effect is a non-idempotent operation, and the boundary is where the transaction
ends, not where the function does.

## Related

- [[Queues]]
- [[Cache-Invalidation]] — deleting a key twice is free, which is why
  event-driven invalidation gets away with at-least-once
- [[Beacon]]
