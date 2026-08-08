#!/usr/bin/env node
"use strict";

/**
 * Measure duplicate elimination on REAL, GENUINELY OVERLAPPING sources.
 *
 *   node scripts/overlap-experiment.js --base campus.json --overlay career.json
 *
 * Why this script exists
 * ----------------------
 * Running the full 106-source registry through the pipeline gives a duplicate
 * collapse rate of about 4%, which sounds terrible but is not a statement
 * about the deduplicator at all -- it is a statement about the corpus. Those
 * 106 sources are mostly 82 DIFFERENT universities, and Cornell does not list
 * Purdue's events. There is almost nothing to deduplicate.
 *
 * The interesting question is the conditional one: WHEN the same event is
 * published by two sources, how often is it caught? Campus master calendars
 * and their own career-office sub-feeds are exactly that situation -- the
 * career feed is a strict subset of the campus feed, re-rendered by a
 * different code path with different venue and organizer conventions.
 *
 * So: load the campus feeds, then load the career sub-feeds on top, and
 * measure what fraction of the overlay was absorbed rather than re-stored.
 * That is the honest analogue of a "eliminated N% of duplicate listings"
 * claim, and it is measured against real data rather than generated data.
 */

const fs = require("node:fs");

const { connect } = require("../src/db/client");
const { ingestOne } = require("../src/services/ingest");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base") args.base = argv[++i];
    else if (argv[i] === "--overlay") args.overlay = argv[++i];
    else if (argv[i] === "--json") args.json = true;
  }
  return args;
}

/** Ingest a list and tally outcomes. */
async function ingestAll(collection, listings) {
  const outcomes = { inserted: 0, updated: 0, merged: 0, failed: 0 };
  const startedAt = Date.now();
  for (const listing of listings) {
    try {
      const result = await ingestOne(collection, listing);
      outcomes[result.outcome]++;
    } catch {
      outcomes.failed++;
    }
  }
  return { outcomes, elapsedMs: Date.now() - startedAt };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.base || !args.overlay) {
    console.error("usage: overlap-experiment.js --base <campus.json> --overlay <career.json>");
    process.exit(2);
  }

  const base = JSON.parse(fs.readFileSync(args.base, "utf8"));
  const overlay = JSON.parse(fs.readFileSync(args.overlay, "utf8"));

  const connection = await connect();
  await connection.events.deleteMany({});

  const basePhase = await ingestAll(connection.events, base);
  const afterBase = await connection.events.countDocuments();

  const overlayPhase = await ingestAll(connection.events, overlay);
  const afterOverlay = await connection.events.countDocuments();

  const overlayIngested =
    overlayPhase.outcomes.inserted + overlayPhase.outcomes.updated + overlayPhase.outcomes.merged;
  const overlayAbsorbed = overlayPhase.outcomes.updated + overlayPhase.outcomes.merged;

  const report = {
    generatedBy: "apps/api/scripts/overlap-experiment.js",
    generatedAt: new Date().toISOString(),
    base: { file: args.base, listings: base.length, ...basePhase },
    overlay: { file: args.overlay, listings: overlay.length, ...overlayPhase },
    documentsAfterBase: afterBase,
    documentsAfterOverlay: afterOverlay,
    newDocumentsFromOverlay: afterOverlay - afterBase,
    // The headline: of the overlay listings, how many were recognized as
    // already-present rather than stored again?
    overlayAbsorptionRate:
      overlayIngested === 0 ? 0 : Number((overlayAbsorbed / overlayIngested).toFixed(4)),
    overlayAbsorbed,
    overlayIngested,
  };

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log("Real-source overlap experiment");
    console.log("==============================");
    console.log(`base    ${args.base}`);
    console.log(`        ${base.length} listings -> ${afterBase} documents`);
    console.log(`overlay ${args.overlay}`);
    console.log(`        ${overlay.length} listings`);
    console.log("");
    console.log(
      `overlay outcomes:  inserted=${overlayPhase.outcomes.inserted} updated=${overlayPhase.outcomes.updated} merged=${overlayPhase.outcomes.merged} failed=${overlayPhase.outcomes.failed}`
    );
    console.log(`documents after overlay: ${afterOverlay} (+${report.newDocumentsFromOverlay})`);
    console.log("");
    console.log(
      `DUPLICATE ELIMINATION ON OVERLAPPING SOURCES: ${(report.overlayAbsorptionRate * 100).toFixed(2)}%`
    );
    console.log(
      `  ${overlayAbsorbed} of ${overlayIngested} overlay listings were recognized as already present.`
    );
  }

  await connection.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
