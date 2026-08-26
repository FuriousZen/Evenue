import http from "k6/http";
import { check } from "k6";
import { Trend, Rate, Counter } from "k6/metrics";

/**
 * Shared workload definition for the Evenue k6 scenarios.
 *
 * Both the spike and soak scripts drive the SAME request mix, so their
 * latency figures are directly comparable. If one scenario used a cheaper mix than
 * the other, comparing them would be meaningless.
 */

export const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:3000";

/** Per-endpoint latency, so a slow shape cannot hide inside the aggregate. */
export const listLatency = new Trend("evenue_list_latency", true);
export const searchLatency = new Trend("evenue_search_latency", true);
export const filterLatency = new Trend("evenue_filter_latency", true);
export const metaLatency = new Trend("evenue_meta_latency", true);

export const emptyResponses = new Counter("evenue_empty_responses");
export const requestErrors = new Rate("evenue_request_errors");

/**
 * Search terms drawn from the vocabulary that actually exists in the seeded
 * corpus. Querying for strings that match nothing would measure the cost of
 * an empty result set, which is not what a user experiences.
 */
const SEARCH_TERMS = [
  "career fair", "workshop", "seminar", "information session", "research",
  "student", "graduate", "alumni", "networking", "concert", "lecture",
  "internship", "engineering", "leadership", "wellness",
];

/**
 * Registry tags. The scraper stamps every event with its source's registry
 * tags and the synthetic corpus carries the same set, so each of these
 * matches documents; see the corpus unit test that checks exactly that.
 */
const TAGS = ["career", "job-fair", "student-org", "campus", "academic"];
const RANGES = ["7", "30", "90", "all"];

/** @param {any[]} arr */
function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Record a response against a Trend and the shared error rate.
 * @param {import('k6/http').Response} res
 * @param {Trend} trend
 * @param {string} name
 */
function record(res, trend, name) {
  trend.add(res.timings.duration);
  const ok = check(res, {
    [`${name}: status 200`]: (r) => r.status === 200,
    [`${name}: body is json`]: (r) => (r.headers["Content-Type"] || "").includes("application/json"),
  });
  requestErrors.add(!ok);
  return ok;
}

/**
 * One virtual-user iteration: a realistic mix weighted toward browsing.
 *
 * 55% plain listing, 25% search, 15% filtered listing, 5% metadata:
 * roughly what a dashboard produces, where most interactions are paging
 * through upcoming events rather than typing queries.
 */
export function browseIteration() {
  const roll = Math.random();

  if (roll < 0.55) {
    const res = http.get(
      `${BASE_URL}/events?range=${pick(RANGES)}&limit=50`,
      { tags: { endpoint: "list" } }
    );
    if (record(res, listLatency, "list")) {
      const body = res.json();
      if (!body || body.count === 0) emptyResponses.add(1);
    }
    return;
  }

  if (roll < 0.8) {
    const term = encodeURIComponent(pick(SEARCH_TERMS));
    const res = http.get(
      `${BASE_URL}/events?q=${term}&range=all&limit=50`,
      { tags: { endpoint: "search" } }
    );
    if (record(res, searchLatency, "search")) {
      const body = res.json();
      if (!body || body.count === 0) emptyResponses.add(1);
    }
    return;
  }

  if (roll < 0.95) {
    const res = http.get(
      `${BASE_URL}/events?tag=${encodeURIComponent(pick(TAGS))}&range=all&limit=50&skip=${Math.floor(Math.random() * 100)}`,
      { tags: { endpoint: "filter" } }
    );
    record(res, filterLatency, "filter");
    return;
  }

  const res = http.get(`${BASE_URL}/meta`, { tags: { endpoint: "meta" } });
  record(res, metaLatency, "meta");
}

/**
 * Fail fast if the target is not actually serving the seeded corpus. Running
 * a load test against an empty database produces excellent, meaningless
 * numbers.
 *
 * @param {number} minDocuments
 * @returns {{documentCount: number}}
 */
export function assertSeeded(minDocuments) {
  const health = http.get(`${BASE_URL}/health`);
  if (health.status !== 200) {
    throw new Error(`API not healthy at ${BASE_URL}: status ${health.status}`);
  }

  const meta = http.get(`${BASE_URL}/meta`);
  if (meta.status !== 200) {
    throw new Error(`GET /meta failed: status ${meta.status}`);
  }
  const documentCount = meta.json("totalEvents");
  if (documentCount < minDocuments) {
    throw new Error(
      `target has ${documentCount} events, need at least ${minDocuments}. ` +
        `Seed first: node apps/api/scripts/seed.js --count 12000`
    );
  }
  return { documentCount };
}
