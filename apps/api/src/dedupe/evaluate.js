"use strict";

/**
 * Evaluation harness for the fuzzy matcher.
 *
 * Kept in `src/` rather than `scripts/` so that both the CLI report and the
 * Vitest regression tests measure the matcher through exactly the same code
 * path. If the numbers in the README and the numbers the tests assert against
 * could diverge, the README numbers would be worthless.
 */

const { scorePair } = require("./matcher");
const { DEDUPE_CONFIG } = require("./config");

/**
 * @typedef {object} LabelledPair
 * @property {string} id
 * @property {boolean} duplicate  ground-truth label
 * @property {string} [category]
 * @property {object} a
 * @property {object} b
 */

/**
 * @typedef {object} ConfusionMatrix
 * @property {number} tp @property {number} fp
 * @property {number} tn @property {number} fn
 * @property {number} precision @property {number} recall
 * @property {number} f1 @property {number} accuracy
 * @property {number} total
 */

/**
 * Build a confusion matrix from predictions.
 * Precision/recall are defined as 0 when their denominator is 0, so the
 * output is always a number (never NaN) and is safe to compare in tests.
 *
 * @param {{predicted: boolean, actual: boolean}[]} rows
 * @returns {ConfusionMatrix}
 */
function confusion(rows) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const { predicted, actual } of rows) {
    if (predicted && actual) tp++;
    else if (predicted && !actual) fp++;
    else if (!predicted && actual) fn++;
    else tn++;
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 =
    precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const total = rows.length;
  return {
    tp,
    fp,
    tn,
    fn,
    precision,
    recall,
    f1,
    accuracy: total === 0 ? 0 : (tp + tn) / total,
    total,
  };
}

/**
 * Score every labelled pair once. Returns raw per-pair results so callers can
 * re-threshold without re-scoring.
 *
 * @param {LabelledPair[]} pairs
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {{id: string, category: string, actual: boolean, score: number,
 *            decision: string, gatesFailed: string[], components: object}[]}
 */
function scoreAll(pairs, config = DEDUPE_CONFIG) {
  return pairs.map((p) => {
    const result = scorePair(p.a, p.b, config);
    return {
      id: p.id,
      category: p.category ?? "uncategorized",
      actual: p.duplicate === true,
      score: result.score,
      decision: result.decision,
      gatesFailed: result.gatesFailed,
      components: result.components,
      timeDeltaMinutes: result.timeDeltaMinutes,
    };
  });
}

/**
 * Evaluate at the configured `matchThreshold` (i.e. what the running system
 * would actually do: `decision === 'duplicate'` is the auto-merge action).
 *
 * @param {LabelledPair[]} pairs
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {{matrix: ConfusionMatrix, scored: ReturnType<typeof scoreAll>,
 *            errors: {falsePositives: object[], falseNegatives: object[]}}}
 */
function evaluate(pairs, config = DEDUPE_CONFIG) {
  const scored = scoreAll(pairs, config);
  const rows = scored.map((s) => ({
    predicted: s.decision === "duplicate",
    actual: s.actual,
  }));
  const matrix = confusion(rows);

  return {
    matrix,
    scored,
    errors: {
      falsePositives: scored.filter((s) => s.decision === "duplicate" && !s.actual),
      falseNegatives: scored.filter((s) => s.decision !== "duplicate" && s.actual),
    },
  };
}

/**
 * Sweep the decision threshold and report the matrix at each step.
 *
 * Note the gates still apply: a pair rejected by a hard gate is never
 * predicted duplicate no matter how low the threshold goes. That is
 * intentional -- the sweep measures the system as built, not an idealized
 * score-only classifier.
 *
 * @param {LabelledPair[]} pairs
 * @param {{from?: number, to?: number, step?: number}} [opts]
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {{threshold: number, matrix: ConfusionMatrix}[]}
 */
function sweepThreshold(pairs, opts = {}, config = DEDUPE_CONFIG) {
  const { from = 0.5, to = 0.98, step = 0.01 } = opts;
  const scored = scoreAll(pairs, config);
  const out = [];

  // Iterate on integers to avoid float accumulation drift.
  const steps = Math.round((to - from) / step);
  for (let i = 0; i <= steps; i++) {
    const threshold = Number((from + i * step).toFixed(4));
    const rows = scored.map((s) => ({
      predicted: s.gatesFailed.length === 0 && s.score >= threshold,
      actual: s.actual,
    }));
    out.push({ threshold, matrix: confusion(rows) });
  }
  return out;
}

/**
 * Per-category breakdown at the configured threshold. Useful for spotting a
 * category the matcher is systematically bad at, which an aggregate F1 hides.
 *
 * @param {LabelledPair[]} pairs
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {Record<string, ConfusionMatrix>}
 */
function byCategory(pairs, config = DEDUPE_CONFIG) {
  const scored = scoreAll(pairs, config);
  const groups = new Map();
  for (const s of scored) {
    if (!groups.has(s.category)) groups.set(s.category, []);
    groups.get(s.category).push({
      predicted: s.decision === "duplicate",
      actual: s.actual,
    });
  }
  const out = {};
  for (const [category, rows] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    out[category] = confusion(rows);
  }
  return out;
}

module.exports = { confusion, scoreAll, evaluate, sweepThreshold, byCategory };
