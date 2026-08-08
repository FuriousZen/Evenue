import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const localist = require("../../src/adapters/localist.js");
const tribe = require("../../src/adapters/tribe.js");
const ics = require("../../src/adapters/ics.js");
const html = require("../../src/adapters/html.js");
const { decodeEntities, stripHtml, firstNonEmpty, truncate } = require("../../src/util/text.js");

const CTX = { sourceName: "Test Calendar", sourceId: "test-src", baseUrl: "https://x.edu", sourceUrl: "https://x.edu/cal" };

/** A fetcher stub that returns canned responses keyed by URL substring. */
function stubFetcher(pages) {
  let calls = 0;
  return {
    calls: () => calls,
    async get(url) {
      calls++;
      const match = pages.find((p) => url.includes(p.match));
      if (!match) throw Object.assign(new Error(`unexpected url ${url}`), { status: 404 });
      if (match.throw) throw match.throw;
      return { data: match.data, status: 200, headers: match.headers ?? {}, url, attempts: 1, elapsedMs: 1 };
    },
  };
}

describe("util/text", () => {
  it("decodes named, decimal and hex entities", () => {
    expect(decodeEntities("Arts &amp; Sciences")).toBe("Arts & Sciences");
    expect(decodeEntities("Arts &#038; Sciences")).toBe("Arts & Sciences");
    expect(decodeEntities("Arts &#x26; Sciences")).toBe("Arts & Sciences");
  });

  it("handles WordPress double encoding", () => {
    expect(decodeEntities("Arts &amp;#038; Sciences")).toBe("Arts & Sciences");
  });

  it("leaves unknown entities alone rather than mangling them", () => {
    expect(decodeEntities("a &notarealentity; b")).toBe("a &notarealentity; b");
  });

  it("strips tags and collapses whitespace, keeping block boundaries", () => {
    expect(stripHtml("<p>Hello</p><p>World</p>")).toBe("Hello World");
    expect(stripHtml("<script>evil()</script>Safe")).toBe("Safe");
    expect(stripHtml("a<br>b")).toBe("a b");
  });

  it("firstNonEmpty skips blanks and nullish values", () => {
    expect(firstNonEmpty(null, "", "  ", "x")).toBe("x");
    expect(firstNonEmpty(null, undefined)).toBe("");
  });

  it("truncate prefers a word boundary", () => {
    expect(truncate("hello brave new world", 14)).toBe("hello brave");
    expect(truncate("short", 50)).toBe("short");
  });
});

