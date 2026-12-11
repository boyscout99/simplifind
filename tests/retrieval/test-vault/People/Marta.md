---
tags: [people, work]
---

# Marta

Staff engineer, joined eighteen months before I did, and the person I check a
decision against when I do not trust my own read of it.

## What she owns now

The pager rotation, permanently, since March — the handover is in
[[Sabbatical]] and the reason it was permanent rather than temporary
is in [[2024-03-12]]. She asked for it to be permanent, which I did not
expect and did not argue with.

The [[Atlas]] cutover schedule since shard 1. She runs it differently
from how I did: one shard a week is now one shard a fortnight, and the extra
week is spent watching rather than preparing. Three cutovers in and the rollback
has still never been used.

Beacon's schema registry, in the sense that she is the person who says no to a
breaking change. See [[Beacon]].

## How she works

She writes the rollback before the change. Not the plan for the rollback — the
actual script, tested, before the forward change is merged. It slows a change
down by about a day and it is the single practice on this team I would keep if I
could only keep one.

She is unusually willing to say "I do not know why that happened" and leave it
open rather than closing it with a plausible story. The connection storm in
[[Atlas-Migration-Log]] was reopened three days later because she
would not accept the first explanation, and the second one was the real one.

Her meetings end early. She sends the decision in writing the same hour, always,
even when the decision is "no decision yet, next check-in Thursday".

## Things she has said that I keep

On the version of me that shipped the migration: not the good version, the
expensive one, and the company had been quietly spending it. That landed harder
than she meant it to and it was correct.

On estimates: "the number is fine, the confidence interval is the lie".

On hiring: she will not interview for cleverness, only for whether the person
changes their mind when shown something new.

## Open with her

- Whether she wants the team lead role when it opens. She has said no twice and
  neither no was a real no.
- The one-on-one cadence dropped to fortnightly during my leave and never went
  back. See [[Dev-1-1s]].
