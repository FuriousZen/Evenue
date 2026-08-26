# Evenue: campus event aggregation platform

Evenue harvests events from university calendar feeds, normalizes four
different upstream formats into one schema, collapses cross-posted listings
with fuzzy-match deduplication, and serves them through a searchable REST API
and a React dashboard.

Sources are registered with tags such as `job-fair`, `career`, `student-org`
and `campus`. Every event a source yields carries those tags alongside
whatever the feed itself used, so job fairs and club events can be filtered as
such from the API (`GET /events?tag=job-fair`) and from the dashboard's
category selector.

```
sources ──────► scraper ──────► POST /events/batch ──► ingestion pipeline ──► MongoDB
(4 adapters)   (isolation,                           (exact hash → blocking →
                retries,                              fuzzy score → merge/insert)
                rate limit)                                    │
                                                               ▼
                                Ingress ──► React dashboard ◄── GET /events (search,
                                            (nginx, same-origin /api)   filter, page)
```

---

## Architecture

### Fuzzy deduplication

A plain SHA-256 over `title|startTime|location|org` catches almost nothing
across heterogeneous campus feeds: an ICS feed says `CS Career Fair`, a
WordPress page says `Computer Science Career Fair`, and the Localist JSON says
`Computer Science Career Fair 2026` with the time rounded to five minutes.
Three hashes, three rows, one event.

Ingestion is therefore three stages, cheapest first
([`apps/api/src/services/ingest.js`](apps/api/src/services/ingest.js)):

1. Exact: SHA-256 over canonicalized fields, hitting a unique index.
   Because canonicalization already folds casing, whitespace, punctuation and
   abbreviations, this fast path resolves most re-scrapes without any scoring.
2. Blocking: candidates are fetched with
   `{dayBucket: {$in: [d-1, d, d+1]}, titleTokens: {$in: tokens}}`, served
   directly by a compound multikey index. Without blocking, every insert is
   O(n) comparisons.
3. Scoring: a composite similarity decides merge, flag for review, or insert.

The scorer ([`apps/api/src/dedupe/matcher.js`](apps/api/src/dedupe/matcher.js))
takes a weighted mean over available fields, with hard gates:

- Title similarity blends token-set similarity (order- and extra-word tolerant)
  with character-trigram Jaccard (typo- and word-form tolerant). Neither alone
  is sufficient: token-set treats `Workshop`/`Workshops` as a total mismatch,
  and trigram collapses when one source appends a subtitle.
- Time gets full credit within 15 minutes, decaying linearly to zero at 4 hours.
- Location and organizer use token-set blended with containment (`Newcomb Hall`
  vs `Newcomb Hall, Ballroom, 3rd Floor`), plus acronym detection. No
  dictionary covers the long tail of student-org names, but `ISO` and
  `International Studies Office` are structurally regular, so the pair is
  detected rather than enumerated.
- Missing fields are `null`, not `0`, because a missing organizer must not look
  like a disagreeing organizer.

Two mechanisms do most of the precision work.

Residual contradiction analysis: a one-sided residual (`Fall Career Fair` vs
`Fall Career Fair | UVA Career Center`) is benign, since one source just says
more. A mutual residual (`Fall` vs `Spring`, `Men's` vs `Women's`,
`Technical` vs `Non-Technical`) means each side asserts something the other
contradicts, which is precisely the case a token-set score rates highest
because the shared core dominates. Leftover tokens are first paired off as
word-form variants, so typos and plurals are not counted as contradictions.

Adaptive title weighting: `Info Session` identifies nothing, while
`Electrical and Computer Engineering Department Seminar` identifies an event
outright. Title weight scales with how much distinct vocabulary the pair
carries, and the freed weight moves to the other fields.

Why not MinHash-LSH? LSH is the right tool when candidate generation is the
bottleneck: millions of records with no natural blocking key. Events have an
excellent natural blocking key (the start date), so LSH would add a
probabilistic, seed-dependent stage for no asymptotic win at this corpus size.
Date blocking achieves the same candidate reduction exactly rather than
approximately, and stays deterministic, so a merge decision can always be
explained after the fact.

Two thresholds, not one. Scores in `[0.72, 0.82)` are recorded as
`possibleDuplicateOf` but not merged. Automatic merges stay high-precision;
ambiguous pairs are linked for review rather than silently collapsed.

Merging enriches rather than overwrites: a second source that knows the venue
fills in a blank venue, provenance is appended per source, and tags are
unioned, so an event first seen on a campus calendar still picks up
`job-fair` when a career-office feed lists it. `duplicateCount` only moves
when a listing not previously recorded is merged; re-scraping the same
listing from the same URL is not a duplicate.

### Source registry

