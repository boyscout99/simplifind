---
tags: [people, work]
---

# Priya

Senior engineer, two years in, running [[Meridian]] end to end since
April. The only person here who has operated a search cluster in anger before,
which is why she is running it and why the design got a proper review rather than
a nod.

## What she owns

Meridian, all of it: the cluster, the analyzer chain in
[[Meridian-Design]], the tenant-by-tenant cutover schedule. She writes
the log in [[Meridian-Log]] the same day something happens, which is
why that note is actually useful and the equivalent note on other projects is
not.

The relevance numbers. She insisted the ranking boosts come from click data
rather than from anyone's taste, spent a week getting the data, and then argued
down two of her own proposed boosts when the data did not support them.

## How she works

She reproduces before she theorises. The accent-folding bug cost three days
because the rest of us were reasoning about shard routing from first principles,
and she found it by searching for a word with an acute accent by hand and
watching what came back.

She is the most sceptical person here about anything described as automatic. The
alias flip is a manual step on purpose, with a human reading the diff, and she
will not be talked out of it until it has run twenty times without a surprise.

She over-communicates when a thing is going badly and under-communicates when it
is going well, which took me a while to read correctly — silence from Priya is
good news and I initially heard it as the opposite.

## Where I have been useful and where I have not

Useful: pushing back on doing the cutover and the reshard in the same quarter.
She wanted to; the argument that won was pointing at [[Beacon]], which
is on hold precisely because we tried two migrations at once.

Not useful: I reviewed the analyzer design and had nothing to add, and I spent
forty minutes in that review anyway, which is forty minutes she spent explaining
things to someone who did not need to know them.

## Open with her

- She has asked twice about presenting Meridian externally. I keep not getting
  round to finding out what that would involve.
- Wants a second person on search before the cutover finishes, and is right. The
  bus factor is one and has been for five months. Raised in [[Dev-1-1s]].
