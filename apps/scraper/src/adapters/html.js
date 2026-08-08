"use strict";

/**
 * Generic HTML adapter (Cheerio).
 *
 * This is the fallback for sources with no machine-readable feed. It is
 * deliberately the LAST resort in the registry: HTML scraping is brittle,
 * and every source that offers Localist JSON, a Tribe REST endpoint, or an
 * ICS export should use those adapters instead.
 *
 * Two structured-data paths are tried before falling back to CSS selectors,
 * because a surprising number of university sites emit schema.org markup:
 *
 *  1. JSON-LD `<script type="application/ld+json">` with `@type: Event`
 *  2. The Events Calendar's server-rendered list markup
 *  3. Generic article/card heuristics
 *
 * Unlike the previous implementation, an unparseable date is a REJECTED
 * event, not an event silently dated "now + 7 days". Fabricating a start time
 * pollutes the store with events that never happen and makes every downstream
 * metric meaningless.
 */

const cheerio = require("cheerio");
const { decodeEntities, stripHtml } = require("../util/text");

/**
 * Extract schema.org Events from JSON-LD blocks.
 * @param {import('cheerio').CheerioAPI} $
 * @returns {object[]} raw schema.org Event objects
 */
function extractJsonLd($) {
  const out = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const text = $(el).contents().text();
    if (!text || text.trim() === "") return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return; // Malformed JSON-LD is common; skip rather than fail the source.
    }
    collectEvents(parsed, out);
  });
  return out;
}

/**
 * Walk a JSON-LD value collecting anything whose @type is Event-ish.
 * Handles bare objects, arrays and `@graph` containers.
 *
 * @param {unknown} node
 * @param {object[]} out
 * @param {number} [depth]
 */
function collectEvents(node, out, depth = 0) {
  if (depth > 6 || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectEvents(item, out, depth + 1);
    return;
  }
  const type = node["@type"];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((t) => typeof t === "string" && /event$/i.test(t))) {
    out.push(node);
  }
  if (node["@graph"]) collectEvents(node["@graph"], out, depth + 1);
  if (node.itemListElement) collectEvents(node.itemListElement, out, depth + 1);
  if (node.item) collectEvents(node.item, out, depth + 1);
}

/**
 * @param {object} node schema.org Event
 * @param {{sourceName: string, sourceId: string, sourceUrl: string}} ctx
 * @returns {object|null}
 */
function normalizeJsonLdEvent(node, ctx) {
  const title = decodeEntities(String(node.name ?? "")).trim();
  if (!title) return null;

  const start = toIso(node.startDate);
  if (!start) return null;

  return {
    title,
    description: stripHtml(node.description ?? ""),
    startTime: start,
    endTime: toIso(node.endDate),
    location: formatSchemaLocation(node.location),
    org: decodeEntities(String(node.organizer?.name ?? "")).trim(),
    tags: ["html", "jsonld"],
    sourceName: ctx.sourceName,
    sourceId: ctx.sourceId,
    sourceUrl: absolute(node.url, ctx.sourceUrl) ?? ctx.sourceUrl,
    externalId: `${ctx.sourceId}:${node["@id"] ?? node.url ?? `${title}@${start}`}`,
  };
}

/** @param {unknown} location */
function formatSchemaLocation(location) {
  if (!location) return "";
  if (typeof location === "string") return decodeEntities(location).trim();
  if (Array.isArray(location)) return formatSchemaLocation(location[0]);
  const name = typeof location.name === "string" ? location.name : "";
  const address =
    typeof location.address === "string"
      ? location.address
      : [location.address?.streetAddress, location.address?.addressLocality]
          .filter((p) => typeof p === "string" && p)
          .join(", ");
  return decodeEntities([name, address].filter(Boolean).join(", ")).trim();
}

/**
 * Parse a date that we did not author. Returns null rather than guessing --
 * a null start time drops the event, which is correct.
 * @param {unknown} value
 * @returns {string|null}
 */
