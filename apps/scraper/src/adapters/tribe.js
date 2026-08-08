"use strict";

/**
 * "The Events Calendar" (StellarWP / Modern Tribe) WordPress adapter.
 *
 * REST root: `BASE/wp-json/tribe/events/v1/events`
 *
 * Verified response shape (live, against events.illinoisstate.edu,
 * studentaffairs.unc.edu and events.ucsc.edu):
 *
 *   {
 *     "events": [ { title, description, excerpt, url,
 *                   start_date: "YYYY-MM-DD HH:MM:SS",   // LOCAL wall clock
 *                   end_date:   "YYYY-MM-DD HH:MM:SS",
 *                   utc_start_date, utc_end_date,
 *                   timezone: "America/New_York",
 *                   venue: {} | { venue, address, city, state, zip },
 *                   organizer: [ { organizer } ],
 *                   categories: [ { name, slug } ], tags: [...] } ],
 *     "total": 24, "total_pages": 1, "next_rest_url": "..."
 *   }
 *
 * Three documented behaviours this adapter relies on:
 *
 *  1. `per_page` is hard-capped at 50 server-side. Asking for 100 silently
 *     returns 50, so pagination must not assume the requested size.
 *  2. `start_date`/`end_date` are LOCAL wall-clock strings with no offset;
 *     the zone lives in the sibling `timezone` field. We store
 *     `utc_start_date` instead, which is unambiguous.
 *  3. `venue` is `[]` (an empty array, not null) when unset, so it must be
 *     type-checked before property access; `organizer` is always an array.
 *
 * Docs: https://theeventscalendar.com/knowledgebase/event-tickets-rest-api/
 *       plus the live OpenAPI document at BASE/wp-json/tribe/events/v1/doc
 */

const { decodeEntities, stripHtml, firstNonEmpty } = require("../util/text");

/** Server-side hard cap; requesting more is silently clamped. */
const MAX_PER_PAGE = 50;

/**
 * @param {string} baseUrl
 * @param {{page?: number, perPage?: number, categories?: string[], startDate?: string}} opts
 * @returns {string}
 */
function buildUrl(baseUrl, opts = {}) {
  const { page = 1, perPage = MAX_PER_PAGE, categories = [], startDate } = opts;
  const params = new URLSearchParams();
  params.set("page", String(page));
  params.set("per_page", String(Math.min(perPage, MAX_PER_PAGE)));
  if (startDate) params.set("start_date", startDate);
  if (categories.length > 0) params.set("categories", categories.join(","));
  return `${baseUrl}/wp-json/tribe/events/v1/events?${params.toString()}`;
}

/**
 * `utc_start_date` is "YYYY-MM-DD HH:MM:SS" with an implicit UTC zone. The
 * space separator and missing "Z" make `new Date()` behaviour
 * implementation-defined, so normalize to a real ISO instant first.
 *
 * @param {unknown} value
 * @returns {string|null} ISO-8601 instant, or null
 */
function parseUtcTimestamp(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const iso = `${value.trim().replace(" ", "T")}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Flatten a Tribe venue object into a single location string.
 * @param {unknown} venue
 * @returns {string}
 */
function formatVenue(venue) {
  if (!venue || Array.isArray(venue) || typeof venue !== "object") return "";
  const parts = [venue.venue, venue.address, venue.city, venue.state]
    .map((p) => (typeof p === "string" ? decodeEntities(p).trim() : ""))
    .filter(Boolean);
  // De-duplicate: many sites repeat the venue name inside the address.
  const seen = new Set();
  return parts.filter((p) => (seen.has(p) ? false : (seen.add(p), true))).join(", ");
}

/**
 * @param {unknown} organizer array of organizer objects
 * @returns {string}
 */
function formatOrganizer(organizer) {
  if (!Array.isArray(organizer) || organizer.length === 0) return "";
  const name = organizer[0]?.organizer;
  return typeof name === "string" ? decodeEntities(name).trim() : "";
}

/**
 * @param {object} event a Tribe event object
 * @param {{sourceName: string, sourceId: string, baseUrl: string}} ctx
 * @returns {object|null}
 */
function normalizeEvent(event, ctx) {
  if (!event || typeof event !== "object") return null;

  const title = decodeEntities(String(event.title ?? "")).trim();
  if (!title) return null;

  const startTime =
    parseUtcTimestamp(event.utc_start_date) ?? parseUtcTimestamp(event.start_date);
  if (!startTime) return null;

  const endTime =
    parseUtcTimestamp(event.utc_end_date) ?? parseUtcTimestamp(event.end_date);

  const tags = [];
  for (const list of [event.categories, event.tags]) {
    if (!Array.isArray(list)) continue;
    for (const term of list) {
      const name = typeof term?.name === "string" ? decodeEntities(term.name).trim() : "";
      if (name) tags.push(name);
    }
  }

  return {
    title,
    description: stripHtml(firstNonEmpty(event.excerpt, event.description, "")),
    startTime,
    endTime,
    location: formatVenue(event.venue),
    org: formatOrganizer(event.organizer),
    tags: [...new Set(tags)],
    sourceName: ctx.sourceName,
    sourceId: ctx.sourceId,
    sourceUrl: firstNonEmpty(event.url, event.rest_url, ctx.baseUrl),
    externalId: `${ctx.sourceId}:${event.id ?? event.slug ?? startTime}`,
  };
}

/**
 * Fetch and normalize a Tribe source.
 *
 * @param {object} source registry entry
 * @param {{get: Function}} fetcher
 * @param {{maxPages?: number, perPage?: number, categories?: string[]}} [opts]
 * @returns {Promise<{events: object[], pagesFetched: number, rawCount: number}>}
 */
async function fetchSource(source, fetcher, opts = {}) {
  const { maxPages = 4, perPage = MAX_PER_PAGE } = opts;
  const categories = opts.categories ?? source.categories ?? [];
  const ctx = {
    sourceName: source.name,
    sourceId: source.id,
    baseUrl: source.baseUrl,
  };

  const events = [];
  let rawCount = 0;
  let pagesFetched = 0;

  for (let page = 1; page <= maxPages; page++) {
    const url = buildUrl(source.baseUrl, { page, perPage, categories });
    let response;
    try {
      response = await fetcher.get(url, { headers: { Accept: "application/json" } });
    } catch (error) {
      // Tribe answers 400 (not an empty list) when you page past the end.
      // That is a normal terminating condition, not a source failure.
      if (page > 1 && error?.status === 400) break;
      throw error;
    }
    pagesFetched++;

    const body = response.data;
    const list = Array.isArray(body?.events) ? body.events : [];
    rawCount += list.length;
    for (const event of list) {
      const normalized = normalizeEvent(event, ctx);
      if (normalized) events.push(normalized);
    }

    const totalPages = Number(body?.total_pages);
    if (list.length === 0) break;
    if (Number.isFinite(totalPages) && page >= totalPages) break;
  }

  return { events, pagesFetched, rawCount };
}

module.exports = {
  MAX_PER_PAGE,
  buildUrl,
  parseUtcTimestamp,
  formatVenue,
  formatOrganizer,
  normalizeEvent,
  fetchSource,
};
