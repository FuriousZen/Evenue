"use strict";

/**
 * Fuzzy duplicate matching for normalized event listings.
 *
 * ---------------------------------------------------------------------------
 * Why this design (and why not the alternatives)
 * ---------------------------------------------------------------------------
 * Hashing `title|startTime|location|org` and treating a collision as
 * "duplicate" catches only byte-identical listings, which is close to useless
 * across heterogeneous sources: an ICS feed says "CS Career Fair", a WordPress
 * page says "Computer Science Career Fair", and the Localist JSON says
 * "Computer Science Career Fair 2026" with the start time rounded to the
 * nearest five minutes. Three different hashes, three stored documents, one
 * real event. That exact-hash lookup is kept as the cheap first stage in
 * `services/ingest.js`; the scorer below handles everything it misses.
 *
 * Candidate approaches considered:
 *
 *   * Pure Levenshtein on the concatenated record. Rejected: it conflates all
 *     fields into one edit budget, is dominated by whichever field is longest
 *     (usually description), and punishes word reordering severely.
 *
 *   * MinHash + LSH. This is the right tool when candidate generation is the
 *     bottleneck: millions of records, no natural blocking key. Events have
 *     an excellent natural blocking key (the start date), so LSH would add a
 *     probabilistic, seed-dependent stage for no asymptotic win at this
 *     corpus size. Rejected on determinism and complexity grounds; the
 *     day-bucket blocking in `services/ingest.js` (`findCandidates`) achieves
 *     the same candidate reduction exactly rather than approximately.
 *
 *   * Trigram Jaccard alone. Good typo tolerance, but it collapses when one
 *     source appends a subtitle ("... - Day 2: Engineering and Technology"):
 *     the gram sets diverge and the score tanks even though the events match.
 *
 *   * Token-set ratio alone. Handles reordering and extra words well, but
 *     treats "Workshop" vs "Workshops" as a total token mismatch.
 *
 * What is implemented: a *composite* scorer. Titles are scored by a blend of
 * token-set similarity and character-trigram Jaccard (each covers the other's
 * blind spot). Location and organizer get token-set similarity. Time gets a
 * piecewise-linear tolerance curve. The components are combined as a weighted
 * mean over whichever fields are actually present, and the result is filtered
 * by hard gates so that a strong match on secondary fields can never carry an
 * unrelated title over the threshold.
 *
 * Everything is deterministic: no randomness, no seeds, no clock reads. The
 * same pair always yields the same score, which is what makes the
 * precision/recall numbers in the README reproducible.
 */

const {
  tokenSetSimilarity,
  trigramSimilarity,
  tokenContainment,
  acronymSimilarity,
  residualAnalysis,
} = require("./similarity");
const { canonicalize, tokenize } = require("./normalize");
const { DEDUPE_CONFIG } = require("./config");

const MS_PER_MINUTE = 60 * 1000;

/**
 * @typedef {object} EventLike
 * @property {string} title
 * @property {Date|string|number} startTime
 * @property {string} [location]
 * @property {string} [org]
 * @property {string} [sourceUrl]
 * @property {string} [sourceId]
 */

/** Coerce to epoch milliseconds, or NaN. */
function toMillis(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") return new Date(value).getTime();
  return NaN;
}

/**
 * Absolute difference between two start times, in minutes.
 * Returns `null` when either side is unparseable.
 *
 * @param {EventLike} a
 * @param {EventLike} b
 * @returns {number|null}
 */
function timeDeltaMinutes(a, b) {
  const ta = toMillis(a.startTime);
  const tb = toMillis(b.startTime);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return null;
  return Math.abs(ta - tb) / MS_PER_MINUTE;
}

/**
 * Piecewise-linear time similarity.
 *
 *   delta <= graceMinutes        -> 1
 *   delta >= zeroAfterMinutes    -> 0
 *   otherwise                    -> linear interpolation
 *
 * @param {number|null} deltaMinutes
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {number|null} null when the delta is unknown
 */
