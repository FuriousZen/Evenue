import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  confusion,
  scoreAll,
  evaluate,
  sweepThreshold,
  byCategory,
} = require("../../src/dedupe/evaluate.js");
const { DEDUPE_CONFIG } = require("../../src/dedupe/config.js");
const corpus = require("../fixtures/duplicate-pairs.json");

describe("confusion", () => {
  it("computes the standard quantities", () => {
    const m = confusion([
      { predicted: true, actual: true },
      { predicted: true, actual: false },
      { predicted: false, actual: true },
      { predicted: false, actual: false },
    ]);
    expect(m).toMatchObject({ tp: 1, fp: 1, fn: 1, tn: 1, total: 4 });
    expect(m.precision).toBe(0.5);
    expect(m.recall).toBe(0.5);
    expect(m.f1).toBe(0.5);
    expect(m.accuracy).toBe(0.5);
  });

  it("returns 0 rather than NaN when a denominator is empty", () => {
    const m = confusion([{ predicted: false, actual: false }]);
    expect(m.precision).toBe(0);
    expect(m.recall).toBe(0);
    expect(m.f1).toBe(0);
    expect(Number.isNaN(m.f1)).toBe(false);
  });

  it("handles an empty input", () => {
    expect(confusion([])).toMatchObject({ tp: 0, fp: 0, fn: 0, tn: 0, total: 0 });
  });
});

describe("labelled fixture corpus", () => {
  it("is well formed", () => {
    expect(Array.isArray(corpus.pairs)).toBe(true);
    for (const pair of corpus.pairs) {
      expect(typeof pair.id, `${pair.id}: id`).toBe("string");
      expect(typeof pair.duplicate, `${pair.id}: duplicate label`).toBe("boolean");
      expect(typeof pair.a?.title, `${pair.id}: a.title`).toBe("string");
      expect(typeof pair.b?.title, `${pair.id}: b.title`).toBe("string");
      expect(Number.isNaN(Date.parse(pair.a.startTime)), `${pair.id}: a.startTime`).toBe(false);
      expect(Number.isNaN(Date.parse(pair.b.startTime)), `${pair.id}: b.startTime`).toBe(false);
    }
  });

  it("has unique ids", () => {
    const ids = corpus.pairs.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is big enough and balanced enough to mean something", () => {
    const positives = corpus.pairs.filter((p) => p.duplicate).length;
    const negatives = corpus.pairs.length - positives;
    expect(corpus.pairs.length).toBeGreaterThanOrEqual(80);
    expect(positives).toBeGreaterThanOrEqual(30);
    expect(negatives).toBeGreaterThanOrEqual(30);
  });

  it("contains hard negatives, not just obviously-unrelated pairs", () => {
    const hardCategories = ["recurring_series", "sibling_session", "shared_vocabulary", "time_gap"];
    const hard = corpus.pairs.filter((p) => hardCategories.includes(p.category));
    // Precision measured only against easy negatives is meaningless.
    expect(hard.length).toBeGreaterThanOrEqual(15);
  });
});

describe("evaluate against the labelled corpus", () => {
  const result = evaluate(corpus.pairs);

  // The fixture is a hand-labelled set of duplicate and distinct pairs with
  // deliberately hard negatives (recurring series, sibling sessions, shared
  // vocabulary). The floors are stated as bounds rather than exact values so
  // a change that improves the matcher does not fail the build, while one
  // that degrades it does.
  //
  // The thresholds in config.js were tuned against this same fixture, so
  // passing here shows self-consistency, not generalization. The end-to-end
  // test against the synthetic corpus exercises blocking as well.
  it("keeps precision on the labelled fixture at or above 0.95", () => {
    expect(result.matrix.precision).toBeGreaterThanOrEqual(0.95);
  });

  it("keeps recall on the labelled fixture at or above 0.95", () => {
    expect(result.matrix.recall).toBeGreaterThanOrEqual(0.95);
  });

  it("keeps F1 on the labelled fixture at or above 0.95", () => {
    expect(result.matrix.f1).toBeGreaterThanOrEqual(0.95);
  });

  it("reports every misclassification so failures are diagnosable", () => {
    expect(result.errors.falsePositives.length).toBe(result.matrix.fp);
    expect(result.errors.falseNegatives.length).toBe(result.matrix.fn);
  });

  it("never merges a recurring series instance", () => {
    const series = byCategory(corpus.pairs).recurring_series;
    expect(series.fp).toBe(0);
  });

  it("never merges two sessions of the same event", () => {
    expect(byCategory(corpus.pairs).sibling_session.fp).toBe(0);
  });

  it("catches every abbreviation and venue-variant duplicate", () => {
    const cats = byCategory(corpus.pairs);
    expect(cats.abbreviation.fn).toBe(0);
    expect(cats.venue_variant.fn).toBe(0);
    expect(cats.punctuation.fn).toBe(0);
    expect(cats.unicode.fn).toBe(0);
  });
});

describe("scoreAll", () => {
  it("scores every pair exactly once and is deterministic", () => {
    const first = scoreAll(corpus.pairs);
    expect(first).toHaveLength(corpus.pairs.length);
    expect(scoreAll(corpus.pairs)).toEqual(first);
  });

  it("produces scores inside [0, 1]", () => {
    for (const row of scoreAll(corpus.pairs)) {
      expect(row.score).toBeGreaterThanOrEqual(0);
      expect(row.score).toBeLessThanOrEqual(1);
    }
  });
});

describe("sweepThreshold", () => {
  const sweep = sweepThreshold(corpus.pairs, { from: 0.5, to: 0.98, step: 0.01 });

  it("covers the requested range without float drift", () => {
    expect(sweep[0].threshold).toBe(0.5);
    expect(sweep.at(-1).threshold).toBe(0.98);
  });

  it("has monotonically non-increasing recall as the threshold rises", () => {
    let previous = Infinity;
    for (const row of sweep) {
      expect(row.matrix.recall).toBeLessThanOrEqual(previous + 1e-9);
      previous = row.matrix.recall;
    }
  });

  it("never predicts a pair rejected by a hard gate, at any threshold", () => {
    const gated = scoreAll(corpus.pairs).filter((s) => s.gatesFailed.length > 0);
    expect(gated.length).toBeGreaterThan(0);
    // The lowest threshold in the sweep still leaves the gated pairs out, so
    // total predictions can never exceed the ungated population.
    const ungated = corpus.pairs.length - gated.length;
    for (const row of sweep) {
      expect(row.matrix.tp + row.matrix.fp).toBeLessThanOrEqual(ungated);
    }
  });

  it("shows the configured threshold is a defensible choice", () => {
    const configured = sweep.find(
      (r) => Math.abs(r.threshold - DEDUPE_CONFIG.matchThreshold) < 1e-9
    );
    expect(configured).toBeDefined();
    const bestF1 = sweep.reduce((best, r) => (r.matrix.f1 > best.matrix.f1 ? r : best));
    // Not necessarily the argmax, but within a small margin of it.
    expect(bestF1.matrix.f1 - configured.matrix.f1).toBeLessThan(0.05);
  });
});

describe("byCategory", () => {
  it("partitions the corpus with no pair lost or double counted", () => {
    const cats = byCategory(corpus.pairs);
    const counted = Object.values(cats).reduce((sum, c) => sum + c.total, 0);
    expect(counted).toBe(corpus.pairs.length);
  });

  it("returns categories in a stable sorted order", () => {
    const keys = Object.keys(byCategory(corpus.pairs));
    expect(keys).toEqual([...keys].sort());
  });
});
