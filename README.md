# Evenue — Campus Event Aggregation Platform

Evenue harvests events from **106 verified campus feeds across 82 US
institutions**, normalizes four different upstream formats into one schema,
collapses cross-posted listings with **fuzzy-match deduplication**, and serves
them through a searchable REST API and a React dashboard.

```
106 sources ──► scraper ──► POST /events/batch ──► ingestion pipeline ──► MongoDB
(4 adapters)   (isolation,                       (exact hash → blocking →
                retries,                          fuzzy score → merge/insert)
                rate limit)                                │
                                                           ▼
                                       React dashboard ◄── GET /events (search,
                                       (nginx, same-origin /api)     filter, page)
```

---

## Measured results

**Every number below was produced by a command in this repository, on this
machine, on 2026-08-08.** Raw output is committed under
[`perf/results/`](perf/results/). The hardware, software versions and — most
importantly — the *topology* the load tests ran against are recorded in
[`perf/results/ENVIRONMENT.md`](perf/results/ENVIRONMENT.md). Read that before
quoting anything here.

### Source coverage

| Metric | Measured | Command |
|---|---|---|
| Sources registered | **113** | `cd apps/scraper && npm run verify:sources` |
| Sources active and reachable | **106 / 106 (100%)** | ditto |
| Sources explicitly marked dead | **7** | ditto |
| Distinct institutions | **82** | ditto |
| Adapters in use | 48 Localist, 33 iCalendar, 24 The Events Calendar, 1 HTML | ditto |

Every source was probed live. The verifier checks the **response body shape**,
not just the status code — `events.jmu.edu` returns `HTTP 200` with an HTML
page and would be counted as a working Localist feed by any status-only check.
Dead sources stay in the registry with `enabled: false` and a written
`deadReason`, so the working-source count can never be inflated by rot.
Generated evidence: [`apps/scraper/src/registry-status.json`](apps/scraper/src/registry-status.json).

### Ingestion volume

| Metric | Measured | Command |
|---|---|---|
| Events harvested, 90-day forward window, all 106 sources | **20,749** | `cd apps/scraper && node scraper.js --dry-run --out harvest.json` |
| Harvest wall time | **78.9 s** (concurrency 10) | ditto |
| Sources succeeding in that run | **106 / 106** | ditto |
| Events per week of coverage | **≈ 1,614** (20,749 over 90 days) | derived |
| Ingest throughput into MongoDB | **721 listings/s** (20,749 listings in 28.8 s) | `cd apps/api && node scripts/seed.js --from harvest.json --drop` |

"Events per week" is a *coverage* figure — the forward-looking 90-day window
contains 20,749 event occurrences, which is about 1,614 per calendar week. It
is not a measure of how many brand-new listings appear per week; measuring that
honestly needs repeated harvests over time, which has not been done.

### Deduplication

Dedup was measured three different ways, because a single number is misleading.

**1. Scorer accuracy on a hand-labelled pair set** — 94 pairs (50 duplicate,
44 distinct), with deliberately hard negatives (recurring series, Day 1/Day 2,
sibling sessions, same-venue-same-day different events).

| Metric | Measured |
|---|---|
| Precision | **100.00%** (50/50) |
| Recall | **100.00%** (50/50) |
| F1 | **1.0000** |

```bash
cd apps/api && npm run dedupe:report
```

> **This number is optimistic and should be read as such.** The thresholds and
> weights in `src/dedupe/config.js` were tuned against this exact fixture set,
> so it measures self-consistency, not generalization. The threshold sweep in
> the same report shows the full precision/recall curve. The two measurements
> below are the ones that carry weight.

**2. End-to-end pipeline on a synthetic corpus with known ground truth** —
12,212 listings covering 7,143 real events, generated deterministically
(`--seed 20260808`) with realistic cross-source perturbations.

