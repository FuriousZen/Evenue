"use strict";

/**
 * iCalendar (RFC 5545) adapter.
 *
 * Parsing is done in-repo rather than via the `ical` package for two reasons:
 *
 *  1. `ical@0.8` returns `DTSTART;VALUE=DATE` values as local-midnight Date
 *     objects, which silently shifts all-day events by the host's UTC offset.
 *     Running the scraper in a container set to UTC and a laptop set to
 *     America/New_York then produces different `startTime` values for the
 *     same feed -- which is exactly the kind of drift the deduplicator then
 *     has to clean up.
 *  2. We only need VEVENT, and RFC 5545 line unfolding plus property parsing
 *     is small, testable and dependency-free.
 *
 * Handled: line unfolding, property parameters, escaped TEXT values,
 * UTC / floating / TZID-qualified DTSTART, and DATE-only values.
 *
 * NOT handled: RRULE expansion. Recurring rules are surfaced via the `rrule`
 * field and the event is emitted once at DTSTART, because expanding
 * recurrence correctly needs a full timezone database and is out of scope for
 * an aggregator that shows the next 90 days.
 */

/**
 * RFC 5545 section 3.1: a CRLF followed by a space or tab is a fold and must
 * be removed before parsing. Tolerates bare LF, which real feeds emit.
 *
 * @param {string} text
 * @returns {string[]} unfolded lines
 */
function unfold(text) {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n");
}

/**
 * Parse a content line into name, parameters and value.
 * `DTSTART;TZID=America/New_York:20260924T100000`
 *
 * @param {string} line
 * @returns {{name: string, params: Record<string,string>, value: string}|null}
 */
function parseLine(line) {
  if (!line || line.trim() === "") return null;
  const colon = findValueColon(line);
  if (colon === -1) return null;

  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);

  const segments = head.split(";");
  const name = segments[0].trim().toUpperCase();
  const params = {};
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf("=");
    if (eq === -1) continue;
    params[segment.slice(0, eq).trim().toUpperCase()] = stripQuotes(
      segment.slice(eq + 1).trim()
    );
  }
  return { name, params, value };
}

/**
 * Find the colon that separates head from value, ignoring colons inside
 * quoted parameter values (`DTSTART;TZID="Foo:Bar":2026...`).
 * @param {string} line
 * @returns {number}
 */
function findValueColon(line) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) return i;
  }
  return -1;
}

/** @param {string} s */
function stripQuotes(s) {
  return s.length >= 2 && s[0] === '"' && s.at(-1) === '"' ? s.slice(1, -1) : s;
}

/**
 * Unescape an RFC 5545 TEXT value: `\\n`, `\\,`, `\\;`, `\\\\`.
 * @param {string} value
 * @returns {string}
 */
function unescapeText(value) {
  return String(value ?? "")
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

/**
 * Parse an iCalendar date-time into an ISO instant.
 *
 * Three forms exist and they are NOT interchangeable:
 *   - `20260924T140000Z`  -> UTC instant
 *   - `20260924T140000`   -> "floating" local time, or TZID-qualified
 *   - `20260924`          -> DATE only (all-day)
 *
 * Without a full tz database we cannot resolve a TZID to an offset, so
 * TZID-qualified and floating values are interpreted as UTC and flagged via
 * the returned `precision`. That is a deliberate, documented approximation:
 * it keeps the result deterministic and host-independent (the alternative,
 * `new Date("20260924T140000")`, silently depends on the machine's zone),
 * and the deduplicator's time tolerance absorbs the residual offset for the
 * duplicate-detection path.
 *
 * @param {string} value
 * @param {Record<string,string>} [params]
 * @returns {{iso: string, allDay: boolean, precision: 'utc'|'assumed-utc'}|null}
 */
function parseIcsDate(value, params = {}) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;

  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    const date = buildUtc(+y, +m, +d, 0, 0, 0);
    return date === null
      ? null
      : { iso: date.toISOString(), allDay: true, precision: "utc" };
  }

  const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(raw);
  if (!dateTime) return null;
  const [, y, m, d, hh, mm, ss, zulu] = dateTime;
  const date = buildUtc(+y, +m, +d, +hh, +mm, +ss);
  if (date === null) return null;

  const isUtc = zulu === "Z";
  return {
    iso: date.toISOString(),
    allDay: params.VALUE === "DATE",
    precision: isUtc ? "utc" : "assumed-utc",
  };
}

/**
 * Build a UTC Date, rejecting out-of-range components.
 *
 * `Date.UTC` silently ROLLS OVER nonsense input: month 13 becomes January of
 * the next year, hour 99 becomes four days later. A malformed feed value like
 * `20261340T990000Z` would therefore produce a perfectly plausible-looking
 * 2027-02-13T03:00 event rather than an error, and we would store an event
 * that does not exist. Validate the components, then verify the round trip.
 *
 * @param {number} year
 * @param {number} month 1-12
 * @param {number} day 1-31
 * @param {number} hour 0-23
 * @param {number} minute 0-59
 * @param {number} second 0-60 (RFC 5545 permits a leap second)
 * @returns {Date|null}
 */
