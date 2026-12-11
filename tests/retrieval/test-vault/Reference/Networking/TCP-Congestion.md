---
tags: [reference, networking]
---

# TCP congestion control — a working model

Written after spending three days on a latency problem that turned out to be a
buffer, not a bandwidth limit.

## The core idea

TCP has no way to ask the network how much capacity is available, so it guesses,
increases the guess until something breaks, and backs off. Every congestion
control algorithm is a different answer to two questions: what counts as
"something breaking", and how much to back off when it does.

Classical algorithms — Reno, CUBIC — treat packet loss as the signal. This was a
good assumption when router buffers were small, because a full buffer meant loss
almost immediately. It is a bad assumption now.

## Bufferbloat

Memory got cheap and router buffers got large. A loss-based algorithm will fill
whatever buffer sits in front of the bottleneck link before it sees a single drop,
because the buffer absorbs the excess. Throughput is fine. Latency is terrible,
because every packet now waits behind a full buffer's worth of queued data.

This is why a saturated uplink makes an unrelated SSH session unusable. The SSH
packets are not competing for bandwidth; they are queued behind two hundred
milliseconds of someone else's upload.

The fix is not at the endpoint. It is active queue management at the bottleneck —
CoDel and fq_codel drop or mark packets based on how long they have been queued
rather than on how full the queue is, which gives the sender the signal the
buffer was hiding.

## CUBIC

The Linux default since 2.6.19. After a loss, it sets a target equal to the
window at the time of loss, backs off multiplicatively, then grows along a cubic
curve towards that target: fast at first, slow and cautious near the target, then
fast again if it turns out there is more room than there was before.

The important property is that the growth is a function of *time since the last
loss event*, not of round trips. This makes it fair between flows with different
RTTs, which is the thing Reno gets badly wrong — under Reno a flow with a 10ms
RTT will take capacity from a flow with a 100ms RTT roughly in proportion to the
ratio, because window growth is per-acknowledgement.

## BBR

BBR discards loss as the signal entirely and models the path instead: it
estimates the bottleneck bandwidth and the minimum round-trip time, and paces at
the product of the two. That product is the amount of data that fills the pipe
exactly, with nothing in the buffer.

Getting the two estimates requires them to be measured separately, because you
cannot see both at once — measuring maximum bandwidth requires filling the pipe,
which inflates RTT, and measuring minimum RTT requires draining the pipe, which
under-measures bandwidth. So BBR cycles: probe bandwidth by sending faster,
then drain, then hold, periodically dropping the rate hard to re-measure minimum
RTT.

The consequences worth remembering:

- BBR is largely immune to random loss. On a link with 1% loss and a large
  bandwidth-delay product, CUBIC collapses and BBR does not. This is the
  headline result and it is real.
- BBRv1 is unfair to CUBIC on deep buffers, because CUBIC keeps filling the
  buffer and BBR reads the resulting inflated RTT as the path's true minimum.
  v2 and v3 add loss and ECN response to address this.
- BBR does not fix bufferbloat caused by *other* flows. It just does not
  contribute to it.

## What actually solved my problem

Not the algorithm. The bottleneck was a 4MB buffer on a 20Mbit uplink — about
1.6 seconds of queue — on a device with no AQM. `fq_codel` on the router, and the
p99 went from 1,900ms to 40ms with no change in throughput.

The diagnostic that found it: ping the far side while saturating the link. If
latency under load is an order of magnitude above idle latency, it is a buffer,
and no amount of tuning at the endpoint will help.

See also [[DNS-Notes]], and [[Queues]] for the same argument one
layer up: a buffer in front of a bottleneck adds delay rather than capacity, and
it delays the signal that you are out of capacity.
