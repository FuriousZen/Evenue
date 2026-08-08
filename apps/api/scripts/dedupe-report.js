#!/usr/bin/env node
"use strict";

/**
 * Measure fuzzy-dedup quality against the labelled fixture corpus.
 *
 *   npm run dedupe:report            # human-readable table
 *   npm run dedupe:report -- --json  # machine-readable, for committing results
 *
 * Every number the README quotes about dedup precision/recall comes from this
 * script. It is deterministic: no clock, no randomness, no network.
 */

const fs = require("node:fs");
const path = require("node:path");

const { DEDUPE_CONFIG } = require("../src/dedupe/config");
const {
  evaluate,
  sweepThreshold,
  byCategory,
} = require("../src/dedupe/evaluate");

const FIXTURE = path.join(__dirname, "..", "test", "fixtures", "duplicate-pairs.json");

function pct(x) {
  return `${(x * 100).toFixed(2)}%`;
}

function main() {
  const asJson = process.argv.includes("--json");
  const corpus = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const pairs = corpus.pairs;

  const positives = pairs.filter((p) => p.duplicate).length;
  const negatives = pairs.length - positives;

  const result = evaluate(pairs);
  const sweep = sweepThreshold(pairs, { from: 0.5, to: 0.98, step: 0.01 });
  const categories = byCategory(pairs);

  // Best-F1 threshold, ties broken toward the higher (more precise) threshold.
  const bestF1 = sweep.reduce((best, row) =>
    row.matrix.f1 > best.matrix.f1 ? row : best
  );
  // Highest threshold that still achieves perfect precision.
  const perfectPrecision = sweep.filter((r) => r.matrix.precision === 1 && r.matrix.tp > 0);
  const maxRecallAtFullPrecision =
    perfectPrecision.length === 0
      ? null
      : perfectPrecision.reduce((best, row) =>
          row.matrix.recall > best.matrix.recall ? row : best
        );

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          generatedBy: "apps/api/scripts/dedupe-report.js",
          fixture: "apps/api/test/fixtures/duplicate-pairs.json",
          corpus: { pairs: pairs.length, positives, negatives },
          config: DEDUPE_CONFIG,
          atConfiguredThreshold: result.matrix,
          bestF1,
          maxRecallAtFullPrecision,
          byCategory: categories,
          falsePositives: result.errors.falsePositives.map((e) => ({
            id: e.id,
            score: e.score,
          })),
          falseNegatives: result.errors.falseNegatives.map((e) => ({
            id: e.id,
            score: e.score,
            gatesFailed: e.gatesFailed,
          })),
          sweep: sweep.map((s) => ({
            threshold: s.threshold,
            precision: Number(s.matrix.precision.toFixed(4)),
            recall: Number(s.matrix.recall.toFixed(4)),
            f1: Number(s.matrix.f1.toFixed(4)),
          })),
        },
        null,
        2
      )}\n`
    );
    return;
  }

  const m = result.matrix;
  console.log("Evenue fuzzy-dedup evaluation");
  console.log("=============================");
  console.log(`fixture           apps/api/test/fixtures/duplicate-pairs.json`);
  console.log(`labelled pairs    ${pairs.length}  (${positives} duplicate / ${negatives} distinct)`);
  console.log(`matchThreshold    ${DEDUPE_CONFIG.matchThreshold}`);
  console.log(`reviewThreshold   ${DEDUPE_CONFIG.reviewThreshold}`);
  console.log("");
  console.log("At the configured threshold (what the API actually does):");
  console.log(`  precision       ${pct(m.precision)}   (${m.tp} / ${m.tp + m.fp})`);
  console.log(`  recall          ${pct(m.recall)}   (${m.tp} / ${m.tp + m.fn})`);
  console.log(`  F1              ${m.f1.toFixed(4)}`);
  console.log(`  accuracy        ${pct(m.accuracy)}`);
  console.log(`  confusion       tp=${m.tp} fp=${m.fp} tn=${m.tn} fn=${m.fn}`);
  console.log("");

  console.log("Threshold sweep (precision / recall / F1):");
  for (const row of sweep) {
    if (Math.round(row.threshold * 100) % 2 !== 0) continue; // print every 0.02
    const r = row.matrix;
    console.log(
      `  t=${row.threshold.toFixed(2)}  P=${r.precision.toFixed(3)}  R=${r.recall.toFixed(3)}  F1=${r.f1.toFixed(3)}   tp=${String(r.tp).padStart(2)} fp=${String(r.fp).padStart(2)} fn=${String(r.fn).padStart(2)}`
    );
  }
  console.log("");
  console.log(
    `Best F1 at t=${bestF1.threshold.toFixed(2)}: P=${bestF1.matrix.precision.toFixed(3)} R=${bestF1.matrix.recall.toFixed(3)} F1=${bestF1.matrix.f1.toFixed(3)}`
  );
  if (maxRecallAtFullPrecision) {
    console.log(
      `Max recall at 100% precision: t=${maxRecallAtFullPrecision.threshold.toFixed(2)} R=${maxRecallAtFullPrecision.matrix.recall.toFixed(3)}`
    );
  } else {
    console.log("Max recall at 100% precision: no threshold achieves perfect precision");
  }
  console.log("");

  console.log("Per-category (at configured threshold):");
  for (const [name, c] of Object.entries(categories)) {
    console.log(
      `  ${name.padEnd(20)} n=${String(c.total).padStart(3)}  P=${c.precision.toFixed(3)} R=${c.recall.toFixed(3)}  tp=${c.tp} fp=${c.fp} fn=${c.fn}`
    );
  }
  console.log("");

  if (result.errors.falsePositives.length) {
    console.log("False positives (predicted duplicate, labelled distinct):");
    for (const e of result.errors.falsePositives) {
      console.log(`  ${e.id.padEnd(28)} score=${e.score.toFixed(4)} title=${e.components.title.toFixed(3)} time=${fmt(e.components.time)} loc=${fmt(e.components.location)} org=${fmt(e.components.org)}`);
    }
    console.log("");
  }
  if (result.errors.falseNegatives.length) {
    console.log("False negatives (labelled duplicate, not merged):");
    for (const e of result.errors.falseNegatives) {
      console.log(`  ${e.id.padEnd(28)} score=${e.score.toFixed(4)} gates=${e.gatesFailed.join(",") || "-"} title=${e.components.title.toFixed(3)} time=${fmt(e.components.time)} loc=${fmt(e.components.location)} org=${fmt(e.components.org)}`);
    }
    console.log("");
  }
}

function fmt(v) {
  return v === null || v === undefined ? " n/a " : v.toFixed(3);
}

main();
