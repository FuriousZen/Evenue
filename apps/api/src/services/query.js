"use strict";

/**
 * Read-side query construction for GET /events.
 *
 * Kept separate from the route so the filter/sort logic is unit-testable
 * without HTTP, and so `scripts/query-bench.js` can run `explain()` against
 * exactly the queries the API issues rather than an approximation of them.
 */

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MAX_SKIP = 10_000;

class QueryError extends Error {
  constructor(message) {
    super(message);
    this.name = "QueryError";
    this.status = 400;
  }
}

/**
 * Parse and clamp query-string parameters.
 *
 * Express 5 makes `req.query` a getter with the "simple" parser, so values
 * arrive as strings (or arrays of strings) and never as nested objects.
 * Everything here therefore treats input as untrusted strings.
 *
 * `tag` may be repeated (`?tag=job-fair&tag=career`), in which case every
 * tag must be present. Express hands a repeated key over as an array.
 *
 * @param {Record<string, unknown>} raw
 * @param {Date} [now]
 * @returns {{limit: number, skip: number, q: string, sourceName: string,
 *            tags: string[], org: string, range: string, from: Date|null,
 *            to: Date|null, sort: string}}
 */
function parseParams(raw = {}, now = new Date()) {
  const limit = clampInt(raw.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
  const skip = clampInt(raw.skip, 0, 0, MAX_SKIP);

  const q = text(raw.q, 200);
  const sourceName = text(raw.sourceName, 200);
  const tags = textList(raw.tag, 60, 5);
  const org = text(raw.org, 200);
  const range = text(raw.range, 10) || "30";

  const from = raw.from ? parseDate(raw.from, "from") : null;
  const to = raw.to ? parseDate(raw.to, "to") : null;
  if (from && to && to < from) throw new QueryError("`to` must not precede `from`");

  const requestedSort = text(raw.sort, 20);

  // Default sort depends on whether this is a SEARCH or a BROWSE.
  //
  // `$text: {$search: "career fair"}` is an OR over the terms, so sorting a
  // search by start time surfaces whatever happens to be soonest and merely
  // contains "career" ("Weekend with Shakespeare" as the top hit for "career
  // fair"). Ranking by textScore puts documents matching both terms first,
  // which is what a search box is expected to do. Browsing with no query
  // still defaults to chronological.
  const validSort = ["startTime", "-startTime", "relevance"].includes(requestedSort)
    ? requestedSort
    : null;
  const sort = validSort ?? (q ? "relevance" : "startTime");

  if (sort === "relevance" && !q) {
    throw new QueryError("sort=relevance requires a `q` parameter");
  }

  return { limit, skip, q, sourceName, tags, org, range, from, to, sort, now };
}

/** @param {unknown} value @param {string} name */
function parseDate(value, name) {
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new QueryError(`\`${name}\` is not a valid date`);
  return date;
}

/** @param {unknown} value @param {number} max */
function text(value, max) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

/**
 * A string or array-of-strings parameter as a de-duplicated list. Anything
 * that is not a string (an object smuggled in through the query parser, for
 * instance) is dropped rather than coerced.
 *
 * @param {unknown} value
 * @param {number} max per-item length cap
 * @param {number} maxItems
 * @returns {string[]}
 */
function textList(value, max, maxItems) {
  const raw = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of raw) {
    const cleaned = text(item, max);
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** @param {unknown} value @param {number} fallback @param {number} min @param {number} max */
function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Build the MongoDB filter for a parsed parameter set.
 *
 * @param {ReturnType<typeof parseParams>} params
 * @returns {object}
 */
function buildFilter(params) {
  const filter = {};

  if (params.q) filter.$text = { $search: params.q };
  if (params.sourceName) filter.sourceName = params.sourceName;
  // A single tag stays an equality match so the (tags, startTime) index is
  // used exactly as before; several tags become $all over the same index.
  if (params.tags.length === 1) filter.tags = params.tags[0];
  else if (params.tags.length > 1) filter.tags = { $all: params.tags };
  if (params.org) filter.org = params.org;

  // Explicit from/to wins over the `range` shorthand.
  if (params.from || params.to) {
    filter.startTime = {};
    if (params.from) filter.startTime.$gte = params.from;
    if (params.to) filter.startTime.$lte = params.to;
  } else if (params.range !== "all") {
    const days = Number.parseInt(params.range, 10);
    if (Number.isFinite(days)) {
      filter.startTime = {
        $gte: params.now,
        $lte: new Date(params.now.getTime() + days * 24 * 60 * 60 * 1000),
      };
    }
  }

  return filter;
}

/**
 * Build the sort specification.
 *
 * `relevance` uses `$meta: "textScore"`, which requires the matching
 * projection; see `buildProjection`. Mongo rejects a textScore sort without
 * it, so the two must stay in step.
 *
 * @param {ReturnType<typeof parseParams>} params
 * @returns {object}
 */
function buildSort(params) {
  if (params.sort === "relevance") return { score: { $meta: "textScore" }, startTime: 1 };
  if (params.sort === "-startTime") return { startTime: -1 };
  return { startTime: 1 };
}

/**
 * @param {ReturnType<typeof parseParams>} params
 * @returns {object}
 */
function buildProjection(params) {
  const projection = {
    title: 1,
    description: 1,
    startTime: 1,
    endTime: 1,
    location: 1,
    org: 1,
    tags: 1,
    sourceName: 1,
    sourceUrl: 1,
    sources: 1,
    duplicateCount: 1,
    createdAt: 1,
    updatedAt: 1,
    // Deliberately NOT returned: titleTokens, canonicalTitle, dayBucket,
    // dedupeKey and mergeLog are internal pipeline state, not API surface.
  };
  if (params.sort === "relevance") projection.score = { $meta: "textScore" };
  return projection;
}

/**
 * Run a search.
 *
 * @param {import('mongodb').Collection} collection
 * @param {Record<string, unknown>} rawParams
 * @param {{now?: Date, withTotal?: boolean}} [options]
 * @returns {Promise<{events: object[], count: number, total?: number,
 *                    limit: number, skip: number, tookMs: number}>}
 */
async function search(collection, rawParams, options = {}) {
  const startedAt = process.hrtime.bigint();
  const params = parseParams(rawParams, options.now ?? new Date());
  const filter = buildFilter(params);

  const cursor = collection
    .find(filter, { projection: buildProjection(params) })
    .sort(buildSort(params))
    .skip(params.skip)
    .limit(params.limit);

  const events = await cursor.toArray();

  const result = {
    events,
    count: events.length,
    limit: params.limit,
    skip: params.skip,
    tookMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
  };

  // countDocuments on a $text filter is expensive and the dashboard does not
  // need it for paging, so it is opt-in rather than default.
  if (options.withTotal) {
    result.total = await collection.countDocuments(filter);
  }

  return result;
}

/**
 * Explain a search, for the perf benchmark.
 * @param {import('mongodb').Collection} collection
 * @param {Record<string, unknown>} rawParams
 * @param {{now?: Date, verbosity?: string}} [options]
 * @returns {Promise<object>}
 */
async function explain(collection, rawParams, options = {}) {
  const params = parseParams(rawParams, options.now ?? new Date());
  return collection
    .find(buildFilter(params), { projection: buildProjection(params) })
    .sort(buildSort(params))
    .skip(params.skip)
    .limit(params.limit)
    .explain(options.verbosity ?? "executionStats");
}

module.exports = {
  MAX_LIMIT,
  DEFAULT_LIMIT,
  MAX_SKIP,
  QueryError,
  parseParams,
  buildFilter,
  buildSort,
  buildProjection,
  search,
  explain,
};