function buildUtc(year, month, day, hour, minute, second) {
  if (year < 1000 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 60) return null;

  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, Math.min(second, 59)));
  if (Number.isNaN(date.getTime())) return null;

  // Catch day-of-month overflow that survived the coarse range check
  // (e.g. 2026-02-31 rolls forward to 2026-03-03).
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date;
}

/**
 * Parse the VEVENT components out of an ICS document.
 *
 * @param {string} text
 * @returns {object[]} raw property maps, one per VEVENT
 */
function parseVEvents(text) {
  const lines = unfold(text);
  const events = [];
  let current = null;

  for (const line of lines) {
    const parsed = parseLine(line);
    if (!parsed) continue;

    if (parsed.name === "BEGIN" && parsed.value.toUpperCase() === "VEVENT") {
      current = {};
      continue;
    }
    if (parsed.name === "END" && parsed.value.toUpperCase() === "VEVENT") {
      if (current) events.push(current);
      current = null;
      continue;
    }
    if (!current) continue;

    // First occurrence wins; feeds occasionally repeat a property.
    if (!(parsed.name in current)) {
      current[parsed.name] = { value: parsed.value, params: parsed.params };
    }
  }

  return events;
}

/**
 * @param {object} raw a VEVENT property map
 * @param {{sourceName: string, sourceId: string, sourceUrl: string}} ctx
 * @returns {object|null}
 */
function normalizeEvent(raw, ctx) {
  const summary = unescapeText(raw.SUMMARY?.value ?? "");
  if (!summary) return null;

  const start = parseIcsDate(raw.DTSTART?.value, raw.DTSTART?.params);
  if (!start) return null;
  const end = raw.DTEND ? parseIcsDate(raw.DTEND.value, raw.DTEND.params) : null;

  const categories = unescapeText(raw.CATEGORIES?.value ?? "");
  const tags = categories
    ? categories.split(",").map((t) => t.trim()).filter(Boolean)
    : [];

  const url = unescapeText(raw.URL?.value ?? "") || ctx.sourceUrl;

  return {
    title: summary,
    description: unescapeText(raw.DESCRIPTION?.value ?? ""),
    startTime: start.iso,
    endTime: end ? end.iso : null,
    allDay: start.allDay,
    timePrecision: start.precision,
    location: unescapeText(raw.LOCATION?.value ?? ""),
    org: unescapeText(raw.ORGANIZER?.params?.CN ?? ""),
    tags,
    rrule: raw.RRULE?.value ?? null,
    sourceName: ctx.sourceName,
    sourceId: ctx.sourceId,
    sourceUrl: url,
    externalId: `${ctx.sourceId}:${unescapeText(raw.UID?.value ?? "") || `${summary}@${start.iso}`}`,
  };
}

/**
 * Parse a whole ICS document into normalized events.
 * @param {string} text
 * @param {{sourceName: string, sourceId: string, sourceUrl: string}} ctx
 * @returns {object[]}
 */
function normalizeIcsEvents(text, ctx) {
  const out = [];
  for (const raw of parseVEvents(text)) {
    const normalized = normalizeEvent(raw, ctx);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Fetch and normalize an ICS source.
 *
 * @param {object} source registry entry
 * @param {{get: Function}} fetcher
 * @param {{windowDays?: number}} [opts]
 * @returns {Promise<{events: object[], pagesFetched: number, rawCount: number}>}
 */
async function fetchSource(source, fetcher, opts = {}) {
  const response = await fetcher.get(source.url, {
    headers: { Accept: "text/calendar, text/plain;q=0.9, */*;q=0.5" },
    responseType: "text",
  });

  const body =
    typeof response.data === "string" ? response.data : String(response.data ?? "");

  if (!body.includes("BEGIN:VCALENDAR")) {
    const error = new Error(
      `${source.id}: response is not an iCalendar document (got ${body.slice(0, 60).replace(/\s+/g, " ")}...)`
    );
    error.code = "ENOTICAL";
    throw error;
  }

  const all = normalizeIcsEvents(body, {
    sourceName: source.name,
    sourceId: source.id,
    sourceUrl: source.url,
  });

  const events = opts.windowDays ? withinWindow(all, opts.windowDays) : all;
  return { events, pagesFetched: 1, rawCount: all.length };
}

/**
 * Keep only events starting within [now - 1 day, now + windowDays].
 * ICS feeds routinely carry years of history, which we do not want to ingest.
 *
 * @param {object[]} events
 * @param {number} windowDays
 * @param {Date} [now] injectable for tests
 * @returns {object[]}
 */
function withinWindow(events, windowDays, now = new Date()) {
  const lower = now.getTime() - 24 * 60 * 60 * 1000;
  const upper = now.getTime() + windowDays * 24 * 60 * 60 * 1000;
  return events.filter((e) => {
    const t = Date.parse(e.startTime);
    return Number.isFinite(t) && t >= lower && t <= upper;
  });
}

module.exports = {
  unfold,
  buildUtc,
  parseLine,
  unescapeText,
  parseIcsDate,
  parseVEvents,
  normalizeEvent,
  normalizeIcsEvents,
  withinWindow,
  fetchSource,
};