| Metric | Measured |
|---|---|
| **Duplicate listings eliminated** | **95.86%** (4,859 of 5,069 redundant listings absorbed) |
| Pairwise clustering precision | **99.97%** (2 false-positive pairs out of 6,846) |
| Pairwise clustering recall | **93.56%** |
| Pairwise F1 | **0.9666** |
| Documents stored vs true events | 7,353 vs 7,143 (**210 over-split**) |

```bash
cd apps/api && node scripts/seed.js --count 12000 --drop
```

This exercises the *whole* pipeline including blocking — a duplicate the
blocking stage never surfaces as a candidate is lost just as surely as one the
scorer rejects. Caveat: the perturbations are drawn from the same families of
variation the normalizer was designed for, so this is a self-consistency check
at scale rather than an independent benchmark.

**3. Real overlapping sources** — the honest headline. 16 university master
calendars (7,539 listings) are loaded, then the *same universities'* career-office
sub-feeds (231 listings) are loaded on top. The career feeds are subsets of the
master calendars, re-rendered through a different code path.

| Metric | Measured |
|---|---|
| **Duplicate elimination on overlapping real sources** | **99.13%** (229 of 231) |
| New documents created by the overlay | **2** |
| Resolved by the exact-hash fast path | 120 |
| Resolved by fuzzy matching | 109 |

```bash
cd apps/scraper && node scraper.js --source localist-uga --source localist-fsu ... --dry-run --out campus.json
cd apps/scraper && node scraper.js --tag career --dry-run --out career.json
cd apps/api && node scripts/overlap-experiment.js --base campus.json --overlay career.json
```

**4. The whole 106-source corpus** — 20,749 listings collapse to 19,826
documents, a **4.45%** duplicate rate.

That low number is not a failure of the deduplicator; it is a property of the
corpus. Those 106 sources are 82 *different* universities, and Cornell does not
publish Purdue's events, so there is very little to deduplicate. Dedup rate is
a function of source overlap, and any headline dedup percentage that does not
state which corpus it refers to is meaningless. Measurement 3 is the one that
answers "when the same event *is* published twice, is it caught?".

### Query latency

Measured against **19,826 real harvested events**, 300 iterations per shape
after warm-up, with `explain("executionStats")` captured for every shape. Numbers move a few tenths of a millisecond between runs; the committed JSON in `perf/results/` is the exact run this table came from.

| Query shape | p50 | p95 | p99 | Plan | Index |
|---|---|---|---|---|---|
| upcoming 30 days | 0.47 ms | 0.91 ms | 1.05 ms | IXSCAN | `startTime_1` |
| upcoming 7 days | 0.43 ms | 0.71 ms | 2.13 ms | IXSCAN | `startTime_1` |
| all-time, paged | 0.43 ms | 0.75 ms | 0.90 ms | IXSCAN | `startTime_1` |
| filter by source | 0.22 ms | 0.48 ms | 1.55 ms | IXSCAN | `sourceName_startTime` |
| filter by tag | 0.44 ms | 0.75 ms | 1.00 ms | IXSCAN | `startTime_1` |
| full-text search | 2.22 ms | 2.69 ms | 3.36 ms | TEXT_MATCH | `event_text_search` |
| text search, relevance sort | 2.20 ms | 2.57 ms | 3.25 ms | TEXT_MATCH | `event_text_search` |
| text search, windowed | 2.81 ms | **3.35 ms** | 3.93 ms | TEXT_MATCH | `event_text_search` |
| source + date window | 0.14 ms | 0.40 ms | 0.51 ms | IXSCAN | `sourceName_startTime` |

**Worst p95 across all nine shapes: 3.35 ms. Zero collection scans.**

```bash
cd apps/api && npm run bench:query
```

This is *database* latency. End-to-end HTTP latency is the k6 number below.

### Load tests (k6)

Both scenarios drive the same request mix (55% listing, 25% search, 15%
filtered, 5% metadata) against the API serving the 19,826-event corpus.

**Spike** — 0 → 500 VUs in 30 s, hold 60 s, ramp down. 2 m 30 s total.

