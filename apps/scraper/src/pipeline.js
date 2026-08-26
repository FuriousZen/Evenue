"use strict";

/**
 * Scrape pipeline: run many sources concurrently with per-source failure
 * isolation, then post the harvested events to the API in batches.
 *
 * The central invariant is that ONE BAD SOURCE CANNOT BREAK THE RUN. A
 * university that returns a Cloudflare challenge, a feed that starts serving
 * HTML where ICS used to be, a site that hangs: each of those is recorded
 * as a per-source failure and every other source still ingests.
 */

const localist = require("./adapters/localist");
const tribe = require("./adapters/tribe");
const ics = require("./adapters/ics");
const html = require("./adapters/html");

const ADAPTER_IMPLS = Object.freeze({ localist, tribe, ics, html });

/**
 * Run an async mapper over items with bounded concurrency, preserving input
 * order in the output. Rejections are NOT propagated; the mapper is expected
 * to return a result object describing its own failure.
 *
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} mapper
 * @returns {Promise<R[]>}
 * @template T, R
 */
async function mapConcurrent(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const width = Math.max(1, Math.min(limit, items.length));

  const workers = Array.from({ length: width }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Validate a normalized event before it is allowed near the API.
 *
 * @param {object} event
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
function validateEvent(event) {
  if (!event || typeof event !== "object") return { ok: false, reason: "not-an-object" };
  if (typeof event.title !== "string" || event.title.trim().length < 3) {
    return { ok: false, reason: "title-too-short" };
  }
  if (event.title.length > 500) return { ok: false, reason: "title-too-long" };

  const start = Date.parse(event.startTime);
  if (!Number.isFinite(start)) return { ok: false, reason: "unparseable-start-time" };

  // Guard against feeds that emit sentinel dates (year 1970 / 9999).
  const year = new Date(start).getUTCFullYear();
  if (year < 2000 || year > 2100) return { ok: false, reason: "implausible-year" };

  if (typeof event.sourceUrl !== "string" || !/^https?:\/\//i.test(event.sourceUrl)) {
    return { ok: false, reason: "missing-or-invalid-source-url" };
  }
  if (event.endTime) {
    const end = Date.parse(event.endTime);
    if (Number.isFinite(end) && end < start) return { ok: false, reason: "end-before-start" };
  }
  return { ok: true };
}

/**
 * Stamp a source's registry tags onto an event it produced.
 *
 * Adapters emit only the tags the feed itself carries, and those are
 * whatever taxonomy each university happens to use. The registry tags
 * (`career`, `job-fair`, `student-org`, `campus`) are the cross-source
 * vocabulary, so they go onto every document the source yields; otherwise
 * `GET /events?tag=job-fair` could never find a job fair. Order is
 * registry tags first, then feed tags, with duplicates dropped.
 *
 * @param {object} source registry entry
 * @param {object} event normalized event
 * @returns {object} the event with merged tags
 */
function withSourceTags(source, event) {
  const merged = [];
  const seen = new Set();
  for (const list of [source.tags, event.tags]) {
    if (!Array.isArray(list)) continue;
    for (const tag of list) {
      if (typeof tag !== "string") continue;
      const trimmed = tag.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }
  return { ...event, tags: merged };
}

/**
 * Harvest one source. Never throws.
 *
 * @param {object} source registry entry
 * @param {{get: Function}} fetcher
 * @param {{windowDays?: number, maxEventsPerSource?: number, maxPages?: number}} [opts]
 * @returns {Promise<object>} per-source result record
 */
async function harvestSource(source, fetcher, opts = {}) {
  const { windowDays = 90, maxEventsPerSource = 500, maxPages = 5 } = opts;
  const startedAt = Date.now();
  const base = {
    sourceId: source.id,
    institution: source.institution,
    adapter: source.adapter,
    ok: false,
    events: [],
    rawCount: 0,
    validCount: 0,
    rejected: {},
    error: null,
    elapsedMs: 0,
  };

  const impl = ADAPTER_IMPLS[source.adapter];
  if (!impl) {
    return { ...base, error: { message: `no adapter "${source.adapter}"`, code: "ENOADAPTER" }, elapsedMs: 0 };
  }

  try {
    const result = await impl.fetchSource(source, fetcher, {
      days: windowDays,
      windowDays,
      maxPages,
    });

    const rejected = {};
    const valid = [];
    for (const event of result.events) {
      const check = validateEvent(event);
      if (check.ok) valid.push(withSourceTags(source, event));
      else rejected[check.reason] = (rejected[check.reason] ?? 0) + 1;
    }

    return {
      ...base,
      ok: true,
      events: valid.slice(0, maxEventsPerSource),
      rawCount: result.rawCount,
      validCount: valid.length,
      // Surfaced explicitly: a silently truncated feed makes every
      // downstream count (including the duplicate rate) quietly wrong,
      // because the events that were cut can never be matched against.
      truncated: valid.length > maxEventsPerSource,
      pagesFetched: result.pagesFetched,
      rejected,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ...base,
      error: {
        message: error?.message ?? String(error),
        code: error?.code ?? null,
        status: error?.status ?? null,
      },
      elapsedMs: Date.now() - startedAt,
    };
  }
}

/**
 * Harvest many sources concurrently.
 *
 * @param {object[]} sources
 * @param {{get: Function}} fetcher
 * @param {{concurrency?: number, windowDays?: number, maxEventsPerSource?: number,
 *          onProgress?: (result: object) => void}} [opts]
 * @returns {Promise<{results: object[], events: object[], summary: object}>}
 */
async function harvestAll(sources, fetcher, opts = {}) {
  const { concurrency = 6, onProgress } = opts;

  const results = await mapConcurrent(sources, concurrency, async (source) => {
    const result = await harvestSource(source, fetcher, opts);
    if (onProgress) onProgress(result);
    return result;
  });

  const events = results.flatMap((r) => r.events);
  const succeeded = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  return {
    results,
    events,
    summary: {
      sourcesAttempted: results.length,
      sourcesSucceeded: succeeded.length,
      sourcesFailed: failed.length,
      eventsHarvested: events.length,
      rawItemsSeen: results.reduce((sum, r) => sum + r.rawCount, 0),
      failures: failed.map((r) => ({
        sourceId: r.sourceId,
        code: r.error?.code ?? null,
        status: r.error?.status ?? null,
        message: r.error?.message ?? null,
      })),
    },
  };
}

/**
 * POST harvested events to the API in batches.
 *
 * @param {object[]} events
 * @param {{apiBase: string, batchSize?: number, post: Function}} opts
 * @returns {Promise<{sent: number, inserted: number, merged: number, failed: number,
 *                    batches: number, errors: object[]}>}
 */
async function publishEvents(events, opts) {
  const { apiBase, batchSize = 200, post } = opts;
  const stats = { sent: 0, inserted: 0, merged: 0, failed: 0, batches: 0, errors: [] };

  for (let offset = 0; offset < events.length; offset += batchSize) {
    const batch = events.slice(offset, offset + batchSize);
    stats.batches++;
    try {
      const response = await post(`${apiBase}/events/batch`, { events: batch });
      const body = response?.data ?? {};
      stats.sent += batch.length;
      stats.inserted += Number(body.inserted ?? 0);
      stats.merged += Number(body.merged ?? 0);
      stats.failed += Number(body.failed ?? 0);
    } catch (error) {
      stats.failed += batch.length;
      stats.errors.push({
        batchStart: offset,
        size: batch.length,
        status: error?.response?.status ?? error?.status ?? null,
        message: error?.message ?? String(error),
      });
    }
  }

  return stats;
}

module.exports = {
  ADAPTER_IMPLS,
  mapConcurrent,
  validateEvent,
  withSourceTags,
  harvestSource,
  harvestAll,
  publishEvents,
};