[`apps/scraper/src/sources.json`](apps/scraper/src/sources.json) is validated
data, not code. Adding a campus is a one-line change, but a typo'd adapter
name fails loudly at startup rather than silently dropping a feed. Sources that
stop resolving are kept with `enabled: false` and a written `deadReason`
rather than deleted.

Each source carries registry tags (`campus`, `career`, `job-fair`,
`student-org`, `academic`). They select sources on the command line
(`node scraper.js --tag career`) and they are stamped onto every event the
source produces, ahead of the feed's own tags.

Four adapters, each written against the upstream's real behaviour:

- Localist (`/api/2/events`) handles the doubly-nested
  `events[].event` / `event_instances[].event_instance` shape, prefers
  `localist_url` over the frequently-`null` `url`, and treats `page.total` as a
  page count (it is not an event count).
- The Events Calendar (`/wp-json/tribe/events/v1/events`) clamps
  `per_page` to the server's hard cap of 50, stores `utc_start_date` rather
  than the zone-less local wall clock, decodes WordPress double-encoded
  entities, and handles `venue` being `[]` rather than `null`.
- iCalendar is an RFC 5545 parser written in-repo. `ical@0.8` renders
  `DTSTART;VALUE=DATE` at local midnight, so the same feed yields different
  instants on a UTC container and a laptop in `America/New_York`.
- HTML tries JSON-LD first, then Events Calendar markup. Events with no
  parseable date are dropped rather than defaulted to a guessed date, which
  would fabricate events that never happen.

Reliability: bounded retries with full-jitter exponential backoff, `Retry-After`
support, a retryable/non-retryable status classification (503 yes, 404 no), a
per-host serializing rate limiter, and per-source failure isolation, so one
university returning a Cloudflare challenge cannot break the rest of the run.

### Deployment shape

Three images: the API (Node, Express 5), the dashboard (a Vite production
build served by nginx) and the scraper (a one-shot job). In Kubernetes the API
runs as a Deployment behind a ClusterIP Service with a HorizontalPodAutoscaler
on CPU and memory and a PodDisruptionBudget; the dashboard runs as a two-replica
Deployment; the scraper is a CronJob; MongoDB is a single-replica StatefulSet.
An Ingress routes `/api` to the API Service and everything else to the
dashboard, so the ingress controller load-balances across whichever replicas
are ready. NetworkPolicies allow only the API to reach MongoDB, and only the
ingress controller, the dashboard pods and the scraper to reach the API.

The dashboard calls `/api` on its own origin. nginx proxies that to the API
Service, so there is no CORS in the shipped topology and no API hostname
compiled into the JavaScript bundle.

---

## Repository layout

```
apps/api/          Express 5 + MongoDB driver v7
  src/dedupe/      normalize, similarity, matcher, config, evaluate
  src/services/    ingest (3-stage pipeline), query
  src/db/          client, index definitions
  src/lib/         synthetic corpus generator with known ground truth
  scripts/         seed, dedupe-report, query-bench, overlap-experiment
  test/            unit tests, plus integration tests against a real mongod
apps/scraper/      4 adapters over the source registry
  src/adapters/    localist, tribe, ics, html
  src/             registry, fetcher (retry/backoff/rate-limit), pipeline
  scripts/         verify-sources (live probe, writes registry-status.json)
apps/web/          React 19 + Vite, served by nginx in production
infra/k8s/         evenue.yaml, .yamllint
perf/k6/           spike + soak scenarios, shared workload
```

---

## Running it

### Prerequisites

- Node.js 20.19 or newer (the MongoDB driver v7 requires it; Express 5 requires 18 or newer)
- MongoDB 8.x, or nothing at all: the test suite downloads and runs its own

### Tests

```bash
make test            # all three apps
# or individually:
cd apps/api     && npm ci && npm test
cd apps/scraper && npm ci && npm test
cd apps/web     && npm ci && npm test
```

The API's integration tests boot a real `mongod` via `mongodb-memory-server`.
On a first run it downloads the binary (~90 MB).

> arm64 note. MongoDB publishes no `aarch64` build for Debian
> (`fastdl.mongodb.org` returns 403 for `mongodb-linux-aarch64-debian12-*`), so
> `apps/api/package.json` pins `config.mongodbMemoryServer.distro` to
> `ubuntu-22.04`. Both ship OpenSSL 3.x, so the Ubuntu binary runs correctly on
> bookworm. Without this pin the integration tests cannot start on arm64 Debian.

`make check` runs the tests, the web app's ESLint, and the infrastructure
linters below; it is what CI runs.

### Verify the source registry

```bash
cd apps/scraper && npm run verify:sources
```

Probes every registered source, checks the response body looks like the feed
the adapter expects rather than just the status code, and rewrites
`src/registry-status.json`. Exits non-zero if an active source is unreachable,
so registry rot fails the scheduled CI job.

### Run the scraper

