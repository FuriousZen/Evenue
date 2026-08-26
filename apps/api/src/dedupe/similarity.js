"use strict";

/**
 * String-similarity primitives used by the fuzzy deduplicator.
 *
 * All functions are pure, deterministic, symmetric (unless documented
 * otherwise) and return a value in [0, 1] where 1 means "identical".
 *
 * Levenshtein distance itself comes from `fastest-levenshtein` (MIT, zero
 * dependencies), which implements Myers' bit-parallel algorithm. We do not
 * reimplement it: edit distance is a solved problem and a hand-rolled DP is
 * both slower and a needless correctness risk. Everything layered on top is
 * implemented here so the exact semantics are pinned by our own tests rather
 * than by a third party's release notes.
 */

const { distance: levenshtein } = require("fastest-levenshtein");
const {
  canonicalize,
  tokenize,
  tokenizeOrdered,
  ngrams,
  lightStem,
  initials,
} = require("./normalize");

/**
 * Length-normalized Levenshtein similarity.
 *
 * 1 - lev(a, b) / max(|a|, |b|)
 *
 * Two empty strings are defined as identical (1). One empty string against a
 * non-empty one is 0, which falls out of the formula.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} similarity in [0, 1]
 */
function levenshteinSimilarity(a, b) {
  const s1 = String(a ?? "");
  const s2 = String(b ?? "");
  if (s1 === s2) return 1;
  const max = Math.max(s1.length, s2.length);
  if (max === 0) return 1;
  return 1 - levenshtein(s1, s2) / max;
}

/**
 * Jaro similarity.
 *
 * Better than raw Levenshtein for short strings (venue names, org acronyms)
 * because it is insensitive to a couple of transposed characters and does not
 * punish length differences as harshly.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function jaro(a, b) {
  const s1 = String(a ?? "");
  const s2 = String(b ?? "");
  if (s1 === s2) return 1;
  const len1 = s1.length;
  const len2 = s2.length;
  if (len1 === 0 || len2 === 0) return 0;

  const matchWindow = Math.max(0, Math.floor(Math.max(len1, len2) / 2) - 1);
  const s1Matches = new Array(len1).fill(false);
  const s2Matches = new Array(len2).fill(false);

  let matches = 0;
  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, len2);
    for (let j = start; j < end; j++) {
      if (s2Matches[j]) continue;
      if (s1[i] !== s2[j]) continue;
      s1Matches[i] = true;
      s2Matches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  // Count transpositions: matched characters that appear out of order.
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!s1Matches[i]) continue;
    while (!s2Matches[k]) k++;
    if (s1[i] !== s2[k]) transpositions++;
    k++;
  }
  transpositions /= 2;

  return (
    (matches / len1 + matches / len2 + (matches - transpositions) / matches) / 3
  );
}

/**
 * Jaro-Winkler similarity: Jaro with a bonus for a shared prefix.
 *
 * @param {string} a
 * @param {string} b
 * @param {{prefixScale?: number, maxPrefix?: number, boostThreshold?: number}} [opts]
 *   prefixScale defaults to Winkler's 0.1, maxPrefix to 4, boostThreshold to
 *   0.7 (the prefix bonus is only applied to already-similar pairs).
 * @returns {number}
 */
function jaroWinkler(a, b, opts = {}) {
  const { prefixScale = 0.1, maxPrefix = 4, boostThreshold = 0.7 } = opts;
  const j = jaro(a, b);
  if (j < boostThreshold) return j;

  const s1 = String(a ?? "");
  const s2 = String(b ?? "");
  let prefix = 0;
  const limit = Math.min(maxPrefix, s1.length, s2.length);
  while (prefix < limit && s1[prefix] === s2[prefix]) prefix++;

  return j + prefix * prefixScale * (1 - j);
}

/**
 * Jaccard index over two sets.
 * Two empty sets are defined as identical (1).
 *
 * @param {Set<any>|any[]} a
 * @param {Set<any>|any[]} b
 * @returns {number}
 */
