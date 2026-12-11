---
tags: [reference, networking]
---

# DNS Notes

TTL is a cache instruction, not a guarantee — resolvers round it, clamp it, and
occasionally ignore it. Plan cutovers assuming the old value is live for at least
double the TTL.

Negative caching is governed by the SOA minimum, not by the record's TTL. A
typo'd record that returns NXDOMAIN can therefore stick around far longer than
the record's own TTL suggests.

See also [[TCP-Congestion]].
