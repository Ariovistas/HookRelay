# Benchmarks

`npm run bench` runs three scenarios in one process with the embedded database and local fake
receivers, on whatever machine you run it on. Results below are from a 4-vCPU Linux container
with Node 22. They show **behaviour** (retries spread load, caps hold, nothing is lost or sent
twice), not a throughput claim: a real deployment uses PostgreSQL, several workers and real
network latency.

Each scenario sends 600 events from two tenants (80/20 split) to four endpoints, which makes
1,200 deliveries, then starts the worker and waits for every delivery to finish.

| Scenario | Deliveries | Attempts | Drain time | Deliveries/s | Backlog wait p50 / p95 |
| --- | --- | --- | --- | --- | --- |
| Healthy receivers | 1,200 | 1,200 | 3.8 s | 317 | 3.3 s / 3.7 s |
| Flaky receivers (two 503s per delivery first) | 1,200 | 3,600 | 12.7 s | 94 | 11.8 s / 12.6 s |
| Per-destination cap of 1 | 1,200 | 1,200 | 5.3 s | 224 | 3.9 s / 5.2 s |

Ingest ran at about 240 to 260 events per second through the HTTP API (one client, sequential
requests, p95 about 5 ms per request).

"Backlog wait" is the time from the API accepting an event to the delivery succeeding. Because all
600 events are queued before the worker starts, it mostly measures how long the backlog took to
drain, not the latency of a single event on an idle system.

What to read from it:

- Every delivery succeeded and attempts equal deliveries × (failures + 1) exactly: no lost
  deliveries and no double sends.
- With flaky receivers the retries are spread out by backoff instead of hammering the receiver.
- Capping one in-flight request per destination costs some throughput but holds exactly.

![Deliveries finished over time](img/bench-drain.svg)

![Backlog wait](img/bench-latency.svg)

Raw numbers: [`benchmarks.json`](benchmarks.json). Change the size with `BENCH_EVENTS=2000 npm run bench`.