function jaccard(a, b) {
  const setA = a instanceof Set ? a : new Set(a);
  const setB = b instanceof Set ? b : new Set(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let inter = 0;
  for (const v of small) if (large.has(v)) inter++;
  return inter / (setA.size + setB.size - inter);
}

/**
 * Overlap (Szymkiewicz-Simpson) coefficient: |A n B| / min(|A|, |B|).
 *
 * This is the right measure for the very common "one source truncates the
 * title" case: "Fall Career Fair" vs "Fall Career Fair - Day 2: Engineering
 * and Technology". Jaccard punishes that heavily; containment does not.
 *
 * @param {Set<any>|any[]} a
 * @param {Set<any>|any[]} b
 * @returns {number}
 */
function containment(a, b) {
  const setA = a instanceof Set ? a : new Set(a);
  const setB = b instanceof Set ? b : new Set(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  let inter = 0;
  for (const v of small) if (large.has(v)) inter++;
  return inter / small.size;
}

/**
 * Character-trigram Jaccard over canonicalized text.
 *
 * Tolerant of typos, punctuation drift and small word-form differences
 * ("Workshop" vs "Workshops") that token-level measures treat as total
 * mismatches.
 *
 * @param {string} a raw text (canonicalized internally)
 * @param {string} b raw text
 * @param {number} [n=3]
 * @returns {number}
 */
function trigramSimilarity(a, b, n = 3) {
  return jaccard(ngrams(canonicalize(a), n), ngrams(canonicalize(b), n));
}

/**
 * Token-set similarity, in the spirit of RapidFuzz's `token_set_ratio` but
 * defined against our own Levenshtein ratio so the semantics are pinned by
 * this repo's tests rather than by an upstream library's behaviour.
 *
 * Given token sets A and B:
 *   I  = sorted(A n B)          (the shared core)
 *   S1 = I + sorted(A \ B)
 *   S2 = I + sorted(B \ A)
 * return max( ratio(I, S1), ratio(I, S2), ratio(S1, S2) )
 *
 * The max over those three is what makes it tolerant of one side carrying
 * extra words: if the shared core is itself a good match for either full
 * string, the pair scores high.
 *
 * Word order is irrelevant (tokens are sorted). Stopwords and listing
 * boilerplate are stripped by `tokenize`.
 *
 * @param {string} a raw text
 * @param {string} b raw text
 * @returns {number}
 */
function tokenSetSimilarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 && tb.length === 0) return 1;
  if (ta.length === 0 || tb.length === 0) return 0;

  const setA = new Set(ta);
  const setB = new Set(tb);

  const inter = ta.filter((t) => setB.has(t));
  const onlyA = ta.filter((t) => !setB.has(t));
  const onlyB = tb.filter((t) => !setA.has(t));

  const sInter = inter.join(" ");
  const s1 = [...inter, ...onlyA].join(" ");
  const s2 = [...inter, ...onlyB].join(" ");

  if (sInter === "") return levenshteinSimilarity(s1, s2);

  return Math.max(
    levenshteinSimilarity(sInter, s1),
    levenshteinSimilarity(sInter, s2),
    levenshteinSimilarity(s1, s2)
  );
}

/**
 * Token-sort similarity: sort both token lists, join, compare.
 * Stricter than token-set (extra words are penalised) but order-insensitive.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function tokenSortSimilarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 && tb.length === 0) return 1;
  return levenshteinSimilarity(ta.join(" "), tb.join(" "));
}

/**
 * Token Jaccard over content tokens.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function tokenJaccard(a, b) {
  return jaccard(tokenize(a), tokenize(b));
}

/**
 * Token containment over content tokens.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function tokenContainment(a, b) {
  return containment(tokenize(a), tokenize(b));
}

/**
 * Acronym similarity: does one side look like the initialism of the other?
 *
 * Campus organizers are named inconsistently across sources: one feed says
 * "ISO", another says "International Studies Office"; one says "SWE", another
 * "Society of Women Engineers". No abbreviation dictionary can cover the long
 * tail of student-org acronyms, but the *structure* is completely regular, so
 * we detect it rather than enumerate it.
 *
 * Returns `null` when neither side has acronym shape, so callers can tell
 * "not applicable" from "applicable and scored zero".
 *
 * @param {string} a
 * @param {string} b
 * @param {{minLength?: number, maxLength?: number}} [opts]
 * @returns {number|null}
 */