describe("localist adapter", () => {
  const payload = (n) => ({
    events: Array.from({ length: n }, (_, i) => ({
      event: {
        id: 100 + i,
        title: `Career Fair &amp; Expo ${i}`,
        description_text: "Meet employers",
        location_name: "Newcomb Hall",
        url: null,
        localist_url: `https://x.edu/event/${100 + i}`,
        filters: { departments: [{ name: "Career Center", id: 1 }] },
        tags: ["career"],
        event_instances: [
          { event_instance: { id: 900 + i, start: "2026-09-24T14:00:00Z", end: "2026-09-24T18:00:00Z" } },
        ],
      },
    })),
    page: { current: 1, size: 100, total: 1 },
  });

  it("builds a correctly-parameterised URL", () => {
    const url = localist.buildUrl("https://calendar.x.edu", { days: 30, page: 2, perPage: 100 });
    expect(url).toContain("days=30");
    expect(url).toContain("pp=100");
    expect(url).toContain("page=2");
  });

  it("clamps perPage to the documented maximum of 100", () => {
    expect(localist.buildUrl("https://c.edu", { perPage: 500 })).toContain("pp=100");
  });

  it("uses the bracketed type[] filter form", () => {
    expect(localist.buildUrl("https://c.edu", { types: [42] })).toContain("type%5B%5D=42");
  });

  it("normalizes the doubly-nested event/event_instance shape", () => {
    const [event] = localist.normalizeEvent(payload(1).events[0], CTX);
    expect(event.title).toBe("Career Fair & Expo 0");
    expect(event.startTime).toBe("2026-09-24T14:00:00.000Z");
    expect(event.endTime).toBe("2026-09-24T18:00:00.000Z");
    expect(event.location).toBe("Newcomb Hall");
    expect(event.org).toBe("Career Center");
  });

  it("prefers localist_url when the external url is null", () => {
    const [event] = localist.normalizeEvent(payload(1).events[0], CTX);
    expect(event.sourceUrl).toBe("https://x.edu/event/100");
  });

  it("emits one event per recurrence instance", () => {
    const wrapper = payload(1).events[0];
    wrapper.event.event_instances.push({
      event_instance: { id: 999, start: "2026-10-01T14:00:00Z", end: null },
    });
    expect(localist.normalizeEvent(wrapper, CTX)).toHaveLength(2);
  });

  it("drops events with no title or no parseable instance", () => {
    expect(localist.normalizeEvent({ event: { title: "", event_instances: [] } }, CTX)).toEqual([]);
    expect(
      localist.normalizeEvent(
        { event: { title: "X", event_instances: [{ event_instance: { start: "nope" } }] } },
        CTX
      )
    ).toEqual([]);
    expect(localist.normalizeEvent(null, CTX)).toEqual([]);
  });

  it("stops paging when a short page arrives", async () => {
    const fetcher = stubFetcher([{ match: "/api/2/events", data: payload(3) }]);
    const result = await localist.fetchSource(
      { id: "s", name: "S", baseUrl: "https://c.edu" },
      fetcher,
      { maxPages: 5, perPage: 100 }
    );
    expect(result.events).toHaveLength(3);
    expect(fetcher.calls()).toBe(1);
  });

  it("treats page.total as a PAGE count, not an event count", async () => {
    // A full page plus page.total === 1 must terminate after one request.
    const full = payload(100);
    full.page = { current: 1, size: 100, total: 1 };
    const fetcher = stubFetcher([{ match: "/api/2/events", data: full }]);
    await localist.fetchSource({ id: "s", name: "S", baseUrl: "https://c.edu" }, fetcher, {
      maxPages: 5,
      perPage: 100,
    });
    expect(fetcher.calls()).toBe(1);
  });
});