function timeSimilarity(deltaMinutes, config = DEDUPE_CONFIG) {
  if (deltaMinutes === null || Number.isNaN(deltaMinutes)) return null;
  const { graceMinutes, zeroAfterMinutes } = config.time;
  if (deltaMinutes <= graceMinutes) return 1;
  if (deltaMinutes >= zeroAfterMinutes) return 0;
  return 1 - (deltaMinutes - graceMinutes) / (zeroAfterMinutes - graceMinutes);
}

/**
 * Multiplier applied to a field similarity given its residual contradiction
 * ratio. 1 means "no contradiction, leave the score alone".
 *
 * @param {number} ratio
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {number}
 */
function contradictionFactor(ratio, config = DEDUPE_CONFIG) {
  const { scale, minFactor } = config.contradiction;
  if (ratio <= 0) return 1;
  return Math.max(minFactor, 1 - scale * ratio);
}

/**
 * Blended title similarity, before the contradiction penalty.
 * @param {string} a
 * @param {string} b
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {number}
 */
function titleSimilarity(a, b, config = DEDUPE_CONFIG) {
  const { tokenSet, trigram } = config.titleBlend;
  return (
    tokenSet * tokenSetSimilarity(a, b) + trigram * trigramSimilarity(a, b)
  );
}

/**
 * Field similarity that returns `null` (rather than 0) when the field is
 * absent on either side, so that a missing organizer does not look like a
 * disagreeing organizer. `null` components are dropped and their weight is
 * redistributed across the remaining ones.
 *
 * @param {string} a
 * @param {string} b
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {number|null}
 */
function optionalFieldSimilarity(a, b, config = DEDUPE_CONFIG) {
  const ca = canonicalize(a);
  const cb = canonicalize(b);
  if (!ca || !cb) return null;

  // Blend token-set with containment: campus venues are routinely written as
  // "Newcomb Hall" on one source and "Newcomb Hall, Ballroom, 3rd Floor" on
  // another. Containment rewards that; token-set keeps typo tolerance.
  const base =
    0.7 * tokenSetSimilarity(ca, cb) + 0.3 * tokenContainment(ca, cb);

  // Acronym shape wins outright when detected: "ISO" really is the
  // "International Studies Office", and no string metric will ever say so.
  const acronym = acronymSimilarity(ca, cb);
  const blended = acronym === null ? base : Math.max(base, acronym);

  // A confident acronym match already explains why the token sets are
  // disjoint, so applying the contradiction penalty on top would double-count
  // the same evidence and drive a correct match to the floor.
  if (acronym !== null && acronym >= config.acronymConfidence) return blended;

  const residual = residualAnalysis(
    tokenize(ca),
    tokenize(cb),
    config.contradiction.variantThreshold
  );
  return blended * contradictionFactor(residual.ratio, config);
}

/**
 * @typedef {object} PairScore
 * @property {number} score           composite similarity in [0, 1]
 * @property {'duplicate'|'review'|'distinct'} decision
 * @property {string[]} gatesFailed   names of hard gates that rejected the pair
 * @property {object} components      per-field similarities (null = unavailable)
 * @property {number|null} timeDeltaMinutes
 */

/**
 * Score a pair of listings.
 *
 * @param {EventLike} a
 * @param {EventLike} b
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {PairScore}
 */