function acronymSimilarity(a, b, opts = {}) {
  const { minLength = 2, maxLength = 6 } = opts;
  const ta = tokenizeOrdered(a);
  const tb = tokenizeOrdered(b);

  const score = (shortTokens, longTokens) => {
    if (shortTokens.length !== 1) return null;
    const acronym = shortTokens[0];
    if (acronym.length < minLength || acronym.length > maxLength) return null;
    if (longTokens.length < 2) return null;
    const expanded = initials(longTokens.join(" "));
    if (!expanded) return null;
    return levenshteinSimilarity(acronym, expanded);
  };

  const forward = score(ta, tb);
  const backward = score(tb, ta);
  if (forward === null && backward === null) return null;
  return Math.max(forward ?? 0, backward ?? 0);
}

/**
 * Are two tokens word-form variants of one another (typo, plural, tense)
 * rather than genuinely different words?
 *
 * @param {string} a
 * @param {string} b
 * @param {number} [threshold=0.78] minimum edit-distance similarity
 * @returns {number} 1 when the stems agree, the edit similarity when it
 *   clears the threshold, otherwise 0 (a different word, not a variant)
 */
function tokenVariantScore(a, b, threshold = 0.78) {
  if (a === b) return 1;
  if (lightStem(a) === lightStem(b)) return 1;
  const sim = levenshteinSimilarity(a, b);
  return sim >= threshold ? sim : 0;
}

/**
 * Residual contradiction analysis.
 *
 * This is the mechanism that separates two very different situations that a
 * plain similarity score conflates:
 *
 *   - ONE-SIDED residual ("Fall Career Fair" vs "Fall Career Fair | UVA
 *     Career Center"): one source simply says more. Benign, almost always
 *     the same event.
 *
 *   - MUTUAL residual ("Fall Involvement Fair" vs "Spring Involvement Fair",
 *     "Men's Basketball vs Duke" vs "Women's Basketball vs Duke"): each side
 *     asserts something the other contradicts. That is the signature of two
 *     different events in the same series, and it is exactly the case that
 *     token-set similarity scores highest because the shared core dominates.
 *
 * Tokens left over on each side are first greedily paired off as word-form
 * variants, so "entrepreneurship"/"entrepeneurship" is not counted as a
 * contradiction. Greedy matching over sorted token lists is deterministic.
 *
 * @param {string[]} tokensA sorted content tokens
 * @param {string[]} tokensB sorted content tokens
 * @param {number} [variantThreshold=0.78]
 * @returns {{unmatchedA: string[], unmatchedB: string[], contradictions: number,
 *            ratio: number}}
 */
function residualAnalysis(tokensA, tokensB, variantThreshold = 0.78) {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  const leftoverA = tokensA.filter((t) => !setB.has(t));
  const remainingB = tokensB.filter((t) => !setA.has(t));

  const unmatchedA = [];
  for (const a of leftoverA) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < remainingB.length; i++) {
      const s = tokenVariantScore(a, remainingB[i], variantThreshold);
      if (s > bestScore) {
        bestScore = s;
        bestIdx = i;
      }
    }
    if (bestScore >= variantThreshold && bestIdx >= 0) {
      remainingB.splice(bestIdx, 1);
    } else {
      unmatchedA.push(a);
    }
  }

  const contradictions = Math.min(unmatchedA.length, remainingB.length);
  const denominator = Math.max(1, Math.min(tokensA.length, tokensB.length));

  return {
    unmatchedA,
    unmatchedB: remainingB,
    contradictions,
    ratio: contradictions / denominator,
  };
}

module.exports = {
  levenshtein,
  levenshteinSimilarity,
  acronymSimilarity,
  tokenVariantScore,
  residualAnalysis,
  jaro,
  jaroWinkler,
  jaccard,
  containment,
  trigramSimilarity,
  tokenSetSimilarity,
  tokenSortSimilarity,
  tokenJaccard,
  tokenContainment,
};