describe("tribe adapter", () => {
  const event = {
    id: 55,
    title: "Fall Career &#038; Internship Fair",
    excerpt: "<p>Meet <b>employers</b></p>",
    description: "long",
    url: "https://x.edu/event/fall-fair/",
    start_date: "2026-09-24 10:00:00",
    end_date: "2026-09-24 14:00:00",
    utc_start_date: "2026-09-24 14:00:00",
    utc_end_date: "2026-09-24 18:00:00",
    timezone: "America/New_York",
    venue: { venue: "Bone Student Center", address: "100 N University St", city: "Normal", state: "IL" },
    organizer: [{ organizer: "Career Services" }],
    categories: [{ name: "Career", slug: "career" }],
    tags: [{ name: "Fair", slug: "fair" }],
  };

  it("clamps per_page to the server-side maximum of 50", () => {
    expect(tribe.buildUrl("https://x.edu", { perPage: 500 })).toContain("per_page=50");
  });

  it("parses the space-separated UTC timestamp deterministically", () => {
    expect(tribe.parseUtcTimestamp("2026-09-24 14:00:00")).toBe("2026-09-24T14:00:00.000Z");
    expect(tribe.parseUtcTimestamp("")).toBeNull();
    expect(tribe.parseUtcTimestamp("garbage")).toBeNull();
    expect(tribe.parseUtcTimestamp(null)).toBeNull();
  });

  it("stores the UTC instant rather than the local wall-clock string", () => {
    const normalized = tribe.normalizeEvent(event, CTX);
    // start_date says 10:00 local, utc_start_date says 14:00Z. We must use UTC.
    expect(normalized.startTime).toBe("2026-09-24T14:00:00.000Z");
  });

  it("decodes HTML entities in the title and strips HTML from the excerpt", () => {
    const normalized = tribe.normalizeEvent(event, CTX);
    expect(normalized.title).toBe("Fall Career & Internship Fair");
    expect(normalized.description).toBe("Meet employers");
  });

  it("flattens venue and organizer, and merges categories + tags", () => {
    const normalized = tribe.normalizeEvent(event, CTX);
    expect(normalized.location).toBe("Bone Student Center, 100 N University St, Normal, IL");
    expect(normalized.org).toBe("Career Services");
    expect(normalized.tags).toEqual(["Career", "Fair"]);
  });

  it("handles venue being an empty ARRAY rather than null", () => {
    expect(tribe.formatVenue([])).toBe("");
    expect(tribe.formatVenue(null)).toBe("");
    expect(tribe.normalizeEvent({ ...event, venue: [] }, CTX).location).toBe("");
  });

  it("handles a missing organizer array", () => {
    expect(tribe.formatOrganizer([])).toBe("");
    expect(tribe.formatOrganizer(undefined)).toBe("");
  });

  it("drops an event with no title or no usable start date", () => {
    expect(tribe.normalizeEvent({ ...event, title: "" }, CTX)).toBeNull();
    expect(
      tribe.normalizeEvent({ ...event, utc_start_date: null, start_date: null }, CTX)
    ).toBeNull();
  });

  it("treats a 400 on a later page as end-of-pagination, not a failure", async () => {
    let call = 0;
    const fetcher = {
      async get() {
        call++;
        if (call === 1) {
          return { data: { events: Array(50).fill(event), total_pages: 9 }, status: 200, headers: {} };
        }
        throw Object.assign(new Error("Bad Request"), { status: 400 });
      },
    };
    const result = await tribe.fetchSource({ id: "s", name: "S", baseUrl: "https://x.edu" }, fetcher, {
      maxPages: 3,
    });
    expect(result.events).toHaveLength(50);
    expect(result.pagesFetched).toBe(1);
  });
});