| Metric | Result |
|---|---|
| Peak concurrent VUs | **500** |
| Requests | 89,070 (592 req/s) |
| **http_req_duration p95** | **10.39 ms** |
| p99 / max | 20.02 ms / 85.26 ms |
| Failed requests | **0.00%** (0 of 89,070) |
| Checks passed | 100.00% (178,136) |
| Thresholds | all **passed** (`p(95)<200`, `rate<0.01`) |

**Soak** — 500 VUs sustained for 6 m 50 s.

| Metric | Result |
|---|---|
| Sustained VUs | **500** |
| Requests | 379,908 (926 req/s) |
| **http_req_duration p95** | **13.60 ms** |
| p99 / max | 80.95 ms / 294.29 ms |
| Failed requests | **0.00%** (0 of 379,908) |
| Checks passed | 100.00% (759,812) |
| Thresholds | all **passed** |

```bash
# with the API running and the database seeded:
PEAK_VUS=500 k6 run perf/k6/spike.js
SOAK_VUS=500 SOAK_DURATION=6m k6 run perf/k6/soak.js
```

Raw output: [`perf/results/spike-500vu-console.txt`](perf/results/spike-500vu-console.txt),
[`perf/results/soak-500vu-console.txt`](perf/results/soak-500vu-console.txt).

> ### These load-test numbers are NOT a Kubernetes result
>
> Both runs targeted **a single Node.js process on `127.0.0.1`, talking to a
> single local `mongod` on the same host**. There was no Kubernetes, no
> Service, no load balancer, no autoscaler, and no network between client and
> server. The process had all 15 CPUs available, whereas the Kubernetes
> manifest caps a replica at 1000m.
>
> What these runs *do* show: the application code, the query patterns and the
> indexes are not the bottleneck at 500 concurrent users. What they do **not**
> show: that a load-balanced Kubernetes deployment sustains 500 concurrent
> users. No evidence for that claim exists in this repository.

---

## What is and is not verified

| Thing | Status | How |
|---|---|---|
| 366 automated tests | ✅ **verified** | `npm test` in each of `apps/api`, `apps/scraper`, `apps/web` |
| Integration tests against a real MongoDB | ✅ **verified** | 80 tests run against a real `mongod` 8.0.4 booted by `mongodb-memory-server` — no mocked driver |
| 106 source feeds reachable | ✅ **verified** | live HTTP probe of every source, body-shape checked |
| 20,749 events harvested from real feeds | ✅ **verified** | full scraper run, 106/106 sources |
| Dedup precision/recall | ✅ **verified** | three independent measurements, all reproducible |
| Query plans and latency | ✅ **verified** | real `explain()` output against 19,826 real documents |
| k6 spike + soak at 500 VUs | ✅ **verified** — *single local process* | k6 v2.1.0, output committed |
| Kubernetes manifest correctness | ⚠️ **schema-validated only** | `kubeconform -strict` against real K8s schemas for 1.34 / 1.35 / 1.36, plus `yamllint` |
| Dockerfile correctness | ⚠️ **linted and reviewed only** | `hadolint` clean; **no image was ever built** — no Docker daemon available |
| Docker Compose stack | ❌ **never run** | no Docker daemon |
| Kubernetes scheduling, probes, rolling updates | ❌ **never run** | no cluster |
| **HPA actually scaling pods** | ❌ **never observed** | requires a cluster with metrics-server |
| Multi-replica load balancing | ❌ **never run** | single process only |
| Sustained ingest over weeks | ❌ **never run** | single point-in-time harvest |

---

## Architecture

### Fuzzy deduplication

The previous implementation hashed `title|startTime|location|org` with SHA-256
and treated a hash collision as a duplicate. Across heterogeneous campus feeds
that catches almost nothing: an ICS feed says `CS Career Fair`, a WordPress page
says `Computer Science Career Fair`, and the Localist JSON says
`Computer Science Career Fair 2026` with the time rounded to five minutes.
Three hashes, three rows, one event.