function toIso(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const date = new Date(value.trim());
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** @param {unknown} href @param {string} base */
function absolute(href, base) {
  if (typeof href !== "string" || href.trim() === "") return null;
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}

/** Selector sets for The Events Calendar's server-rendered list view. */
const TRIBE_SELECTORS = {
  item: ".tribe-events-calendar-list__event, .tribe-events-calendar-day__event, article.tribe-events-calendar-list__event",
  title: ".tribe-events-calendar-list__event-title a, .tribe-events-calendar-day__event-title a, h3 a",
  datetime: "time[datetime]",
  venue: ".tribe-events-calendar-list__event-venue, .tribe-events-calendar-day__event-venue, .tribe-events-venue-details",
};

/**
 * @param {import('cheerio').CheerioAPI} $
 * @param {{sourceName: string, sourceId: string, sourceUrl: string}} ctx
 * @returns {object[]}
 */
function extractTribeMarkup($, ctx) {
  const out = [];
  $(TRIBE_SELECTORS.item).each((_, el) => {
    const node = $(el);
    const link = node.find(TRIBE_SELECTORS.title).first();
    const title = decodeEntities(link.text()).trim();
    const href = link.attr("href");
    if (!title || !href) return;

    const datetime = node.find(TRIBE_SELECTORS.datetime).first().attr("datetime");
    const start = toIso(datetime);
    if (!start) return; // No trustworthy date -> not an event we can store.

    out.push({
      title,
      description: "",
      startTime: start,
      endTime: null,
      location: decodeEntities(node.find(TRIBE_SELECTORS.venue).first().text()).trim(),
      org: "",
      tags: ["html", "tribe-markup"],
      sourceName: ctx.sourceName,
      sourceId: ctx.sourceId,
      sourceUrl: absolute(href, ctx.sourceUrl) ?? ctx.sourceUrl,
      externalId: `${ctx.sourceId}:${absolute(href, ctx.sourceUrl) ?? title}`,
    });
  });
  return out;
}

/**
 * Parse an HTML document into normalized events, trying the most reliable
 * extraction strategy first.
 *
 * @param {string} html
 * @param {{sourceName: string, sourceId: string, sourceUrl: string}} ctx
 * @returns {{events: object[], strategy: string}}
 */
function parseHtml(html, ctx) {
  const $ = cheerio.load(html);

  const jsonLd = extractJsonLd($)
    .map((node) => normalizeJsonLdEvent(node, ctx))
    .filter(Boolean);
  if (jsonLd.length > 0) return { events: dedupeByExternalId(jsonLd), strategy: "json-ld" };

  const tribe = extractTribeMarkup($, ctx);
  if (tribe.length > 0) return { events: dedupeByExternalId(tribe), strategy: "tribe-markup" };

  return { events: [], strategy: "none" };
}

/** @param {object[]} events */
function dedupeByExternalId(events) {
  const seen = new Set();
  return events.filter((e) => {
    if (seen.has(e.externalId)) return false;
    seen.add(e.externalId);
    return true;
  });
}

/**
 * Fetch and normalize an HTML source.
 *
 * @param {object} source registry entry
 * @param {{get: Function}} fetcher
 * @returns {Promise<{events: object[], pagesFetched: number, rawCount: number, strategy: string}>}
 */
async function fetchSource(source, fetcher) {
  const response = await fetcher.get(source.url, {
    headers: { Accept: "text/html,application/xhtml+xml" },
    responseType: "text",
  });
  const html =
    typeof response.data === "string" ? response.data : String(response.data ?? "");
  const { events, strategy } = parseHtml(html, {
    sourceName: source.name,
    sourceId: source.id,
    sourceUrl: source.url,
  });
  return { events, pagesFetched: 1, rawCount: events.length, strategy };
}

module.exports = {
  TRIBE_SELECTORS,
  extractJsonLd,
  collectEvents,
  normalizeJsonLdEvent,
  formatSchemaLocation,
  extractTribeMarkup,
  parseHtml,
  toIso,
  absolute,
  fetchSource,
};