function scorePair(a, b, config = DEDUPE_CONFIG) {
  const delta = timeDeltaMinutes(a, b);

  const titleTokensA = tokenize(a.title);
  const titleTokensB = tokenize(b.title);
  const titleResidual = residualAnalysis(
    titleTokensA,
    titleTokensB,
    config.contradiction.variantThreshold
  );
  const titleFactor = contradictionFactor(titleResidual.ratio, config);

  const components = {
    title: titleSimilarity(a.title, b.title, config) * titleFactor,
    time: timeSimilarity(delta, config),
    location: optionalFieldSimilarity(a.location, b.location, config),
    org: optionalFieldSimilarity(a.org, b.org, config),
  };

  // How much distinct vocabulary does the pair's title actually carry?
  const titleVocabulary = new Set([...titleTokensA, ...titleTokensB]).size;
  const { saturationTokens, minFactor } = config.titleInformativeness;
  const informativeness = Math.min(
    1,
    Math.max(minFactor, titleVocabulary / saturationTokens)
  );

  // Weighted mean over available components, with the title's weight scaled
  // by informativeness and the freed weight redistributed proportionally.
  const available = Object.entries(config.weights).filter(
    ([field]) => components[field] !== null && components[field] !== undefined
  );
  const effectiveWeights = {};
  for (const [field, weight] of available) {
    effectiveWeights[field] = field === "title" ? weight * informativeness : weight;
  }
  const totalWeight = Object.values(effectiveWeights).reduce((s, w) => s + w, 0);

  let score = 0;
  if (totalWeight > 0) {
    for (const [field, weight] of Object.entries(effectiveWeights)) {
      score += (weight / totalWeight) * components[field];
    }
  }

  // Hard gates.
  const gatesFailed = [];
  const { gates } = config;
  if (delta !== null && delta > gates.maxTimeDeltaMinutes) {
    gatesFailed.push("maxTimeDelta");
  }
  if (components.title < gates.minTitleSimilarity) {
    gatesFailed.push("minTitleSimilarity");
  }
  if (tokenContainment(a.title, b.title) < gates.minTitleContainment) {
    gatesFailed.push("minTitleContainment");
  }
  if (
    titleVocabulary <= gates.genericTitleMaxTokens &&
    components.org !== null &&
    components.org < gates.genericTitleMinOrgSimilarity
  ) {
    gatesFailed.push("genericTitleOrgMismatch");
  }

  let decision = "distinct";
  if (gatesFailed.length === 0) {
    if (score >= config.matchThreshold) decision = "duplicate";
    else if (score >= config.reviewThreshold) decision = "review";
  }

  return {
    score: Number(score.toFixed(6)),
    decision,
    gatesFailed,
    components,
    titleResidual: {
      contradictions: titleResidual.contradictions,
      unmatchedA: titleResidual.unmatchedA,
      unmatchedB: titleResidual.unmatchedB,
    },
    titleVocabulary,
    informativeness: Number(informativeness.toFixed(4)),
    timeDeltaMinutes: delta === null ? null : Number(delta.toFixed(3)),
  };
}

/**
 * Convenience predicate.
 * @param {EventLike} a
 * @param {EventLike} b
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {boolean}
 */
function isDuplicate(a, b, config = DEDUPE_CONFIG) {
  return scorePair(a, b, config).decision === "duplicate";
}

/**
 * Pick the best-scoring candidate for an incoming listing.
 *
 * Deterministic tie-breaking: highest score wins; ties are broken by the
 * smaller time delta, then by lexicographic order of the candidate's stable
 * id (`_id`, `eventId`, or `sourceUrl`). Without an explicit tie-break the
 * result would depend on Mongo's return order, which is not stable.
 *
 * @param {EventLike} incoming
 * @param {EventLike[]} candidates
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {{candidate: EventLike, result: PairScore}|null}
 */
function bestMatch(incoming, candidates, config = DEDUPE_CONFIG) {
  let best = null;

  for (const candidate of candidates) {
    const result = scorePair(incoming, candidate, config);
    if (result.decision === "distinct") continue;
    if (best === null) {
      best = { candidate, result };
      continue;
    }

    if (result.score > best.result.score) {
      best = { candidate, result };
      continue;
    }
    if (result.score < best.result.score) continue;

    const dNew = result.timeDeltaMinutes ?? Infinity;
    const dBest = best.result.timeDeltaMinutes ?? Infinity;
    if (dNew < dBest) {
      best = { candidate, result };
      continue;
    }
    if (dNew > dBest) continue;

    if (stableId(candidate) < stableId(best.candidate)) {
      best = { candidate, result };
    }
  }

  return best;
}

/** Stable identity string used only for deterministic tie-breaking. */
function stableId(doc) {
  return String(doc?._id ?? doc?.eventId ?? doc?.sourceUrl ?? doc?.title ?? "");
}

module.exports = {
  toMillis,
  timeDeltaMinutes,
  timeSimilarity,
  contradictionFactor,
  titleSimilarity,
  optionalFieldSimilarity,
  scorePair,
  isDuplicate,
  bestMatch,
  stableId,
};
