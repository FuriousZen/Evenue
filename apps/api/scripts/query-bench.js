#!/usr/bin/env node
"use strict";

/**
 * Measure real query latency and verify index usage with explain().
 *
 *   node scripts/query-bench.js                 # human-readable
 *   node scripts/query-bench.js --json          # machine-readable
 *   node scripts/query-bench.js --iterations 400
 *
 * Reports, per query shape:
 *   - median, 95th and 99th percentile latency measured in-process over N
 *     repetitions
 *   - the winning plan stage (IXSCAN vs COLLSCAN) and the index name
 *   - totalKeysExamined / totalDocsExamined / nReturned
 *
 * The latency here is DATABASE latency, not end-to-end HTTP latency. It is
 * the right number for answering "is this query indexed and fast", and the
 * wrong number for answering "what does a user experience"; for that, run
 * the k6 scenarios, which go over HTTP through the real Express stack.
 */

const { connect } = require("../src/db/client");
const { search, buildFilter, buildSort, buildProjection, parseParams } = require("../src/services/query");
const { EVENT_INDEXES } = require("../src/db/indexes");

/** The query shapes the dashboard actually issues. */
const QUERY_SHAPES = [
  { name: "upcoming-30d", params: { range: "30", limit: "50" } },
  { name: "upcoming-7d", params: { range: "7", limit: "50" } },
  { name: "all-time-paged", params: { range: "all", limit: "50", skip: "200" } },
  { name: "filter-by-source", params: { range: "all", limit: "50", sourceName: "__SOURCE__" } },
  { name: "filter-by-tag", params: { range: "all", limit: "50", tag: "__TAG__" } },
  { name: "text-search", params: { range: "all", limit: "50", q: "career fair" } },
  { name: "text-search-relevance", params: { range: "all", limit: "50", q: "career fair", sort: "relevance" } },
  { name: "text-search-windowed", params: { range: "30", limit: "50", q: "workshop" } },
  { name: "source-plus-window", params: { range: "30", limit: "50", sourceName: "__SOURCE__" } },
];

function parseArgs(argv) {
  const args = { iterations: 200, warmup: 20 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--iterations") args.iterations = Number(argv[++i]);
    else if (argv[i] === "--warmup") args.warmup = Number(argv[++i]);
    else if (argv[i] === "--json") args.json = true;
  }
  return args;
}