```bash
cd apps/scraper
node scraper.js --help
node scraper.js --dry-run --out harvest.json          # harvest, do not post
node scraper.js --tag job-fair                         # only job-fair feeds
API_BASE=http://localhost:3000 node scraper.js         # harvest and post
```

### Dedup and query reports

Each command prints its own result. Only the harvest step needs network
access; the others run against the local database or the committed fixture.

```bash
# 1. a database
mongod --dbpath /tmp/evenue-data --port 27017 &

# 2. scorer precision/recall on the hand-labelled pair fixture, plus a
#    threshold sweep
cd apps/api && npm run dedupe:report

# 3. whole-pipeline dedup on a synthetic corpus with known ground truth
MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_bench \
  node scripts/seed.js --count 12000 --drop

# 4. query latency and explain() plans for every shape the dashboard issues
MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_bench npm run bench:query

# 5. real-data harvest and dedup (requires network)
cd ../scraper && node scraper.js --dry-run --out /tmp/harvest.json
cd ../api && MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_real \
  node scripts/seed.js --from /tmp/harvest.json --drop

# 6. dedup across genuinely overlapping real sources: campus calendars, then
#    the same universities' career sub-feeds on top
cd ../scraper && node scraper.js --adapter localist --dry-run --out /tmp/campus.json
node scraper.js --tag career --dry-run --out /tmp/career.json
cd ../api && node scripts/overlap-experiment.js --base /tmp/campus.json --overlay /tmp/career.json
```

### Load tests (k6)

Both scenarios drive the same request mix (55% listing, 25% search, 15%
filtered by tag, 5% metadata) so their results are comparable. The filtered
share picks from the registry tags, which the synthetic corpus and real
harvests both carry. Each script refuses to run against a database with fewer
than `MIN_DOCUMENTS` events, because a load test against an empty collection
measures nothing.

```bash
# with the API running and the database seeded (step 3 above):
cd apps/api && MONGO_URI=mongodb://127.0.0.1:27017 DB_NAME=evenue_bench npm start &
PEAK_VUS=500 k6 run perf/k6/spike.js                      # ramp to peak, hold, recover
SOAK_VUS=500 SOAK_DURATION=30m k6 run perf/k6/soak.js     # hold for a long time
BASE_URL=http://evenue.example.com k6 run perf/k6/spike.js # against a cluster
```

Both scripts fail the run if the 95th percentile of request duration crosses
200 ms or more than 1% of requests fail, with a separate per-endpoint
threshold so a fast listing endpoint cannot hide a slow search. Point
`BASE_URL` at the Ingress host to test the Kubernetes deployment; `/whoami`
(with `EXPOSE_WHOAMI=true`) shows which replica answered.

### Validate the infrastructure

```bash
make lint-infra
# kubeconform -strict -summary -kubernetes-version 1.36.0 infra/k8s/evenue.yaml
# yamllint   -c infra/k8s/.yamllint infra/k8s/evenue.yaml docker-compose.yml
# hadolint   apps/*/Dockerfile
```

### Docker Compose

```bash
cp .env.example .env
# set MONGO_PASSWORD to something from: openssl rand -base64 24
docker compose up -d --build
docker compose run --rm scraper        # one-shot ingestion
open http://localhost:8080
```

The API and dashboard ports bind to `127.0.0.1` only, and MongoDB publishes no
host port at all.

### Kubernetes

```bash
kubectl -n evenue create secret generic evenue-mongo \
  --from-literal=MONGO_USERNAME='evenue' \
  --from-literal=MONGO_PASSWORD="$(openssl rand -base64 24)"
# edit infra/k8s/evenue.yaml: replace the Ingress host evenue.example.com
kubectl apply -f infra/k8s/evenue.yaml
kubectl -n evenue get ingress evenue
kubectl -n evenue get hpa api -w      # requires metrics-server
```