Ingestion is now three stages, cheapest first
([`apps/api/src/services/ingest.js`](apps/api/src/services/ingest.js)):

1. **Exact** — SHA-256 over *canonicalized* fields, hitting a unique index.
   Because canonicalization already folds casing, whitespace, punctuation and
   abbreviations, this fast path resolves most re-scrapes without any scoring.
2. **Blocking** — candidates are fetched with
   `{dayBucket: {$in: [d-1, d, d+1]}, titleTokens: {$in: tokens}}`, served
   directly by a compound multikey index. Without blocking, every insert is
   O(n) comparisons.
3. **Scoring** — a composite similarity decides merge / flag-for-review / insert.

**Scoring** ([`apps/api/src/dedupe/matcher.js`](apps/api/src/dedupe/matcher.js))
is a weighted mean over available fields, with hard gates:

- **Title** — a blend of token-set similarity (order- and extra-word tolerant)
  and character-trigram Jaccard (typo- and word-form tolerant). Neither alone
  is sufficient: token-set treats `Workshop`/`Workshops` as a total mismatch,
  and trigram collapses when one source appends a subtitle.
- **Time** — full credit within 15 minutes, decaying linearly to zero at 4 hours.
- **Location / organizer** — token-set blended with containment (`Newcomb Hall`
  vs `Newcomb Hall, Ballroom, 3rd Floor`), plus **acronym detection**: no
  dictionary covers the long tail of student-org names, but `ISO` ↔
  `International Studies Office` is structurally regular, so it is detected
  rather than enumerated.
- **Missing fields are `null`, not `0`** — a missing organizer must not look
  like a disagreeing organizer.

Two mechanisms do most of the precision work:

- **Residual contradiction analysis.** A *one-sided* residual (`Fall Career
  Fair` vs `Fall Career Fair | UVA Career Center`) is benign — one source just
  says more. A *mutual* residual (`Fall` vs `Spring`, `Men's` vs `Women's`,
  `Technical` vs `Non-Technical`) means each side asserts something the other
  contradicts, which is precisely the case a token-set score rates highest
  because the shared core dominates. Leftover tokens are first paired off as
  word-form variants, so typos and plurals are not counted as contradictions.
- **Adaptive title weighting.** `Info Session` identifies nothing;
  `Electrical and Computer Engineering Department Seminar` identifies an event
  outright. Title weight scales with how much distinct vocabulary the pair
  carries, and the freed weight moves to the other fields.

**Why not MinHash-LSH?** LSH is the right tool when candidate generation is the
bottleneck — millions of records with no natural blocking key. Events have an
excellent natural blocking key (the start date), so LSH would add a
probabilistic, seed-dependent stage for no asymptotic win at this corpus size.
Date blocking achieves the same candidate reduction *exactly* rather than
approximately, and stays deterministic — which is what makes the numbers above
reproducible.

**Two thresholds, not one.** Scores in `[0.72, 0.82)` are recorded as
`possibleDuplicateOf` but **not** merged. Automatic merges stay high-precision;
ambiguous pairs are linked for review rather than silently collapsed.

### Source registry

[`apps/scraper/src/sources.json`](apps/scraper/src/sources.json) is validated
data, not code — adding a campus is a one-line change, but a typo'd adapter
name fails loudly at startup rather than silently dropping a feed.

Four adapters, each written against the upstream's real behaviour:

- **Localist** (`/api/2/events`) — handles the doubly-nested
  `events[].event` / `event_instances[].event_instance` shape, prefers
  `localist_url` over the frequently-`null` `url`, and treats `page.total` as a
  **page** count (it is not an event count).
- **The Events Calendar** (`/wp-json/tribe/events/v1/events`) — clamps
  `per_page` to the server's hard cap of 50, stores `utc_start_date` rather
  than the zone-less local wall clock, decodes WordPress double-encoded
  entities, and handles `venue` being `[]` rather than `null`.
- **iCalendar** — RFC 5545 parser written in-repo. `ical@0.8` renders
  `DTSTART;VALUE=DATE` at *local* midnight, so the same feed yields different
  instants on a UTC container and a laptop in `America/New_York`.
