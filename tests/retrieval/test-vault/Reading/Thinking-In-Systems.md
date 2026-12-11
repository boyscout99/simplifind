---
tags: [reading, systems, notes]
---

# Thinking in Systems — Donella Meadows

Read over two weeks of the sabbatical. The book I have recommended most often
since, and the one people bounce off most often, because the first forty pages
look like they are about ponds and thermostats.

## Stocks and flows

A stock is an amount at a moment: water in a bath, money in an account, messages
waiting. A flow is a rate: taps and drains. The insight that does the work is
that people reason about stocks and act on flows, and the two come apart
whenever there is a delay between them.

Every operational surprise I have had is this. Queue depth is a stock; arrival
and drain rates are flows; a queue that is emptying can still be deeper than it
has ever been, and a queue that is growing can be fine. Depth alone tells you
almost nothing, which is the argument [[Queues]] makes without the
vocabulary.

## Delays make oscillation

A balancing loop with a delay in it overshoots. Not sometimes — structurally.
The longer the delay relative to the response, the bigger the swing, and the
harder the operator pulls, the worse it gets.

This is the shower where the hot water arrives ten seconds after you turn the
tap, and it is also every autoscaler I have ever operated. It is
[[TCP-Congestion]] exactly: the sender cannot see the queue, so it
increases until something breaks, and the size of the buffer sets the size of
the delay and therefore the size of the overshoot.

The fix is never "pull harder". It is to shorten the delay or to damp the
response.

## Leverage points, in her order

Meadows lists twelve places to intervene, weakest to strongest, and the useful
claim is that we spend nearly all our effort at the weak end.

Parameters — constants, TTLs, thresholds, headcount — are the weakest, and are
where every planning conversation starts. Buffer sizes are next. Then the
structure of the flows themselves. Then delays. Then the strength of the
feedback loops. Then who has access to the information the loop runs on.

Above all of those: the rules of the system, who gets to change the rules, and
the goal the system is actually optimising as opposed to the one on the poster.
At the top, the ability to notice that the goal itself is a choice.

The practical version for me: when I catch myself arguing about a number, I have
usually accepted a structure I should be arguing about instead.

## Missing feedback

A system behaves badly when the actor whose decision causes a cost does not
experience that cost. Not because anyone is malicious — because the loop is not
closed.

The concrete local version is the non-fatal write path in
[[Atlas-Migration-Log]]: failures were logged and nobody was paged, so
the information existed and reached no one who could act on it. That is missing
feedback, and the fix — an alert with the same urgency as a fatal one — is a
loop-strength intervention, not a parameter one.

## Where I disagree

The book is better at diagnosis than at what to do on Monday. The leverage list
is a good sorting tool and a bad plan, and I have watched it be used to dismiss
a genuinely useful parameter change as beneath consideration. Sometimes the TTL
really is the problem — see [[Cache-Invalidation]], where shortening a
timeout deleted an entire class of bug.

## Related

- [[Queues]]
- [[Observability]]
- [[Four-Thousand-Weeks]] — the same argument about a personal system
