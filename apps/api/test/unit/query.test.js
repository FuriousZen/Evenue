import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  parseParams,
  buildFilter,
  buildSort,
  buildProjection,
  QueryError,
  MAX_LIMIT,
  DEFAULT_LIMIT,
  MAX_SKIP,
} = require("../../src/services/query.js");

const NOW = new Date("2026-09-01T00:00:00.000Z");

describe("parseParams", () => {
  it("applies defaults", () => {
    const p = parseParams({}, NOW);
    expect(p.limit).toBe(DEFAULT_LIMIT);
    expect(p.skip).toBe(0);
    expect(p.range).toBe("30");
    expect(p.sort).toBe("startTime");
    expect(p.q).toBe("");
  });

  it("clamps limit and skip to their bounds", () => {
    expect(parseParams({ limit: "99999" }, NOW).limit).toBe(MAX_LIMIT);
    expect(parseParams({ limit: "0" }, NOW).limit).toBe(1);
    expect(parseParams({ limit: "-5" }, NOW).limit).toBe(1);
    expect(parseParams({ skip: "999999" }, NOW).skip).toBe(MAX_SKIP);
    expect(parseParams({ skip: "-3" }, NOW).skip).toBe(0);
  });

  it("falls back to the default for non-numeric limits", () => {
    expect(parseParams({ limit: "lots" }, NOW).limit).toBe(DEFAULT_LIMIT);
    expect(parseParams({ limit: null }, NOW).limit).toBe(DEFAULT_LIMIT);
  });

  it("truncates over-long text parameters instead of trusting them", () => {
    const p = parseParams({ q: "x".repeat(5000) }, NOW);
    expect(p.q.length).toBe(200);
  });

  it("ignores non-string values for text parameters", () => {
    // Express 5's simple query parser can still produce arrays (?q=a&q=b).
    expect(parseParams({ q: ["a", "b"] }, NOW).q).toBe("");
    expect(parseParams({ tag: { $ne: null } }, NOW).tags).toEqual([]);
    expect(parseParams({ tag: ["career", { $ne: null }] }, NOW).tags).toEqual(["career"]);
  });

  it("accepts a repeated tag parameter, de-duplicated and capped", () => {
    expect(parseParams({ tag: ["job-fair", "career", "job-fair"] }, NOW).tags).toEqual([
      "job-fair",
      "career",
    ]);
    const many = parseParams({ tag: ["a", "b", "c", "d", "e", "f", "g"] }, NOW).tags;
    expect(many).toHaveLength(5);
  });

  it("rejects an unparseable date", () => {
    expect(() => parseParams({ from: "yesterday-ish" }, NOW)).toThrow(QueryError);
    expect(() => parseParams({ to: "soon" }, NOW)).toThrow(/not a valid date/);
  });

  it("rejects an inverted window", () => {
    expect(() =>
      parseParams({ from: "2026-10-01", to: "2026-09-01" }, NOW)
    ).toThrow(/must not precede/);
  });

  it("only accepts known sort values", () => {
    expect(parseParams({ sort: "-startTime" }, NOW).sort).toBe("-startTime");
    expect(parseParams({ sort: "; drop everything" }, NOW).sort).toBe("startTime");
  });

  it("rejects relevance sort without a query", () => {
    expect(() => parseParams({ sort: "relevance" }, NOW)).toThrow(/requires a `q`/);
    expect(parseParams({ sort: "relevance", q: "fair" }, NOW).sort).toBe("relevance");
  });
});