- **HTML** — JSON-LD first, then Events Calendar markup. Events with no
  parseable date are **dropped**; the previous parser defaulted them to
  `now + 7 days`, fabricating events that never happen.

Reliability: bounded retries with full-jitter exponential backoff, `Retry-After`
support, a retryable/non-retryable status classification (503 yes, 404 no), a
per-host serializing rate limiter, and per-source failure isolation — one
university returning a Cloudflare challenge cannot break the other 105.

---

## Repository layout

```
apps/api/          Express 5 + MongoDB driver v7
  src/dedupe/      normalize, similarity, matcher, config, evaluate
  src/services/    ingest (3-stage pipeline), query
  src/db/          client, index definitions
  scripts/         seed, dedupe-report, query-bench, overlap-experiment
  test/            251 tests (171 unit, 80 integration vs real mongod)
apps/scraper/      4 adapters over a 113-source registry
  src/adapters/    localist, tribe, ics, html
  src/             registry, fetcher (retry/backoff/rate-limit), pipeline
  test/            94 tests
apps/web/          React 19 + Vite, served by nginx in production
  test/            21 component tests
infra/k8s/         evenue.yaml (13 resources), .yamllint
perf/k6/           spike + soak scenarios, shared workload
perf/results/      committed raw output + ENVIRONMENT.md
```

---

## Running it

### Prerequisites

- Node.js **≥ 20.19.0** (the MongoDB driver v7 requires it; Express 5 requires ≥ 18)
- MongoDB 8.x, or nothing at all — the test suite downloads and runs its own

### Tests

```bash
make test            # all three apps
# or individually:
cd apps/api     && npm ci && npm test    # 251 tests
cd apps/scraper && npm ci && npm test    #  94 tests
cd apps/web     && npm ci && npm test    #  21 tests
```

The API's integration tests boot a real `mongod` via `mongodb-memory-server`.
On a first run it downloads the binary (~90 MB).

> **arm64 note:** MongoDB publishes no `aarch64` build for Debian
> (`fastdl.mongodb.org` returns 403 for `mongodb-linux-aarch64-debian12-*`), so
> `apps/api/package.json` pins `config.mongodbMemoryServer.distro` to
> `ubuntu-22.04`. Both ship OpenSSL 3.x, so the Ubuntu binary runs correctly on
> bookworm. Without this pin the integration tests cannot start on arm64 Debian.

### Verify the source registry

```bash
cd apps/scraper && npm run verify:sources
```

Probes every registered source and rewrites `src/registry-status.json`. Exits
non-zero if an *active* source is unreachable, so registry rot fails CI.

### Reproduce the measurements

```bash
# 1. a database
mongod --dbpath /tmp/evenue-data --port 27017 &

# 2. dedup: scorer accuracy on the labelled pair set
cd apps/api && npm run dedupe:report

# 3. dedup: end-to-end on a synthetic corpus with known ground truth
MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_bench \
  node scripts/seed.js --count 12000 --drop

# 4. query latency + explain() plans
MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_bench npm run bench:query

# 5. load tests (start the API first)
MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_bench npm start &
PEAK_VUS=500 k6 run ../../perf/k6/spike.js
SOAK_VUS=500 SOAK_DURATION=6m k6 run ../../perf/k6/soak.js

# 6. real-data harvest and dedup (requires network)
cd ../scraper && node scraper.js --dry-run --out /tmp/harvest.json
cd ../api && MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_real \
  node scripts/seed.js --from /tmp/harvest.json --drop
```

### Validate the infrastructure

```bash
make lint-infra
# kubeconform -strict -summary -kubernetes-version 1.36.0 infra/k8s/evenue.yaml
# yamllint   -c infra/k8s/.yamllint infra/k8s/evenue.yaml docker-compose.yml
# hadolint   apps/*/Dockerfile
```

### Docker Compose (untested — see caveats above)

