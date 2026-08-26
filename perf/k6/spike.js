import { sleep } from "k6";
import { browseIteration, assertSeeded, BASE_URL } from "./lib/workload.js";

/**
 * SPIKE test: does the API survive a sudden surge to peak concurrency?
 *
 * Shape: a short warm plateau, then a hard ramp to PEAK_VUS in 30 seconds,
 * hold, then drop back. The interesting question is not the steady-state
 * number but whether latency recovers after the surge or the process stays
 * degraded.
 *
 * Run:
 *   k6 run perf/k6/spike.js
 *   PEAK_VUS=500 BASE_URL=http://127.0.0.1:3000 k6 run perf/k6/spike.js
 *
 * The thresholds below are the RESUME's claims stated as pass/fail criteria,
 * deliberately: if the run does not meet them, k6 exits non-zero and the
 * claim is falsified rather than quietly rounded.
 */

const PEAK_VUS = Number(__ENV.PEAK_VUS || 500);
const MIN_DOCUMENTS = Number(__ENV.MIN_DOCUMENTS || 10000);

export const options = {
  scenarios: {
    spike: {
      executor: "ramping-vus",
      startVUs: 0,
      gracefulRampDown: "10s",
      stages: [
        { duration: "20s", target: Math.round(PEAK_VUS * 0.1) }, // warm
        { duration: "30s", target: PEAK_VUS },                   // spike
        { duration: "60s", target: PEAK_VUS },                   // hold at peak
        { duration: "20s", target: Math.round(PEAK_VUS * 0.1) }, // recover
        { duration: "20s", target: 0 },
      ],
    },
  },
  thresholds: {
    // Fail the run if the 95th percentile crosses 200 ms or more than 1% of
    // requests fail; both are design targets, not observations.
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<200"],
    evenue_request_errors: ["rate<0.01"],
    // Per-endpoint, so a fast listing endpoint cannot mask a slow search.
    evenue_list_latency: ["p(95)<200"],
    evenue_search_latency: ["p(95)<300"],
  },
  summaryTrendStats: ["min", "avg", "med", "p(90)", "p(95)", "p(99)", "max"],
  discardResponseBodies: false,
};

export function setup() {
  const info = assertSeeded(MIN_DOCUMENTS);
  console.log(`Spike test against ${BASE_URL} with ${info.documentCount} documents, peak ${PEAK_VUS} VUs`);
  return info;
}

export default function () {
  browseIteration();
  // A small think time keeps VU count meaningful as "concurrent users"
  // rather than "concurrent request generators hammering in a tight loop".
  sleep(Math.random() * 0.6 + 0.2);
}