describe("buildFilter", () => {
  it("builds a forward window from `range`", () => {
    const filter = buildFilter(parseParams({ range: "7" }, NOW));
    expect(filter.startTime.$gte).toEqual(NOW);
    expect(filter.startTime.$lte).toEqual(new Date("2026-09-08T00:00:00.000Z"));
  });

  it("omits the date filter entirely for range=all", () => {
    expect(buildFilter(parseParams({ range: "all" }, NOW)).startTime).toBeUndefined();
  });

  it("lets explicit from/to override range", () => {
    const filter = buildFilter(
      parseParams({ range: "7", from: "2026-10-01T00:00:00Z", to: "2026-10-31T00:00:00Z" }, NOW)
    );
    expect(filter.startTime.$gte).toEqual(new Date("2026-10-01T00:00:00Z"));
    expect(filter.startTime.$lte).toEqual(new Date("2026-10-31T00:00:00Z"));
  });

  it("supports an open-ended window", () => {
    const filter = buildFilter(parseParams({ from: "2026-10-01T00:00:00Z" }, NOW));
    expect(filter.startTime.$gte).toBeInstanceOf(Date);
    expect(filter.startTime.$lte).toBeUndefined();
  });

  it("adds a $text clause only when q is present", () => {
    expect(buildFilter(parseParams({ q: "career fair" }, NOW)).$text).toEqual({
      $search: "career fair",
    });
    expect(buildFilter(parseParams({}, NOW)).$text).toBeUndefined();
  });

  it("filters by source, tag and org", () => {
    const filter = buildFilter(
      parseParams({ sourceName: "Career Center", tag: "career", org: "SWE", range: "all" }, NOW)
    );
    expect(filter).toMatchObject({ sourceName: "Career Center", tags: "career", org: "SWE" });
  });

  it("requires every tag when several are given", () => {
    const filter = buildFilter(parseParams({ tag: ["job-fair", "career"], range: "all" }, NOW));
    expect(filter.tags).toEqual({ $all: ["job-fair", "career"] });
  });

  it("never emits an operator object from user input", () => {
    // The parser stringifies, so an injected operator becomes a literal.
    const filter = buildFilter(parseParams({ sourceName: { $ne: "" } }, NOW));
    expect(filter.sourceName).toBeUndefined();
  });

  it("ignores an unparseable range value rather than producing an invalid window", () => {
    const filter = buildFilter(parseParams({ range: "soon" }, NOW));
    expect(filter.startTime).toBeUndefined();
  });
});

describe("buildSort", () => {
  it("defaults to ascending start time", () => {
    expect(buildSort(parseParams({}, NOW))).toEqual({ startTime: 1 });
  });

  it("supports descending", () => {
    expect(buildSort(parseParams({ sort: "-startTime" }, NOW))).toEqual({ startTime: -1 });
  });

  it("uses $meta textScore for relevance", () => {
    expect(buildSort(parseParams({ sort: "relevance", q: "fair" }, NOW))).toEqual({
      score: { $meta: "textScore" },
      startTime: 1,
    });
  });
});

describe("buildProjection", () => {
  it("excludes internal pipeline fields", () => {
    const projection = buildProjection(parseParams({}, NOW));
    expect(projection.titleTokens).toBeUndefined();
    expect(projection.canonicalTitle).toBeUndefined();
    expect(projection.dayBucket).toBeUndefined();
    expect(projection.mergeLog).toBeUndefined();
    expect(projection.title).toBe(1);
    expect(projection.sources).toBe(1);
  });

  it("adds the textScore projection exactly when relevance sort is used", () => {
    // Mongo rejects a $meta sort without the matching projection, so these
    // two must never drift apart.
    const relevance = parseParams({ sort: "relevance", q: "x" }, NOW);
    expect(buildProjection(relevance).score).toEqual({ $meta: "textScore" });
    expect(buildSort(relevance).score).toEqual({ $meta: "textScore" });

    const plain = parseParams({}, NOW);
    expect(buildProjection(plain).score).toBeUndefined();
    expect(buildSort(plain).score).toBeUndefined();
  });
});

describe("search-vs-browse default sort", () => {
  it("defaults to relevance when a query is present", () => {
    // $text is an OR over terms, so a chronological sort on a search returns
    // whatever is soonest and matches ANY term. Relevance is the right
    // default for a search box.
    expect(parseParams({ q: "career fair" }, NOW).sort).toBe("relevance");
  });

  it("defaults to chronological when browsing without a query", () => {
    expect(parseParams({ range: "30" }, NOW).sort).toBe("startTime");
  });

  it("lets an explicit sort override the search default", () => {
    expect(parseParams({ q: "career fair", sort: "startTime" }, NOW).sort).toBe("startTime");
    expect(parseParams({ q: "career fair", sort: "-startTime" }, NOW).sort).toBe("-startTime");
  });

  it("falls back to the default when the requested sort is unknown", () => {
    expect(parseParams({ q: "fair", sort: "bogus" }, NOW).sort).toBe("relevance");
    expect(parseParams({ sort: "bogus" }, NOW).sort).toBe("startTime");
  });

  it("still projects textScore whenever relevance is in effect", () => {
    const p = parseParams({ q: "career fair" }, NOW);
    expect(buildProjection(p).score).toEqual({ $meta: "textScore" });
    expect(buildSort(p).score).toEqual({ $meta: "textScore" });
  });
});
