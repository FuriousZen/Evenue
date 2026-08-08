import { sleep } from "k6";
import { browseIteration, assertSeeded, BASE_URL } from "./lib/workload.js";

/**
 * SOAK test: does the API hold steady under sustained load?
 *
 * The spike test answers "does it survive a surge". This answers a different
 * question: does throughput or latency DRIFT over time -- a leak, an
 * unbounded cache, connection-pool exhaustion, a growing GC pause. Those
 * never show up in a 60-second run.
 *
 * Run:
 *   k6 run perf/k6/soak.js
 *   SOAK_VUS=500 SOAK_DURATION=30m k6 run perf/k6/soak.js
 *
 * The committed result was produced with a shortened duration (see
 * perf/results/) because the run happened inside a CI-style container; the
 * duration used is recorded in the result file rather than assumed.
 */

const SOAK_VUS = Number(__ENV.SOAK_VUS || 300);
const SOAK_DURATION = __ENV.SOAK_DURATION || "5m";
const MIN_DOCUMENTS = Number(__ENV.MIN_DOCUMENTS || 10000);

export const options = {
  scenarios: {
    soak: {
      executor: "ramping-vus",
      startVUs: 0,
      gracefulRampDown: "15s",
      stages: [
        { duration: "30s", target: SOAK_VUS },   // ramp in
        { duration: SOAK_DURATION, target: SOAK_VUS }, // sustain
        { duration: "20s", target: 0 },          // ramp out
      ],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<200"],
    evenue_request_errors: ["rate<0.01"],
    evenue_list_latency: ["p(95)<200"],
    evenue_search_latency: ["p(95)<300"],
  },
  summaryTrendStats: ["min", "avg", "med", "p(90)", "p(95)", "p(99)", "max"],
};

export function setup() {
  const info = assertSeeded(MIN_DOCUMENTS);
  console.log(
    `Soak test against ${BASE_URL} with ${info.documentCount} documents, ${SOAK_VUS} VUs for ${SOAK_DURATION}`
  );
  return info;
}

export default function () {
  browseIteration();
  sleep(Math.random() * 0.6 + 0.2);
}
