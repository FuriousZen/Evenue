"use strict";

/**
 * Localist / Concept3D adapter.
 *
 * Localist powers `calendar.<school>.edu` at a large number of US
 * universities and exposes a stable JSON API at `/api/2/events`.
 *
 * Response shape (verified live against calendar.unc.edu, calendar.mit.edu,
 * events.cornell.edu and calendar.northeastern.edu):
 *
 *   {
 *     "events": [ { "event": { id, title, description_text, location,
 *                              location_name, url, localist_url,
 *                              event_instances: [ { event_instance:
 *                                { start, end, all_day } } ],
 *                              filters: {...}, tags: [...] } } ],
 *     "page":  { "current": 1, "size": 100, "total": 5 },
 *     "date":  { "first": "...", "last": "..." }
 *   }
 *
 * Two things about this API bite people, so they are handled explicitly here:
 *
 *  1. `page.total` is the number of PAGES, not the number of events. Treating
 *     it as an event count produces wildly wrong pagination.
 *  2. `event.url` is the *external* link and is frequently null; the canonical
 *     permalink is `event.localist_url`.
 *
 * Docs: https://developer.localist.com/doc/api
 */

const { decodeEntities, stripHtml, firstNonEmpty } = require("../util/text");

/** Localist caps `pp` at 100. */
const MAX_PER_PAGE = 100;

/**
 * Build the paged API URL.
 * @param {string} baseUrl
 * @param {{days?: number, page?: number, perPage?: number, types?: (string|number)[]}} opts
 * @returns {string}
 */
function buildUrl(baseUrl, opts = {}) {
  const { days = 90, page = 1, perPage = MAX_PER_PAGE, types = [] } = opts;
  const params = new URLSearchParams();
  params.set("days", String(days));
  params.set("pp", String(Math.min(perPage, MAX_PER_PAGE)));
  params.set("page", String(page));
  // Localist wants repeated bracketed keys for the type filter; the plain
  // `type=` form is silently ignored.
  for (const type of types) params.append("type[]", String(type));
  return `${baseUrl}/api/2/events?${params.toString()}`;
}

/**
 * Convert one Localist event wrapper into zero or more normalized events.
 *
 * A Localist event can carry several `event_instances` (a recurring series).
 * Each instance is a distinct occurrence and becomes its own event, because
 * downstream a user searching "this week" wants the occurrence, not the
 * series.
 *
 * @param {object} wrapper an element of the `events` array
 * @param {{sourceName: string, sourceId: string, baseUrl: string}} ctx
 * @returns {object[]}
 */
function normalizeEvent(wrapper, ctx) {
  const event = wrapper?.event;
  if (!event || typeof event !== "object") return [];

  const title = decodeEntities(String(event.title ?? "")).trim();
  if (!title) return [];

  const permalink = firstNonEmpty(event.localist_url, event.url, ctx.baseUrl);
  const location = decodeEntities(
    firstNonEmpty(event.location_name, event.location, "")
  ).trim();

  const description = stripHtml(
    firstNonEmpty(event.description_text, event.description, "")
  );

  const org = decodeEntities(extractDepartment(event)).trim();
  const tags = Array.isArray(event.tags)
    ? event.tags.map((t) => String(t)).filter(Boolean)
    : [];

  const instances = Array.isArray(event.event_instances)
    ? event.event_instances
    : [];

  const out = [];
  for (const wrapped of instances) {
    const instance = wrapped?.event_instance;
    if (!instance?.start) continue;
    const start = new Date(instance.start);
    if (Number.isNaN(start.getTime())) continue;

    const end = instance.end ? new Date(instance.end) : null;

    out.push({
      title,
      description,
      startTime: start.toISOString(),
      endTime: end && !Number.isNaN(end.getTime()) ? end.toISOString() : null,
      location,
      org,
      tags,
      sourceName: ctx.sourceName,
      sourceId: ctx.sourceId,
      sourceUrl: permalink,
      externalId: `${ctx.sourceId}:${event.id}:${instance.id ?? instance.start}`,
    });
  }
  return out;
}

/**
 * Localist exposes organizing units through the per-instance `filters` object,
 * whose *keys* differ per school (`departments`, `event_department`, ...). We
 * take the first filter set that looks department-ish rather than hard-coding
 * one school's taxonomy.
 *
 * @param {object} event
 * @returns {string}
 */
function extractDepartment(event) {
  const filters = event?.filters;
  if (!filters || typeof filters !== "object") return "";
  const key = Object.keys(filters).find((k) => /department|group|college|school/i.test(k));
  if (!key) return "";
  const value = filters[key];
  if (Array.isArray(value) && value.length > 0) {
    return String(value[0]?.name ?? "");
  }
  return "";
}

/**
 * Fetch and normalize a Localist source.
 *
 * @param {object} source registry entry
 * @param {{get: Function}} fetcher
 * @param {{days?: number, maxPages?: number, perPage?: number}} [opts]
 * @returns {Promise<{events: object[], pagesFetched: number, rawCount: number}>}
 */
async function fetchSource(source, fetcher, opts = {}) {
  const { days = 90, maxPages = 5, perPage = MAX_PER_PAGE } = opts;
  const ctx = {
    sourceName: source.name,
    sourceId: source.id,
    baseUrl: source.baseUrl,
  };

  const events = [];
  let rawCount = 0;
  let pagesFetched = 0;

  for (let page = 1; page <= maxPages; page++) {
    const url = buildUrl(source.baseUrl, { days, page, perPage, types: source.types });
    const response = await fetcher.get(url, { headers: { Accept: "application/json" } });
    pagesFetched++;

    const body = response.data;
    const list = Array.isArray(body?.events) ? body.events : [];
    rawCount += list.length;
    for (const wrapper of list) events.push(...normalizeEvent(wrapper, ctx));

    // `page.total` is a PAGE count, not an event count.
    const totalPages = Number(body?.page?.total);
    if (list.length < perPage) break;
    if (Number.isFinite(totalPages) && page >= totalPages) break;
  }

  return { events, pagesFetched, rawCount };
}

module.exports = {
  MAX_PER_PAGE,
  buildUrl,
  normalizeEvent,
  extractDepartment,
  fetchSource,
};