/** @param {number[]} values @param {number} q */
function percentile(values, q) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  // Nearest-rank, which is what k6 and most load tools report.
  const rank = Math.ceil((q / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/**
 * Pull the winning plan out of an explain result.
 *
 * MongoDB 5.1+ may execute a query with the slot-based engine, which nests
 * the real plan under `winningPlan.queryPlan` instead of putting `stage` at
 * the top. Code that reads `winningPlan.stage` gets `undefined` on those
 * plans, so both shapes are handled.
 *
 * @param {object} explain
 * @returns {{stage: string|null, indexName: string|null, engine: string}}
 */
function summarizePlan(explain) {
  const winning = explain?.queryPlanner?.winningPlan ?? {};
  const engine = winning.queryPlan ? "slot-based" : "classic";
  const plan = winning.queryPlan ?? winning;

  // Walk the stage tree to the first IXSCAN / COLLSCAN / TEXT_MATCH.
  const stack = [plan];
  let stage = plan.stage ?? null;
  let indexName = null;

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node.indexName && !indexName) indexName = node.indexName;
    if (node.indexPrefix && !indexName) indexName = "text index";
    if (["IXSCAN", "COLLSCAN", "TEXT_MATCH", "IDHACK"].includes(node.stage)) {
      if (stage === plan.stage || stage === null) stage = node.stage;
      if (node.stage === "COLLSCAN") stage = "COLLSCAN";
    }
    for (const key of ["inputStage", "inputStages", "child", "children", "shards"]) {
      const next = node[key];
      if (Array.isArray(next)) stack.push(...next);
      else if (next) stack.push(next);
    }
  }

  return { stage, indexName, engine };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const connection = await connect({ createIndexes: false });
  const events = connection.events;

  const documentCount = await events.countDocuments();
  const indexes = await events.indexes();
  const indexNames = indexes.map((i) => i.name);

  const missingIndexes = EVENT_INDEXES.filter((i) => !indexNames.includes(i.name)).map(
    (i) => i.name
  );

  // Pick real filter values from the data so the benchmark is not measuring
  // the cost of a filter that matches nothing.
  const [sampleSource] = await events.distinct("sourceName");
  const [sampleTag] = await events.distinct("tags");

  const shapes = QUERY_SHAPES.map((shape) => ({
    ...shape,
    params: Object.fromEntries(
      Object.entries(shape.params).map(([k, v]) => [
        k,
        v === "__SOURCE__" ? (sampleSource ?? "") : v === "__TAG__" ? (sampleTag ?? "") : v,
      ])
    ),
  }));

  const results = [];

  for (const shape of shapes) {
    // Warm up so the first measurement is not paying for plan-cache misses
    // and cold WiredTiger pages.
    for (let i = 0; i < args.warmup; i++) await search(events, shape.params);

    const samples = [];
    for (let i = 0; i < args.iterations; i++) {
      const startedAt = process.hrtime.bigint();
      await search(events, shape.params);
      samples.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
    }

    const params = parseParams(shape.params);
    const explain = await events
      .find(buildFilter(params), { projection: buildProjection(params) })
      .sort(buildSort(params))
      .skip(params.skip)
      .limit(params.limit)
      .explain("executionStats");

    const plan = summarizePlan(explain);
    const stats = explain.executionStats ?? {};

    results.push({
      shape: shape.name,
      params: shape.params,
      p50: Number(percentile(samples, 50).toFixed(3)),
      p95: Number(percentile(samples, 95).toFixed(3)),
      p99: Number(percentile(samples, 99).toFixed(3)),
      max: Number(Math.max(...samples).toFixed(3)),
      mean: Number((samples.reduce((s, v) => s + v, 0) / samples.length).toFixed(3)),
      plan: plan.stage,
      index: plan.indexName,
      engine: plan.engine,
      nReturned: stats.nReturned ?? null,
      totalKeysExamined: stats.totalKeysExamined ?? null,
      totalDocsExamined: stats.totalDocsExamined ?? null,
      serverExecutionTimeMillis: stats.executionTimeMillis ?? null,
    });
  }

  const report = {
    generatedBy: "apps/api/scripts/query-bench.js",
    generatedAt: new Date().toISOString(),
    database: connection.db.databaseName,
    documentCount,
    iterationsPerShape: args.iterations,
    missingIndexes,
    mongodVersion: (await connection.db.admin().command({ buildInfo: 1 })).version,
    node: process.version,
    results,
    worstP95: Math.max(...results.map((r) => r.p95)),
    collscans: results.filter((r) => r.plan === "COLLSCAN").map((r) => r.shape),
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log("Evenue query benchmark");
    console.log("======================");
    console.log(`database        ${report.database}`);
    console.log(`documents       ${documentCount}`);
    console.log(`mongod          ${report.mongodVersion}   node ${report.node}`);
    console.log(`iterations      ${args.iterations} per shape (after ${args.warmup} warmup)`);
    if (missingIndexes.length > 0) {
      console.log(`MISSING INDEXES ${missingIndexes.join(", ")}`);
    }
    console.log("");
    console.log(
      "shape".padEnd(24) +
        "p50".padStart(8) +
        "p95".padStart(8) +
        "p99".padStart(8) +
        "  plan".padEnd(12) +
        "  index".padEnd(24) +
        "keys".padStart(8) +
        "docs".padStart(8)
    );
    for (const r of report.results) {
      console.log(
        r.shape.padEnd(24) +
          r.p50.toFixed(2).padStart(8) +
          r.p95.toFixed(2).padStart(8) +
          r.p99.toFixed(2).padStart(8) +
          `  ${r.plan ?? "?"}`.padEnd(12) +
          `  ${r.index ?? "-"}`.padEnd(24) +
          String(r.totalKeysExamined ?? "-").padStart(8) +
          String(r.totalDocsExamined ?? "-").padStart(8)
      );
    }
    console.log("");
    console.log(`worst p95 across all shapes: ${report.worstP95.toFixed(2)} ms`);
    console.log(
      report.collscans.length === 0
        ? "no collection scans: every query shape is index-served"
        : `COLLECTION SCANS in: ${report.collscans.join(", ")}`
    );
  }

  await connection.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
