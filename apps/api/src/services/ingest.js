"use strict";

/**
 * Ingestion pipeline: normalize -> block -> fuzzy match -> merge or insert.
 *
 * Three stages, in increasing cost order, so the expensive one runs least:
 *
 *  1. EXACT: a SHA-256 of the canonicalized identity fields. Re-scraping an
 *     unchanged listing hits a unique index and is done. On its own it would
 *     be a hopeless complete solution, but it is a genuinely good fast path.
 *
 *  2. BLOCK: pull candidates that could plausibly be the same event, using a
 *     compound index on (dayBucket, titleTokens). Without blocking, every
 *     insert would be O(n) comparisons; with it, comparisons are bounded by
 *     the number of events sharing a day and at least one title token.
 *
 *  3. SCORE: run the fuzzy matcher over the candidate set and merge into the
 *     best match above threshold, or insert a new canonical document.
 */

const crypto = require("node:crypto");

const { canonicalize, tokenize } = require("../dedupe/normalize");
const { bestMatch } = require("../dedupe/matcher");
const { DEDUPE_CONFIG } = require("../dedupe/config");

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * UTC day bucket, "YYYY-MM-DD". The blocking key.
 * @param {Date|string|number} value
 * @returns {string|null}
 */
function dayBucket(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * The day buckets a given start time should be compared against.
 *
 * A radius of one day is not paranoia: an event at 23:30 local can land on
 * either side of midnight UTC depending on which source reported it, and ICS
 * feeds with floating times shift by up to a full offset.
 *
 * @param {Date|string|number} value
 * @param {number} [radius]
 * @returns {string[]}
 */
function dayBucketRange(value, radius = DEDUPE_CONFIG.blocking.dayRadius) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return [];
  const out = [];
  for (let offset = -radius; offset <= radius; offset++) {
    out.push(new Date(date.getTime() + offset * MS_PER_DAY).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Deterministic exact-identity hash over CANONICALIZED fields.
 *
 * Canonicalizing first means the exact path already absorbs casing and
 * whitespace, so the fuzzy path only has to earn its keep on the genuinely
 * hard differences.
 *
 * @param {object} event
 * @returns {string}
 */
function exactKey(event) {
  const start = new Date(event.startTime);
  const parts = [
    canonicalize(event.title),
    Number.isNaN(start.getTime()) ? "" : start.toISOString(),
    canonicalize(event.location),
    canonicalize(event.org),
  ];
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex");
}

class ValidationError extends Error {
  /** @param {string} message @param {string[]} [details] */
  constructor(message, details = []) {
    super(message);
    this.name = "ValidationError";
    this.status = 400;
    this.details = details;
  }
}

/**
 * Validate and shape an incoming listing into a storable document.
 *
 * @param {object} input
 * @param {Date} [now]
 * @returns {object}
 * @throws {ValidationError}
 */
function toDocument(input, now = new Date()) {
  const errors = [];

  if (!input || typeof input !== "object") {
    throw new ValidationError("event must be an object");
  }

  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title.length < 3) errors.push("title must be at least 3 characters");
  if (title.length > 500) errors.push("title must be at most 500 characters");

  const startTime = new Date(input.startTime);
  if (Number.isNaN(startTime.getTime())) {
    errors.push("startTime must be a parseable date");
  } else {
    const year = startTime.getUTCFullYear();
    if (year < 2000 || year > 2100) errors.push("startTime year is implausible");
  }

  const sourceUrl = typeof input.sourceUrl === "string" ? input.sourceUrl.trim() : "";
  if (!/^https?:\/\//i.test(sourceUrl)) {
    errors.push("sourceUrl must be an absolute http(s) URL");
  }

  let endTime = null;
  if (input.endTime) {
    const parsed = new Date(input.endTime);
    if (!Number.isNaN(parsed.getTime())) {
      if (!Number.isNaN(startTime.getTime()) && parsed < startTime) {
        errors.push("endTime must not precede startTime");
      } else {
        endTime = parsed;
      }
    }
  }

  if (errors.length > 0) throw new ValidationError("invalid event", errors);

  const location = str(input.location, 300);
  const org = str(input.org, 200);
  const titleTokens = tokenize(title);

  const doc = {
    title,
    canonicalTitle: canonicalize(title),
    titleTokens,
    description: str(input.description, 4000),
    startTime,
    endTime,
    dayBucket: dayBucket(startTime),
    location,
    org,
    tags: normalizeTags(input.tags),
    sourceName: str(input.sourceName, 200) || "unknown",
    sourceUrl,
    sources: [
      {
        sourceId: str(input.sourceId, 100) || str(input.sourceName, 100) || "unknown",
        sourceName: str(input.sourceName, 200) || "unknown",
        sourceUrl,
        externalId: str(input.externalId, 300) || null,
        seenAt: now,
      },
    ],
    duplicateCount: 0,
    updatedAt: now,
  };

  doc.dedupeKey = exactKey(doc);
  return doc;
}

/** @param {unknown} value @param {number} max */
function str(value, max) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

/** @param {unknown} tags */
function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const trimmed = tag.trim().slice(0, 60);
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.slice(0, 25);
}

/**
 * Fetch blocking candidates for an incoming document.
 *
 * The token filter matters: on a dense corpus a three-day bucket window
 * alone returns hundreds of candidates, while requiring at least one shared
 * title token cuts that sharply without losing a real duplicate (two
 * renderings of the same event essentially always share at least one
 * content token after canonicalization).
 *
 * @param {import('mongodb').Collection} collection
 * @param {object} doc
 * @param {typeof DEDUPE_CONFIG} [config]
 * @returns {Promise<object[]>}
 */
async function findCandidates(collection, doc, config = DEDUPE_CONFIG) {
  const buckets = dayBucketRange(doc.startTime, config.blocking.dayRadius);
  if (buckets.length === 0) return [];

  const filter = { dayBucket: { $in: buckets } };
  if (doc.titleTokens.length > 0) {
    filter.titleTokens = { $in: doc.titleTokens };
  }

  return collection
    .find(filter, {
      projection: {
        title: 1,
        startTime: 1,
        location: 1,
        org: 1,
        sourceUrl: 1,
        sources: 1,
        description: 1,
        tags: 1,
        duplicateCount: 1,
      },
    })
    .limit(config.blocking.maxCandidates)
    .toArray();
}

/**
 * Build the update applied when an incoming listing is merged into an
 * existing canonical event.
 *
 * Merging is ENRICHING, never destructive: a second source that knows the
 * venue fills in a blank venue, but a source with a different opinion does
 * not overwrite one we already have. Sources are appended, de-duplicated by
 * (sourceId, sourceUrl), and tags are unioned so a document first seen from
 * a campus calendar still picks up `job-fair` when the career feed lists it.
 *
 * `duplicateCount` only moves when the merge brings a listing we had not
 * recorded before. Re-scraping the same listing from the same source URL is
 * not a duplicate, it is the same listing again, and counting it would let
 * the dedup rate climb with every scheduled run.
 *
 * @param {object} existing the stored canonical document
 * @param {object} incoming the new document
 * @param {object} score the matcher result
 * @param {Date} now
 * @returns {object} a MongoDB update document
 */
function buildMergeUpdate(existing, incoming, score, now) {
  const set = { updatedAt: now };

  // Fill only genuinely empty fields.
  for (const field of ["location", "org", "description"]) {
    const current = existing[field];
    if ((!current || current === "") && incoming[field]) {
      set[field] = incoming[field];
    }
  }

  const known = new Set(
    (existing.sources ?? []).map((s) => `${s.sourceId} ${s.sourceUrl}`)
  );
  const newSources = incoming.sources.filter(
    (s) => !known.has(`${s.sourceId} ${s.sourceUrl}`)
  );

  const newTags = (incoming.tags ?? []).filter((t) => !(existing.tags ?? []).includes(t));

  const update = { $set: set };

  const push = {};
  if (newSources.length > 0) {
    update.$inc = { duplicateCount: 1 };
    push.sources = { $each: newSources, $slice: -25 };
  }
  push.mergeLog = {
    $each: [
      {
        at: now,
        sourceId: incoming.sources[0]?.sourceId ?? "unknown",
        score: score.score,
        components: score.components,
      },
    ],
    // Bounded: the log is for debugging a merge decision, not an audit trail,
    // and an unbounded array would eventually blow the 16MB document limit.
    $slice: -20,
  };
  update.$push = push;

  if (newTags.length > 0) {
    update.$addToSet = { tags: { $each: newTags } };
  }

  return update;
}

/**
 * Ingest a single listing.
 *
 * @param {import('mongodb').Collection} collection
 * @param {object} input raw listing
 * @param {{now?: Date, config?: typeof DEDUPE_CONFIG}} [options]
 * @returns {Promise<{outcome: 'inserted'|'updated'|'merged', id: any,
 *                    dedupeKey: string, score?: number, matchedId?: any,
 *                    candidatesScored: number}>}
 */
async function ingestOne(collection, input, options = {}) {
  const now = options.now ?? new Date();
  const config = options.config ?? DEDUPE_CONFIG;
  const doc = toDocument(input, now);

  // --- Stage 1: exact ------------------------------------------------------
  const exact = await collection.findOne(
    { dedupeKey: doc.dedupeKey },
    { projection: { _id: 1, sources: 1, tags: 1, location: 1, org: 1, description: 1 } }
  );
  if (exact) {
    await collection.updateOne(
      { _id: exact._id },
      buildMergeUpdate(exact, doc, { score: 1, components: { exact: true } }, now)
    );
    return {
      outcome: "updated",
      id: exact._id,
      dedupeKey: doc.dedupeKey,
      score: 1,
      candidatesScored: 0,
    };
  }

  // --- Stage 2 + 3: block, then score -------------------------------------
  const candidates = await findCandidates(collection, doc, config);
  const match = bestMatch(doc, candidates, config);

  if (match && match.result.decision === "duplicate") {
    await collection.updateOne(
      { _id: match.candidate._id },
      buildMergeUpdate(match.candidate, doc, match.result, now)
    );
    return {
      outcome: "merged",
      id: match.candidate._id,
      matchedId: match.candidate._id,
      dedupeKey: doc.dedupeKey,
      score: match.result.score,
      candidatesScored: candidates.length,
    };
  }

  // A "review"-band match is recorded but NOT merged: the whole point of the
  // two-threshold design is that automatic merges stay high-precision.
  if (match && match.result.decision === "review") {
    doc.possibleDuplicateOf = match.candidate._id;
    doc.possibleDuplicateScore = match.result.score;
  }

  doc.createdAt = now;
  doc.mergeLog = [];

  try {
    const result = await collection.insertOne(doc);
    return {
      outcome: "inserted",
      id: result.insertedId,
      dedupeKey: doc.dedupeKey,
      score: match?.result.score,
      candidatesScored: candidates.length,
    };
  } catch (error) {
    // Concurrent writers can race between the findOne above and this insert.
    // The unique index is the arbiter; on collision, fold into the winner.
    if (error?.code === 11000) {
      const winner = await collection.findOne(
        { dedupeKey: doc.dedupeKey },
        { projection: { _id: 1, sources: 1, tags: 1, location: 1, org: 1, description: 1 } }
      );
      if (winner) {
        await collection.updateOne(
          { _id: winner._id },
          buildMergeUpdate(winner, doc, { score: 1, components: { race: true } }, now)
        );
        return {
          outcome: "updated",
          id: winner._id,
          dedupeKey: doc.dedupeKey,
          score: 1,
          candidatesScored: candidates.length,
        };
      }
    }
    throw error;
  }
}

/**
 * Ingest a batch of listings.
 *
 * Processed sequentially and deliberately so: two near-duplicate listings in
 * the same batch must be able to see each other. Running them concurrently
 * would let both miss the other's insert and store two copies, the exact
 * failure the pipeline exists to prevent.
 *
 * Only a ValidationError is a per-item failure. Anything else (the database
 * going away, a driver bug) is thrown out of the batch, because reporting it
 * as five hundred individual item failures would turn an outage into a 400.
 *
 * @param {import('mongodb').Collection} collection
 * @param {object[]} inputs
 * @param {{now?: Date, config?: typeof DEDUPE_CONFIG}} [options]
 * @returns {Promise<{inserted: number, updated: number, merged: number,
 *                    failed: number, results: object[], errors: object[]}>}
 */
async function ingestBatch(collection, inputs, options = {}) {
  const summary = {
    inserted: 0,
    updated: 0,
    merged: 0,
    failed: 0,
    results: [],
    errors: [],
  };

  for (let index = 0; index < inputs.length; index++) {
    try {
      const result = await ingestOne(collection, inputs[index], options);
      summary[result.outcome]++;
      summary.results.push({ index, ...result });
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      summary.failed++;
      summary.errors.push({
        index,
        message: error.message,
        details: error.details,
      });
    }
  }

  return summary;
}

module.exports = {
  MS_PER_DAY,
  ValidationError,
  dayBucket,
  dayBucketRange,
  exactKey,
  toDocument,
  normalizeTags,
  findCandidates,
  buildMergeUpdate,
  ingestOne,
  ingestBatch,
};
