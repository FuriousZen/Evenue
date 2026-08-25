"use strict";

/**
 * Tunable constants for the fuzzy deduplicator, in one place so that the
 * threshold sweep in `scripts/dedupe-report.js` and the runtime path can never
 * drift apart.
 *
 * Values here were chosen by sweeping against the labelled fixture set in
 * `test/fixtures/duplicate-pairs.json` (the README's "Fuzzy deduplication"
 * section has the measured precision/recall). They are not guesses; changing
 * them should be accompanied by re-running `npm run dedupe:report`.
 */

const DEDUPE_CONFIG = Object.freeze({
  /**
   * Composite score at or above which two listings are declared duplicates.
   */
  matchThreshold: 0.82,

  /**
   * Scores in [reviewThreshold, matchThreshold) are "possible" duplicates:
   * we keep both documents but record the link, so a human/manual pass can
   * inspect them. This keeps the auto-merge path high-precision.
   */
  reviewThreshold: 0.72,

  /**
   * Field weights. Renormalized over whichever components are actually
   * available for a given pair (e.g. many ICS feeds have no organizer).
   */
  weights: Object.freeze({
    title: 0.55,
    time: 0.25,
    location: 0.12,
    org: 0.08,
  }),

  /**
   * Blend inside the title component. Token-set carries word-order and
   * extra-word tolerance; trigram carries typo and word-form tolerance.
   * Neither alone is sufficient, which is why we blend rather than pick.
   */
  titleBlend: Object.freeze({
    tokenSet: 0.6,
    trigram: 0.4,
  }),

  /**
   * Contradiction penalty.
   *
   * When both sides of a pair carry a content token the other lacks (and the
   * two are not word-form variants of each other), that is evidence AGAINST a
   * merge; see `residualAnalysis` in similarity.js. The affected field's
   * similarity is multiplied by `1 - scale * ratio`, clamped at `minFactor`.
   *
   * `scale` of 1.5 was chosen by sweep: it is high enough to push the
   * "Fall vs Spring", "Men's vs Women's" and "Technical vs Non-Technical"
   * family below the decision threshold, and low enough that a single
   * contradicting token in a long title does not veto an otherwise-strong
   * match on its own.
   */
  contradiction: Object.freeze({
    scale: 1.5,
    minFactor: 0.1,
    /** Edit similarity at/above which two leftover tokens count as variants. */
    variantThreshold: 0.78,
  }),

  /**
   * Acronym confidence at/above which the contradiction penalty is suppressed.
   *
   * "SWE" vs "Society of Women Engineers" has a total residual contradiction
   * by construction (no token is shared), yet it is the same organizer. When
   * the acronym detector fires confidently it has already explained the
   * residual, so penalising it again would be double counting.
   */
  acronymConfidence: 0.9,

  /**
   * Adaptive title weighting.
   *
   * A two-word title ("Info Session", "Weekly Meeting") identifies almost
   * nothing; a six-word one usually identifies the event outright. Rather
   * than pretend every title is equally informative, the title's weight is
   * scaled by how many distinct content tokens the pair has between them, and
   * the freed weight is redistributed proportionally across the other fields.
   */
  titleInformativeness: Object.freeze({
    /** Token count at which the title gets its full configured weight. */
    saturationTokens: 5,
    /** Floor, so an uninformative title still counts for something. */
    minFactor: 0.4,
  }),

  /**
   * Hard gates. A pair failing any of these is never a duplicate regardless
   * of composite score. Gates exist because a weighted sum can otherwise let
   * a very strong location+org match drag an unrelated title over the line.
   */
  gates: Object.freeze({
    /** Absolute maximum start-time separation, in minutes. */
    maxTimeDeltaMinutes: 24 * 60,
    /** Minimum blended title similarity, AFTER the contradiction penalty. */
    minTitleSimilarity: 0.5,
    /** Minimum shared-token containment on the title. */
    minTitleContainment: 0.34,
    /**
     * Generic-title guard. When the pair's combined title vocabulary is this
     * small the title cannot carry the decision, so a clearly different
     * organizer is treated as decisive. Narrow by construction: it only fires
     * when BOTH sides declare an organizer and the title is near-contentless.
     */
    genericTitleMaxTokens: 3,
    genericTitleMinOrgSimilarity: 0.5,
  }),

  /**
   * Time scoring. Sources routinely disagree by a few minutes (rounding, or
   * "doors at 6:30, talk at 7:00"), and timezone handling differs between an
   * ICS feed and an HTML page. Full credit inside the grace window, then a
   * linear decay to zero at `zeroAfterMinutes`.
   */
  time: Object.freeze({
    graceMinutes: 15,
    zeroAfterMinutes: 240,
  }),

  /**
   * Candidate blocking. A document starting on UTC day D is only ever
   * compared against documents starting within +/- this many days.
   *
   * Blocking is what keeps ingestion linear-ish instead of O(n^2). With one
   * day of slack we still catch timezone-rollover duplicates (an event at
   * 23:30 local can land on either side of midnight UTC).
   */
  blocking: Object.freeze({
    dayRadius: 1,
    /** Hard cap on candidates scored per incoming event. */
    maxCandidates: 400,
  }),
});

module.exports = { DEDUPE_CONFIG };