describe("ics adapter", () => {
  const doc = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:abc-123",
    "SUMMARY:Fall Career Fair\\, Day 1",
    "DESCRIPTION:Line one\\nLine two",
    "DTSTART:20260924T140000Z",
    "DTEND:20260924T180000Z",
    "LOCATION:Newcomb Hall\\, Room 389",
    "CATEGORIES:Career,Job Fair",
    "URL:https://x.edu/event/1",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("unfolds RFC 5545 continuation lines", () => {
    const folded = "BEGIN:VEVENT\r\nSUMMARY:A very long\r\n  title here\r\nEND:VEVENT";
    expect(ics.unfold(folded)).toContain("SUMMARY:A very long title here");
  });

  it("tolerates bare LF line endings", () => {
    expect(ics.parseVEvents(doc.replace(/\r\n/g, "\n"))).toHaveLength(1);
  });

  it("parses property parameters", () => {
    const line = ics.parseLine("DTSTART;TZID=America/New_York;VALUE=DATE-TIME:20260924T100000");
    expect(line.name).toBe("DTSTART");
    expect(line.params.TZID).toBe("America/New_York");
    expect(line.value).toBe("20260924T100000");
  });

  it("ignores colons inside a quoted parameter value", () => {
    const line = ics.parseLine('DTSTART;TZID="Foo:Bar":20260924T100000');
    expect(line.params.TZID).toBe("Foo:Bar");
    expect(line.value).toBe("20260924T100000");
  });

  it("unescapes TEXT values", () => {
    expect(ics.unescapeText("Fall Career Fair\\, Day 1")).toBe("Fall Career Fair, Day 1");
    expect(ics.unescapeText("Line one\\nLine two")).toBe("Line one\nLine two");
    expect(ics.unescapeText("a\\;b")).toBe("a;b");
  });

  it("parses a UTC date-time exactly", () => {
    expect(ics.parseIcsDate("20260924T140000Z")).toEqual({
      iso: "2026-09-24T14:00:00.000Z",
      allDay: false,
      precision: "utc",
    });
  });

  it("parses a DATE-only value as UTC midnight, independent of host timezone", () => {
    // The whole point: this must not depend on process.env.TZ.
    expect(ics.parseIcsDate("20260924")).toEqual({
      iso: "2026-09-24T00:00:00.000Z",
      allDay: true,
      precision: "utc",
    });
  });

  it("flags floating / TZID-qualified times as assumed-utc rather than guessing", () => {
    const parsed = ics.parseIcsDate("20260924T100000", { TZID: "America/New_York" });
    expect(parsed.precision).toBe("assumed-utc");
    expect(parsed.iso).toBe("2026-09-24T10:00:00.000Z");
  });

  it("rejects malformed dates instead of inventing one", () => {
    expect(ics.parseIcsDate("not-a-date")).toBeNull();
    expect(ics.parseIcsDate("")).toBeNull();
    expect(ics.parseIcsDate("20261340T990000Z")).toBeNull();
  });

  it("normalizes a full VEVENT", () => {
    const [event] = ics.normalizeIcsEvents(doc, CTX);
    expect(event.title).toBe("Fall Career Fair, Day 1");
    expect(event.description).toBe("Line one\nLine two");
    expect(event.startTime).toBe("2026-09-24T14:00:00.000Z");
    expect(event.location).toBe("Newcomb Hall, Room 389");
    expect(event.tags).toEqual(["Career", "Job Fair"]);
    expect(event.sourceUrl).toBe("https://x.edu/event/1");
    expect(event.externalId).toBe("test-src:abc-123");
  });

  it("ignores content outside VEVENT blocks", () => {
    const withTodo = doc.replace(
      "END:VCALENDAR",
      "BEGIN:VTODO\r\nSUMMARY:Not an event\r\nEND:VTODO\r\nEND:VCALENDAR"
    );
    const events = ics.normalizeIcsEvents(withTodo, CTX);
    expect(events).toHaveLength(1);
  });

  it("returns [] for an empty or non-calendar document", () => {
    expect(ics.normalizeIcsEvents("", CTX)).toEqual([]);
    expect(ics.normalizeIcsEvents("<html>nope</html>", CTX)).toEqual([]);
  });

  it("windows events around now", () => {
    const now = new Date("2026-09-24T00:00:00Z");
    const events = [
      { startTime: "2026-09-25T00:00:00Z" },
      { startTime: "2020-01-01T00:00:00Z" },
      { startTime: "2030-01-01T00:00:00Z" },
    ];
    expect(ics.withinWindow(events, 30, now)).toHaveLength(1);
  });

  it("rejects a source whose body is not iCalendar", async () => {
    const fetcher = stubFetcher([{ match: "cal.ics", data: "<!DOCTYPE html><html>404</html>" }]);
    await expect(
      ics.fetchSource({ id: "s", name: "S", url: "https://x.edu/cal.ics" }, fetcher)
    ).rejects.toThrow(/not an iCalendar document/);
  });
});

