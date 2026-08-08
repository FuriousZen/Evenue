import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import { startTestMongo } from "../helpers/mongo.js";

const require = createRequire(import.meta.url);
const { generateCorpus, evaluateClustering } = require("../../src/lib/corpus.js");
const { ingestOne } = require("../../src/services/ingest.js");

/**
 * End-to-end deduplication regression test.
 *
 * This is the guard on the headline numbers in the README. It runs a
 * deterministic corpus with KNOWN ground truth through the real ingestion
 * pipeline against a real mongod -- blocking included -- and asserts that
 * quality has not regressed.
 *
 * It matters that this measures the whole pipeline rather than just the
 * scorer: a duplicate the blocking stage never offers as a candidate is lost
 * just as surely as one the scorer rejects, and a scorer-only test would
 * never notice a broken blocking key.
 *
 * The corpus here is smaller than the 12,212-listing one used for the README
 * figures, so the numbers differ slightly; the assertions are floors, not
 * equalities.
 */

let ctx;
let outcome;

beforeAll(async () => {
  ctx = await startTestMongo();

  const { listings, stats } = generateCorpus({ seed: 20260808, distinctEvents: 1200 });

  const counts = { inserted: 0, updated: 0, merged: 0, failed: 0 };
  const assignments = [];

  for (const listing of listings) {
    try {
      const result = await ingestOne(ctx.events, listing);
      counts[result.outcome]++;
      assignments.push({ truthGroup: listing.truthGroup, clusterId: String(result.id) });
    } catch {
      counts.failed++;
    }
  }

  const stored = await ctx.events.countDocuments();
  const absorbed = counts.updated + counts.merged;
  const redundant = stats.listings - stats.distinctEvents;

  outcome = {
    stats,
    counts,
    stored,
    absorbed,
    redundant,
    eliminationRate: absorbed / redundant,
    clustering: evaluateClustering(assignments),
  };
}, 600_000);

afterAll(async () => {
  await ctx?.cleanup();
});

describe("end-to-end deduplication against known ground truth", () => {
  it("ingests every listing without failures", () => {
    expect(outcome.counts.failed).toBe(0);
    expect(outcome.counts.inserted + outcome.absorbed).toBe(outcome.stats.listings);
  });

  it("stores far fewer documents than listings submitted", () => {
    expect(outcome.stored).toBeLessThan(outcome.stats.listings);
    expect(outcome.stored).toBe(outcome.counts.inserted);
  });

  it("eliminates at least 90% of redundant listings", () => {
    // README quotes 95.86% on the larger corpus. Floor set below that so a
    // genuine improvement never fails the build, but a regression does.
    expect(outcome.eliminationRate).toBeGreaterThanOrEqual(0.9);
  });

  it("keeps pairwise precision above 99%", () => {
    // Precision is the metric that must not slip: a wrongly merged pair
    // destroys information, whereas a wrongly split pair only shows a
    // duplicate row.
    expect(outcome.clustering.precision).toBeGreaterThanOrEqual(0.99);
  });

  it("keeps pairwise recall above 88%", () => {
    expect(outcome.clustering.recall).toBeGreaterThanOrEqual(0.88);
  });

  it("keeps pairwise F1 above 0.93", () => {
    expect(outcome.clustering.f1).toBeGreaterThanOrEqual(0.93);
  });

  it("does not over-merge distinct events into mega-clusters", () => {
    // A pathological matcher that merged everything would score 100%
    // elimination, so bound the collapse from the other side too.
    expect(outcome.stored).toBeGreaterThanOrEqual(outcome.stats.distinctEvents * 0.95);
  });

  it("reports provenance for every merged document", async () => {
    const merged = await ctx.events.find({ duplicateCount: { $gt: 0 } }).limit(50).toArray();
    expect(merged.length).toBeGreaterThan(0);
    for (const doc of merged) {
      expect(Array.isArray(doc.sources)).toBe(true);
      expect(doc.sources.length).toBeGreaterThanOrEqual(1);
      expect(doc.mergeLog.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("leaves the stats endpoint's arithmetic self-consistent", async () => {
    const [aggregate] = await ctx.events
      .aggregate([
        {
          $group: {
            _id: null,
            canonicalEvents: { $sum: 1 },
            duplicatesMerged: { $sum: "$duplicateCount" },
          },
        },
      ])
      .toArray();

    expect(aggregate.canonicalEvents).toBe(outcome.stored);
    expect(aggregate.canonicalEvents + aggregate.duplicatesMerged).toBe(outcome.stats.listings);
  });

  it("is reproducible: the same seed yields the same document count", async () => {
    const second = await startTestMongo();
    try {
      const { listings } = generateCorpus({ seed: 20260808, distinctEvents: 1200 });
      for (const listing of listings) {
        await ingestOne(second.events, listing);
      }
      expect(await second.events.countDocuments()).toBe(outcome.stored);
    } finally {
      await second.cleanup();
    }
  }, 600_000);
});