```bash
cp .env.example .env
# set MONGO_PASSWORD to something from: openssl rand -base64 24
docker compose up -d --build
docker compose run --rm scraper        # one-shot ingestion
open http://localhost:8080
```

### Kubernetes (untested — see caveats above)

```bash
kubectl -n evenue create secret generic evenue-mongo \
  --from-literal=MONGO_USERNAME='evenue' \
  --from-literal=MONGO_PASSWORD="$(openssl rand -base64 24)"
kubectl apply -f infra/k8s/evenue.yaml
kubectl -n evenue get hpa api -w      # requires metrics-server
```

The committed Secret is a `REPLACE_ME` placeholder. Kubernetes stores Secrets
unencrypted in etcd and the docs are explicit that committing a Secret manifest
"means the secret is available to everyone who can read the manifest" —
base64 `data:` is no better than `stringData:` for that purpose. Use
`kubectl create secret` out of band, or Sealed Secrets / External Secrets /
the Secrets Store CSI driver.

---

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/health` | Liveness. Does **not** touch the database. |
| `GET` | `/ready` | Readiness. Pings MongoDB; 503 when unreachable. |
| `GET` | `/events` | `q`, `sourceName`, `tag`, `org`, `range`, `from`, `to`, `limit`, `skip`, `sort`, `withTotal` |
| `GET` | `/events/:id` | Single canonical event with full provenance |
| `POST` | `/events` | Ingest one listing. `201` inserted, `200` merged/updated. |
| `POST` | `/events/batch` | `{events: [...]}`, max 500 |
| `GET` | `/meta` | Distinct sources and tags |
| `GET` | `/stats` | Canonical events, duplicates merged, reduction rate |

`GET /events` returns an envelope, not a bare array:

```json
{ "events": [...], "count": 50, "limit": 50, "skip": 0, "tookMs": 2.4 }
```

Splitting `/health` from `/ready` is deliberate. A liveness probe that checks
the database restarts every replica during a database outage, converting a
degraded service into a dead one.

---

## Known gaps

- **No k8s or Docker verification.** The single biggest gap. Manifests are
  schema-valid and Dockerfiles are lint-clean, but nothing has been built,
  scheduled or scaled.
- **Load tests are single-process.** See the boxed caveat above.
- **Fuzzy dedup thresholds are tuned on the pairwise fixture set**, so that
  particular 100%/100% is optimistic. The synthetic (95.86% elimination,
  99.97% precision / 93.56% recall) and real-overlap (99.13%) numbers are the
  defensible ones.
- **Recall is the weaker side.** On the synthetic corpus 210 true events were
  over-split into multiple documents. The two-threshold design trades recall
  for precision on purpose — a wrongly merged pair destroys information, a
  wrongly split pair only shows a duplicate row.
- **The real-source overlap test under-exercises fuzzy matching.** 228 of the
  229 absorbed listings scored 1.0, because a Localist career sub-feed and its
  parent campus calendar are the same upstream records re-rendered. Wording-level
  variation is exercised by the labelled and synthetic corpora, not by this one.
- **No RRULE expansion.** Recurring ICS rules are surfaced as an `rrule` field
  and the event is emitted once at `DTSTART`; correct expansion needs a full
  timezone database.
- **ICS floating and TZID-qualified times are interpreted as UTC** and flagged
  `timePrecision: "assumed-utc"`. This is deterministic and host-independent,
  unlike `new Date("20260924T140000")`, but it is an approximation.
- **No authentication on write endpoints.** `POST /events` is open. Fine behind
  a cluster-internal Service, not fine if the API is ever exposed.
- **Ingest throughput degrades as the collection grows** — 978/s at 2k
  documents down to 425/s at 12k, because the blocking candidate set grows with
  density. Tightening the blocking key would be the next optimization.

---

## Tech stack

Node.js 22 · Express 5.2 · MongoDB 8 (driver v7) · React 19 · Vite 7 ·
Vitest 3 · k6 v2 · Docker · Kubernetes · nginx