describe("html adapter", () => {
  it("prefers JSON-LD when present", () => {
    const page = `<html><head><script type="application/ld+json">
      {"@context":"https://schema.org","@type":"Event","name":"Fall Career Fair",
       "startDate":"2026-09-24T14:00:00Z","endDate":"2026-09-24T18:00:00Z",
       "url":"/event/1","location":{"@type":"Place","name":"JPJ Arena"},
       "organizer":{"@type":"Organization","name":"Career Center"}}
    </script></head><body></body></html>`;
    const { events, strategy } = html.parseHtml(page, CTX);
    expect(strategy).toBe("json-ld");
    expect(events[0].title).toBe("Fall Career Fair");
    expect(events[0].location).toBe("JPJ Arena");
    expect(events[0].org).toBe("Career Center");
    expect(events[0].sourceUrl).toBe("https://x.edu/event/1");
  });

  it("walks @graph and ItemList containers", () => {
    const page = `<html><script type="application/ld+json">
      {"@graph":[{"@type":"WebPage"},{"@type":"Event","name":"A","startDate":"2026-09-24T14:00:00Z"}]}
    </script></html>`;
    expect(html.parseHtml(page, CTX).events).toHaveLength(1);
  });

  it("survives malformed JSON-LD without failing the whole page", () => {
    const page = `<html>
      <script type="application/ld+json">{not json}</script>
      <script type="application/ld+json">{"@type":"Event","name":"B","startDate":"2026-09-24T14:00:00Z"}</script>
    </html>`;
    expect(html.parseHtml(page, CTX).events).toHaveLength(1);
  });

  it("falls back to The Events Calendar markup", () => {
    const page = `<html><body>
      <div class="tribe-events-calendar-list__event">
        <h3><a class="tribe-events-calendar-list__event-title-link" href="/e/1">Spring Fair</a></h3>
        <time datetime="2026-03-04T15:00:00Z">Mar 4</time>
        <div class="tribe-events-calendar-list__event-venue">Newcomb Hall</div>
      </div></body></html>`;
    const { events, strategy } = html.parseHtml(page, CTX);
    expect(strategy).toBe("tribe-markup");
    expect(events[0].title).toBe("Spring Fair");
    expect(events[0].startTime).toBe("2026-03-04T15:00:00.000Z");
  });

  it("DROPS an event with no parseable date rather than inventing one", () => {
    // The old scraper defaulted unparseable dates to now+7d, which fabricates
    // events that never happen. This asserts that regression cannot return.
    const page = `<html><body>
      <div class="tribe-events-calendar-list__event">
        <h3><a href="/e/1">No Date Here</a></h3>
      </div></body></html>`;
    expect(html.parseHtml(page, CTX).events).toEqual([]);
  });

  it("returns strategy 'none' for a page with no event markup", () => {
    expect(html.parseHtml("<html><body><p>hi</p></body></html>", CTX)).toEqual({
      events: [],
      strategy: "none",
    });
  });

  it("resolves relative URLs against the source", () => {
    expect(html.absolute("/a", "https://x.edu/cal")).toBe("https://x.edu/a");
    expect(html.absolute("https://y.edu/a", "https://x.edu/cal")).toBe("https://y.edu/a");
    expect(html.absolute("", "https://x.edu")).toBeNull();
  });
});

describe("ics buildUtc range validation", () => {
  it("rejects components that Date.UTC would silently roll over", () => {
    expect(ics.buildUtc(2026, 13, 40, 99, 0, 0)).toBeNull(); // month 13, hour 99
    expect(ics.buildUtc(2026, 2, 31, 0, 0, 0)).toBeNull(); // Feb 31 -> Mar 3
    expect(ics.buildUtc(2026, 0, 1, 0, 0, 0)).toBeNull(); // month 0
    expect(ics.buildUtc(2026, 1, 0, 0, 0, 0)).toBeNull(); // day 0
    expect(ics.buildUtc(2026, 1, 1, 24, 0, 0)).toBeNull(); // hour 24
    expect(ics.buildUtc(999, 1, 1, 0, 0, 0)).toBeNull(); // implausible year
  });

  it("accepts valid components including a leap day and a leap second", () => {
    expect(ics.buildUtc(2028, 2, 29, 23, 59, 59).toISOString()).toBe("2028-02-29T23:59:59.000Z");
    expect(ics.buildUtc(2026, 6, 30, 23, 59, 60)).not.toBeNull();
  });
});
