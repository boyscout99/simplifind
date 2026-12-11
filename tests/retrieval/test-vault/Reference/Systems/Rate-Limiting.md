---
tags: [reference, systems]
---

# Rate limiting

Deciding what not to serve, on purpose, before the system decides for you by
falling over.

## Token bucket, and why not the others

A bucket holds N tokens and refills at R per second; a request takes one or
fails. Burst size and sustained rate are two separate numbers, which matches how
people actually use an API — mostly idle, occasionally a script.

Fixed windows are simpler and wrong at the boundary: a client can send a full
window's worth at 11:59:59 and another at 12:00:00, so the real permitted burst
is twice what the number says. Sliding windows fix that and cost you a sorted set
per client. Leaky bucket smooths output rather than input, which is what you want
in front of a fragile downstream and not what you want in front of an API.

We use token bucket at the edge and a leaky bucket in front of the payment
provider, because the provider genuinely cannot absorb a burst and we would
rather queue than fail there.

## What to key on

Not the IP. One corporate NAT is thousands of users; one abusive user is
thousands of IPs.

Key on the authenticated principal where there is one, and on a tuple of
IP and route where there is not. Then add a second, much wider limit on the IP
alone as a backstop, because unauthenticated endpoints are where the trouble is
and a login endpoint with no IP limit is a credential-stuffing target.

Per-tenant limits are what stop one tenant's bulk import from becoming everyone
else's outage — the exact problem [[Meridian]] exists partly to fix.

## Distributed counters

The limiter has to be shared across pods or each pod enforces its own N and the
real limit is N times the pod count, which changes when you scale.

Redis with a Lua script for the check-and-decrement is the usual answer and it
puts a network hop in every request path. The cheaper approximation: each pod
keeps a local bucket sized at its share of the global limit and asks the shared
counter only when the local one is nearly empty. Slightly wrong at the edges,
fast in the common case, and it degrades to local limits if Redis is down.

Decide in advance what happens when the limiter is unavailable. Fail open and an
outage of the limiter becomes an outage of everything behind it. Fail closed and
a Redis blip takes down the API. We fail open with local buckets still enforcing,
which is a third option and the only one we can defend.

## Tell the client

`429` with `Retry-After`, and `X-RateLimit-Remaining` on every response so a
well-behaved client can slow down before it is refused. A limiter that does not
publish its state trains clients to retry blindly, and blind retries during a
limit are how a busy period becomes an outage — the retry storm shape from
[[Queues]].

## Caching interacts with this

A cache in front of the limiter means cached responses are never counted, so a
client hammering one popular resource looks idle. A limiter in front of the cache
counts them and protects nothing, because those requests were cheap.

Ours sits between them: the edge cache serves first, and only misses reach the
limiter. That is deliberate, it is written down here, and it is the second thing
anyone gets wrong when they touch this — the first is the IP key. See
[[Caching]].

## Load shedding is not rate limiting

Rate limiting is a policy about a client: you may have this much. Load shedding
is a reaction to the system: nobody may have any more right now, regardless of
who was polite.

You need both, and the shedder has to be able to override the limiter. Ours drops
by priority class when queue-time-over-drain-rate crosses a threshold, and it
sheds the admin fan-out search before it sheds anything a customer sees.

## Related

- [[Queues]]
- [[Caching]]
- [[TCP-Congestion]] — the same control problem, one layer down
