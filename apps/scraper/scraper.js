#!/usr/bin/env node
"use strict";

/**
 * Evenue scraper entry point. See USAGE below for the flags and environment.
 */

const fs = require("node:fs");
const axios = require("axios");
require("dotenv").config();

const { selectSources, enabledSources, deadSources } = require("./src/registry");
const { createFetcher } = require("./src/fetcher");
const { harvestAll, publishEvents } = require("./src/pipeline");

const USAGE = `Evenue scraper

  node scraper.js                          # every enabled source
  node scraper.js --tag career             # only career/job-fair feeds
  node scraper.js --adapter ics
  node scraper.js --source localist-vcu
  node scraper.js --region VA
  node scraper.js --limit 5                # first N matching sources
  node scraper.js --dry-run                # harvest but do not POST
  node scraper.js --out events.json        # also write harvested events

--tag, --adapter, --source and --region may be repeated.

Environment:
  API_BASE            default http://localhost:3000
  SCRAPE_WINDOW_DAYS  default 90
  SCRAPE_CONCURRENCY  default 6
  SCRAPE_BATCH_SIZE   default 200
  SCRAPE_MAX_PAGES    default 5   (pages per paginated source)
  SCRAPE_MAX_EVENTS_PER_SOURCE default 500
  HTTP_TIMEOUT_MS     default 20000
  HTTP_MIN_HOST_MS    default 1000 (per-host politeness gap)
`;

/** Accumulate a repeatable CLI flag into an array. */
function push(args, key, value) {
  if (value === undefined) return;
  if (!args[key]) args[key] = [];
  args[key].push(value);
}

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // --tag/--adapter/--source/--region are repeatable and accumulate, so a
    // whole overlapping family of feeds can be harvested in one run.
    if (arg === "--tag") push(args, "tag", argv[++i]);
    else if (arg === "--adapter") push(args, "adapter", argv[++i]);
    else if (arg === "--source") push(args, "id", argv[++i]);
    else if (arg === "--region") push(args, "region", argv[++i]);
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--out") args.out = argv[++i];
    else if (arg === "--limit") args.limit = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") args.help = true;
  }
  return args;
}

function intEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const apiBase = process.env.API_BASE || "http://localhost:3000";
  const windowDays = intEnv("SCRAPE_WINDOW_DAYS", 90);
  const concurrency = intEnv("SCRAPE_CONCURRENCY", 6);
  const batchSize = intEnv("SCRAPE_BATCH_SIZE", 200);
  const maxPages = intEnv("SCRAPE_MAX_PAGES", 5);
  const maxEventsPerSource = intEnv("SCRAPE_MAX_EVENTS_PER_SOURCE", 500);

  let sources = selectSources({
    tag: args.tag,
    adapter: args.adapter,
    id: args.id,
    region: args.region,
  });
  if (args.limit) sources = sources.slice(0, args.limit);

  if (sources.length === 0) {
    console.error("No sources matched the given filters.");
    console.error(
      `Registry has ${enabledSources().length} enabled and ${deadSources().length} disabled sources.`
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `Evenue scraper: ${sources.length} source(s), window ${windowDays}d, concurrency ${concurrency}`
  );
  console.log(`API base: ${apiBase}${args.dryRun ? "  (DRY RUN - nothing will be posted)" : ""}`);

  const fetcher = createFetcher({
    timeoutMs: intEnv("HTTP_TIMEOUT_MS", 20_000),
    minHostIntervalMs: intEnv("HTTP_MIN_HOST_MS", 1_000),
  });

  const startedAt = Date.now();
  const { results, events, summary } = await harvestAll(sources, fetcher, {
    concurrency,
    windowDays,
    maxPages,
    maxEventsPerSource,
    onProgress: (r) => {
      const status = r.ok ? "ok  " : "FAIL";
      const detail = r.ok
        ? `${String(r.validCount).padStart(4)} events (${r.rawCount} raw)${r.truncated ? "  TRUNCATED" : ""}`
        : `${r.error?.code ?? ""} ${r.error?.message ?? ""}`.trim();
      console.log(`  ${status} ${r.sourceId.padEnd(34)} ${detail}`);
    },
  });

  const harvestMs = Date.now() - startedAt;
  console.log("");
  console.log(
    `Harvested ${summary.eventsHarvested} valid events from ${summary.sourcesSucceeded}/${summary.sourcesAttempted} sources in ${(harvestMs / 1000).toFixed(1)}s`
  );

  const rejectionTotals = {};
  for (const r of results) {
    for (const [reason, count] of Object.entries(r.rejected ?? {})) {
      rejectionTotals[reason] = (rejectionTotals[reason] ?? 0) + count;
    }
  }
  if (Object.keys(rejectionTotals).length > 0) {
    console.log(
      `Rejected during validation: ${Object.entries(rejectionTotals).map(([k, v]) => `${k}=${v}`).join(", ")}`
    );
  }
  const truncated = results.filter((r) => r.truncated).map((r) => r.sourceId);
  if (truncated.length > 0) {
    console.log(
      `TRUNCATED at maxEventsPerSource=${maxEventsPerSource} (raise SCRAPE_MAX_EVENTS_PER_SOURCE): ${truncated.join(", ")}`
    );
  }
  if (summary.sourcesFailed > 0) {
    console.log(`Failed sources (${summary.sourcesFailed}):`);
    for (const f of summary.failures) {
      console.log(`  - ${f.sourceId}: ${f.status ?? f.code ?? "error"} ${f.message}`);
    }
  }

  if (args.out) {
    fs.writeFileSync(args.out, `${JSON.stringify(events, null, 2)}\n`);
    console.log(`Wrote ${events.length} events to ${args.out}`);
  }

  if (args.dryRun) {
    console.log("Dry run: skipping publish.");
    return;
  }

  const publishStart = Date.now();
  const stats = await publishEvents(events, {
    apiBase,
    batchSize,
    post: (url, body) => axios.post(url, body, { timeout: 120_000 }),
  });
  const publishMs = Date.now() - publishStart;

  console.log("");
  console.log(
    `Published ${stats.sent} events in ${stats.batches} batches in ${(publishMs / 1000).toFixed(1)}s`
  );
  console.log(
    `  inserted=${stats.inserted}  merged-as-duplicate=${stats.merged}  failed=${stats.failed}`
  );
  if (stats.sent > 0) {
    const rate = ((stats.merged / stats.sent) * 100).toFixed(1);
    console.log(`  duplicate merge rate: ${rate}% of submitted listings`);
  }
  for (const error of stats.errors) {
    console.error(`  batch@${error.batchStart} failed: ${error.status ?? ""} ${error.message}`);
  }

  if (stats.errors.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Fatal:", error?.message ?? error);
  process.exit(1);
});
