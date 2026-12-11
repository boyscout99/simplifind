---
tags: [project, beacon]
---

# Beacon — Overview

Beacon is the internal event pipeline: product surfaces emit events, Beacon
routes them to the warehouse, to the notification service, and to whatever else
subscribes. Currently on hold — see [[Beacon-Retro]] — but the design
notes are worth keeping.

## The problem it solves

Before Beacon, every producer wrote directly to every consumer it cared about.
Eleven producers, six consumers, thirty-one bespoke integrations, each with its
own retry semantics and its own idea of what a timestamp is. Adding a consumer
meant a change in every producer.

## Design

A single append-only log, partitioned by entity id, with consumers tracking their
own offsets. Producers write one schema-versioned envelope; consumers filter.
This is not novel and that is the point.

The envelope:

```json
{
  "event_id": "uuid",
  "entity_id": "account:1234",
  "type": "invoice.paid",
  "version": 2,
  "occurred_at": "2024-02-11T09:14:03.221Z",
  "recorded_at": "2024-02-11T09:14:03.998Z",
  "payload": {}
}
```

Two timestamps because they are genuinely different questions and conflating them
is the mistake we made in the previous system. `occurred_at` is when the thing
happened in the world; `recorded_at` is when we learned about it. Late-arriving
events are normal and a consumer that windows on `recorded_at` will silently
produce wrong numbers.

## Delivery semantics

At-least-once, with consumers required to be idempotent on `event_id`. We
considered exactly-once and concluded, as everyone does, that it is
at-least-once plus deduplication with extra steps, and that pushing the
deduplication to the consumer is more honest than hiding it in the transport.

The partition key is the entity id, which gives ordering per entity and no
ordering globally. Every consumer we have needs the former and none needs the
latter.

## Shared with Atlas

Beacon uses the same shard routing library as
[[Atlas]], which is convenient and also the reason Beacon
is on hold: the routing table changes landing for the Atlas cutover are not
backwards compatible, and doing both migrations at once was how we got into
trouble in the first place.

## Schema evolution

Additive changes only within a major version; a breaking change means a new
`type` string, with both emitted in parallel until every consumer has moved. The
registry is a directory of JSON Schema files in the repo, validated in CI,
because a schema registry service is another thing to run at three in the
morning.

## Consumers worth knowing about

The warehouse, the notification service, and — since April — the search
projection for [[Meridian]], which builds a document per product
update and is the only consumer that treats the log as a rebuild source rather
than as a feed. That is also the consumer with the strongest opinion about
retention.

## Open

- Retention. Currently thirty days, which is not long enough to replay a consumer
  from scratch and too long to be cheap.
- Whether the warehouse consumer should read the log or read a compacted
  snapshot. Reading the log is simple and slow.
