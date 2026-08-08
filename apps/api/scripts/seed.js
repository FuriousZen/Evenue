#!/usr/bin/env node
"use strict";

/**
 * Seed MongoDB with events, then report the end-to-end dedup result.
 *
 *   node scripts/seed.js --count 12000
 *       Deterministic synthetic corpus with known ground truth. Reports
 *       pairwise clustering precision/recall for the WHOLE pipeline.
 *
 *   node scripts/seed.js --from harvest.json
 *       Real listings harvested by apps/scraper (`node scraper.js --dry-run
 *       --out harvest.json`). No ground truth available, so it reports the
 *       observed merge rate rather than precision/recall.
 *
 *   node scripts/seed.js --count 12000 --drop
 *       Drop the collection first.
 *
 * Env: MONGO_URI (or MONGO_HOST/MONGO_PORT/MONGO_USERNAME/MONGO_PASSWORD),
 *      DB_NAME.
 */

const fs = require("node:fs");

const { connect } = require("../src/db/client");
const { ingestOne } = require("../src/services/ingest");
const { generateCorpus, evaluateClustering } = require("../src/lib/corpus");

function parseArgs(argv) {
  const args = { count: 12_000, seed: 20260808, drop: false, batchLog: 2_000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--count") args.count = Number(argv[++i]);
    else if (argv[i] === "--seed") args.seed = Number(argv[++i]);
    else if (argv[i] === "--from") args.from = argv[++i];
    else if (argv[i] === "--drop") args.drop = true;
    else if (argv[i] === "--json") args.json = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const log = args.json ? () => {} : (...m) => console.log(...m);

  let listings;
  let corpusStats = null;

  if (args.from) {
    listings = JSON.parse(fs.readFileSync(args.from, "utf8"));
    if (!Array.isArray(listings)) throw new Error(`${args.from} must contain a JSON array`);
    log(`Loaded ${listings.length} real listings from ${args.from}`);
  } else {
    // `count` is the target LISTING count; the generator is parameterised by
    // distinct events, and the expected listings-per-event of this
    // distribution is ~1.68.
    const distinctEvents = Math.max(1, Math.round(args.count / 1.68));
    const corpus = generateCorpus({ seed: args.seed, distinctEvents });
    listings = corpus.listings;
    corpusStats = corpus.stats;
    log(
      `Generated ${listings.length} synthetic listings covering ${corpusStats.distinctEvents} distinct events (seed ${args.seed})`
    );
  }

  const connection = await connect();
  log(`Connected to "${connection.db.databaseName}"`);

  if (args.drop) {
    await connection.events.deleteMany({});
    log("Cleared existing events.");
  }

  const outcomes = { inserted: 0, updated: 0, merged: 0, failed: 0 };
  const assignments = [];
  const startedAt = Date.now();

  for (let i = 0; i < listings.length; i++) {
    try {
      const result = await ingestOne(connection.events, listings[i]);
      outcomes[result.outcome]++;
      if (listings[i].truthGroup) {
        assignments.push({
          truthGroup: listings[i].truthGroup,
          clusterId: String(result.id),
        });
      }
    } catch {
      outcomes.failed++;
    }

    if ((i + 1) % args.batchLog === 0) {
      const rate = Math.round((i + 1) / ((Date.now() - startedAt) / 1000));
      log(`  ${i + 1}/${listings.length} ingested (${rate}/s)`);
    }
  }

  const elapsedMs = Date.now() - startedAt;
  const stored = await connection.events.countDocuments();
  const submitted = outcomes.inserted + outcomes.updated + outcomes.merged;
  const collapsed = outcomes.updated + outcomes.merged;

  const report = {
    generatedBy: "apps/api/scripts/seed.js",
    generatedAt: new Date().toISOString(),
    mode: args.from ? "real-harvest" : "synthetic",
    source: args.from ?? `synthetic seed=${args.seed}`,
    corpus: corpusStats,
    listingsSubmitted: listings.length,
    outcomes,
    documentsStored: stored,
    // What fraction of successfully-ingested listings were absorbed into an
    // existing document instead of creating a new one.
    duplicateCollapseRate:
      submitted === 0 ? 0 : Number((collapsed / submitted).toFixed(4)),
    elapsedMs,
    ingestRatePerSecond: Math.round(listings.length / (elapsedMs / 1000)),
  };

  if (assignments.length > 0) {
    report.pairwiseClustering = evaluateClustering(assignments);
  }

  if (corpusStats) {
    // The metric directly comparable to a "eliminated N% of duplicates"
    // claim: of the listings that were genuinely redundant, how many were
    // absorbed rather than stored again?
    const redundant = corpusStats.listings - corpusStats.distinctEvents;
    report.duplicateListingsEliminated =
      redundant === 0 ? 0 : Number((collapsed / redundant).toFixed(4));
    report.redundantListings = redundant;
    // Over-splitting: true events that ended up in more than one document.
    report.excessDocuments = stored - corpusStats.distinctEvents;
  }

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log("");
    console.log("Seed complete");
    console.log("=============");
    console.log(`mode                    ${report.mode}`);
    console.log(`listings submitted      ${report.listingsSubmitted}`);
    console.log(
      `outcomes                inserted=${outcomes.inserted} updated=${outcomes.updated} merged=${outcomes.merged} failed=${outcomes.failed}`
    );
    console.log(`documents stored        ${report.documentsStored}`);
    console.log(
      `duplicate collapse rate ${(report.duplicateCollapseRate * 100).toFixed(2)}%  (${collapsed}/${submitted} listings absorbed)`
    );
    console.log(
      `throughput              ${report.ingestRatePerSecond} listings/s over ${(elapsedMs / 1000).toFixed(1)}s`
    );

    if (report.duplicateListingsEliminated !== undefined) {
      console.log(
        `duplicates eliminated   ${(report.duplicateListingsEliminated * 100).toFixed(2)}%  (${collapsed}/${report.redundantListings} redundant listings absorbed)`
      );
      console.log(
        `excess documents        ${report.excessDocuments}  (stored ${stored} vs ${corpusStats.distinctEvents} true events)`
      );
    }

    if (report.pairwiseClustering) {
      const p = report.pairwiseClustering;
      console.log("");
      console.log("End-to-end pairwise clustering vs known ground truth:");
      console.log(`  precision             ${(p.precision * 100).toFixed(2)}%`);
      console.log(`  recall                ${(p.recall * 100).toFixed(2)}%`);
      console.log(`  F1                    ${p.f1.toFixed(4)}`);
      console.log(`  true pairs            ${p.truePairs}`);
      console.log(`  predicted pairs       ${p.predictedPairs}`);
      console.log(`  tp/fp/fn              ${p.tp}/${p.fp}/${p.fn}`);
    }
  }

  await connection.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