The Ingress assumes an ingress-nginx controller in the `ingress-nginx`
namespace: it uses that controller's rewrite annotation to strip the `/api`
prefix, and the API's NetworkPolicy admits traffic from that namespace. On
another controller, swap the annotation for its equivalent (or drop the `/api`
rule and let the dashboard's nginx proxy `/api` instead) and change the
namespace label in `api-allow-ingress` and `web-allow-ingress`.

The committed Secret is a `REPLACE_ME` placeholder. Kubernetes stores Secrets
unencrypted in etcd and the docs are explicit that committing a Secret manifest
"means the secret is available to everyone who can read the manifest", so
base64 `data:` is no better than `stringData:` for that purpose. Use
`kubectl create secret` out of band, or Sealed Secrets / External Secrets /
the Secrets Store CSI driver.

---

## Configuration

All settings are environment variables, read by the API on startup.

| Variable | Default | Meaning |
|---|---|---|
| `MONGO_URI` | none | Full connection string. Takes precedence over the quartet below. |
| `MONGO_HOST`, `MONGO_PORT`, `MONGO_USERNAME`, `MONGO_PASSWORD` | `127.0.0.1`, `27017`, none | Assembled into a connection string when `MONGO_URI` is unset, so the password never sits inside a URI that gets logged. Username and password must be set together. |
| `DB_NAME` | `evenue` | Database name. |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | Listen address. |
| `CORS_ORIGINS` | empty | Comma-separated browser origins allowed cross-origin. Empty means none: the dashboard uses the same-origin `/api` path. Never `*`. |
| `EXPOSE_WHOAMI` | `false` | Register `GET /whoami`, which reports the pod hostname and pid. |
| `EXPOSE_STACK` | `false` | Include stack traces in 5xx responses. Also on when `NODE_ENV=development`. |
| `MONGO_MAX_POOL_SIZE`, `MONGO_MIN_POOL_SIZE` | `50`, `5` | Connection pool bounds. |
| `MONGO_SERVER_SELECTION_TIMEOUT_MS`, `MONGO_CONNECT_TIMEOUT_MS` | `5000`, `10000` | Shorter than the driver's defaults so a dead database surfaces as a fast 503 rather than a long hang. |

The scraper reads `API_BASE`, `SCRAPE_WINDOW_DAYS`, `SCRAPE_CONCURRENCY`,
`SCRAPE_BATCH_SIZE`, `SCRAPE_MAX_PAGES`, `SCRAPE_MAX_EVENTS_PER_SOURCE`,
`HTTP_TIMEOUT_MS` and `HTTP_MIN_HOST_MS`; `node scraper.js --help` lists the
defaults. `.env.example` holds the ones Docker Compose passes through.

---

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/health` | Liveness. Does not touch the database. |
| `GET` | `/ready` | Readiness. Pings MongoDB; 503 when unreachable. |
| `GET` | `/whoami` | Pod hostname and pid. Only registered when `EXPOSE_WHOAMI=true`; otherwise 404. |
| `GET` | `/events` | `q`, `sourceName`, `tag` (repeatable; all must match), `org`, `range`, `from`, `to`, `limit`, `skip`, `sort`, `withTotal` |
| `GET` | `/events/:id` | Single canonical event with full provenance |
| `POST` | `/events` | Ingest one listing. `201` inserted, `200` merged/updated. |
| `POST` | `/events/batch` | `{events: [...]}`, max 500. Per-item validation failures are reported in the body; a database outage is a `503` for the whole batch. |
| `GET` | `/meta` | Distinct sources and tags |
| `GET` | `/stats` | Canonical events, duplicates merged, reduction rate |

`GET /events` returns an envelope, not a bare array:

```json
{ "events": [...], "count": 50, "limit": 50, "skip": 0, "tookMs": 2.4 }
```

Filtering by category is a tag filter: `?tag=job-fair` for job fairs,
`?tag=student-org` for club events, `?tag=job-fair&tag=Employers` for
documents carrying both. A single tag is an equality match on the
`(tags, startTime)` index; several become `$all` over the same index.

Errors are JSON with a stable `error` code (`bad_request`, `not_found`,
`payload_too_large`, `service_unavailable`, `internal_error`) and a `message`.
Internal messages and stack traces are withheld from 5xx responses unless
`EXPOSE_STACK=true` or `NODE_ENV=development`.

Splitting `/health` from `/ready` is deliberate. A liveness probe that checks
the database restarts every replica during a database outage, converting a
degraded service into a dead one.

---

## Design notes

- Write endpoints have no authentication. They exist for the scraper, which
  runs inside the cluster; the NetworkPolicy limits who can reach the API and
  CORS is off by default. An Internet-facing deployment should add
  authentication at the ingress controller before exposing `/api`.
- No RRULE expansion. Recurring ICS rules are surfaced as an `rrule` field
  and the event is emitted once at `DTSTART`; correct expansion needs a full
  timezone database.
- ICS floating and TZID-qualified times are interpreted as UTC and flagged
  `timePrecision: "assumed-utc"`. This is deterministic and host-independent,
  unlike `new Date("20260924T140000")`, and the deduplicator's time tolerance
  absorbs the residual offset.
- Recall is traded for precision on purpose. A wrongly merged pair destroys
  information; a wrongly split pair only shows a duplicate row. That is why
  the review band exists and why merges never overwrite populated fields.
- The blocking candidate set grows with event density on a given day, so
  ingest cost per listing rises as the collection fills. Tightening the
  blocking key would be the next step if that became a problem.

---

## Tech stack

Node.js 22, Express 5, MongoDB 8 (driver v7), React 19, Vite 7, Vitest 3,
k6, Docker, Kubernetes, nginx.
