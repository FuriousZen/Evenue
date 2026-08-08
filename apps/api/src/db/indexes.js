"use strict";

/**
 * Index definitions for the `events` collection.
 *
 * Kept as data so that `scripts/query-bench.js` can assert that every query
 * path the API actually serves is covered by one of these, and so the same
 * definitions are used by the integration tests and by production startup.
 *
 * MongoDB permits exactly ONE text index per collection, so the search index
 * is a single compound text index across the four searchable fields rather
 * than four separate ones.
 */

const EVENT_INDEXES = Object.freeze([
  {
    name: "uniq_dedupeKey",
    key: { dedupeKey: 1 },
    options: { unique: true },
    purpose:
      "Exact-match fast path. An identical re-scrape of an unchanged listing " +
      "resolves in one indexed lookup without ever entering the fuzzy path.",
  },
  {
    name: "startTime_1",
    key: { startTime: 1 },
    options: {},
    purpose:
      "Upcoming-events window (`startTime` range) plus the default sort. " +
      "Serves GET /events with no filters using an index scan and no in-memory sort.",
  },
  {
    name: "block_day_tokens",
    key: { dayBucket: 1, titleTokens: 1 },
    options: {},
    purpose:
      "Deduplication blocking key. Candidate generation queries " +
      "{dayBucket: {$in: [d-1, d, d+1]}, titleTokens: {$in: tokens}}, which " +
      "this compound multikey index answers directly. This is what keeps " +
      "ingestion from degrading to an O(n) scan per incoming event.",
  },
  {
    name: "sourceName_startTime",
    key: { sourceName: 1, startTime: 1 },
    options: {},
    purpose: "GET /events?sourceName=... with the default startTime sort.",
  },
  {
    name: "tags_startTime",
    key: { tags: 1, startTime: 1 },
    options: {},
    purpose: "GET /events?tag=... with the default startTime sort.",
  },
  {
    name: "sources_sourceId",
    key: { "sources.sourceId": 1 },
    options: {},
    purpose: "Provenance lookups: which canonical events did source X contribute to?",
  },
  {
    name: "event_text_search",
    key: { title: "text", description: "text", location: "text", org: "text" },
    options: {
      weights: { title: 10, org: 4, location: 2, description: 1 },
      default_language: "english",
    },
    purpose:
      "Full-text search for GET /events?q=... Title is weighted highest " +
      "because a query almost always names the event, not its blurb.",
  },
]);

/**
 * Create every index. Idempotent: `createIndex` is a no-op when an identical
 * index already exists.
 *
 * Note on `background`: the option still exists in the driver's typings but
 * the SERVER has ignored it since MongoDB 4.2, where all index builds moved
 * to the optimized build process. It is deliberately not set here.
 *
 * @param {import('mongodb').Collection} collection
 * @returns {Promise<string[]>} created index names
 */
async function ensureIndexes(collection) {
  const created = [];
  for (const index of EVENT_INDEXES) {
    const name = await collection.createIndex(index.key, {
      name: index.name,
      ...index.options,
    });
    created.push(name);
  }
  return created;
}

module.exports = { EVENT_INDEXES, ensureIndexes };
