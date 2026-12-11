---
tags: [reference, systems]
---

# Observability

Being able to answer a question you did not think of in advance. That is the
whole distinction from monitoring, which answers the questions you did think of,
and which is also necessary.

## Averages lie, and they lie in a specific direction

A mean latency of 60ms is consistent with everyone getting 60ms and with 95% of
people getting 20ms while 5% get 800ms. The second one is the outage.

Percentiles or nothing. And percentiles do not average — you cannot take the p99
from ten pods and take the mean of those to get the fleet p99. You need
histograms with shared buckets, merged, and then the quantile computed once. We
had a dashboard doing the wrong thing for a year and it under-reported the tail
by about 40%.

Choose the buckets on purpose. Default exponential buckets put four boundaries
between 1ms and 10ms and one between 1s and 10s, which is backwards for a service
where anything above 500ms is the interesting case.

## Cardinality is the bill

A label with unbounded values — user id, request id, full URL path — multiplies
your time series by the number of distinct values and does it forever. One
engineer added a `tenant_id` label to a metric with six other labels and the
storage cost of that dashboard went up eleven times in a week.

Rule of thumb: labels are for things you would put in a `GROUP BY` with fewer
than a hundred groups. Anything with more belongs in a trace or a log line, not
in a metric.

## The four signals worth having by default

Rate, errors, duration, saturation. Saturation is the one people skip, and it is
the leading indicator — a queue at 80% of drain capacity is fine right up until
it is not, and by then rate and duration are already bad. See
[[Queues]] for why depth over drain rate is the version of that
number a human can act on.

## Traces answer "where did the time go"

A metric tells you the endpoint is slow. A trace tells you it is slow because a
cache miss led to a query that led to a fan-out to six search shards, one of
which was garbage collecting.

Sample intelligently or the volume is unaffordable: keep a small fixed percentage
of everything, plus every trace that errored, plus every trace above a latency
threshold. Tail-based sampling, so the decision is made after the outcome is
known. Head-based sampling throws away the interesting ones by definition.

Propagate the trace id into log lines. A trace you cannot join to logs answers
half a question.

## Alerts should be symptoms

Alert on what a user experiences — error rate, latency, staleness — not on what a
machine is doing. CPU at 90% is not a problem if nobody is waiting. A disk
filling up in four hours is a symptom of the future and is fine to alert on
precisely because it names the consequence.

Every alert needs an action. An alert nobody acts on trains everyone to ignore
the channel, and then the one that mattered arrives into a room that has learned
not to look. The connection-storm entry in [[Atlas-Migration-Log]] is
the local version of this: a non-fatal failure path with no alert was found forty
minutes late by someone who happened to glance at a dashboard.

## What we actually run

Prometheus for metrics, with a two-week local retention and a longer-term store
nobody queries. OpenTelemetry traces, 1% head sampling plus tail rules. Structured
JSON logs with the trace id, retained thirty days.

The gap: we have no good story for "was this slow for this specific customer last
Tuesday". Metrics are aggregated, traces are sampled, and logs are the only place
the answer survives, so the answer is a log search, which is slow and which
everyone hates.

## Related

- [[Queues]]
- [[Caching]] — hit rate per prefix, not globally
- [[Meridian-Design]] — what we measure on the query path
