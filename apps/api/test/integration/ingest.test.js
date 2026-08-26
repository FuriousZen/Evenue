import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { startTestMongo, listing } from "../helpers/mongo.js";

const require = createRequire(import.meta.url);
const {
  ingestOne,
  ingestBatch,
  toDocument,
  dayBucket,
  dayBucketRange,
  exactKey,
  findCandidates,
  ValidationError,
} = require("../../src/services/ingest.js");
const { EVENT_INDEXES } = require("../../src/db/indexes.js");

let ctx;

beforeAll(async () => {
  ctx = await startTestMongo();
}, 300_000);

afterAll(async () => {
  await ctx?.cleanup();
});

beforeEach(async () => {
  await ctx.reset();
});

describe("blocking keys", () => {
  it("buckets by UTC day", () => {
    expect(dayBucket("2026-09-24T23:59:59Z")).toBe("2026-09-24");
    expect(dayBucket("2026-09-25T00:00:00Z")).toBe("2026-09-25");
    expect(dayBucket("nonsense")).toBeNull();
  });

  it("spans one day either side so midnight rollover still matches", () => {
    expect(dayBucketRange("2026-09-24T23:30:00Z", 1)).toEqual([
      "2026-09-23",
      "2026-09-24",
      "2026-09-25",
    ]);
  });
});

describe("exactKey", () => {
  it("is stable across casing and whitespace differences", () => {
    const a = { title: "Fall Career Fair", startTime: "2026-09-24T14:00:00Z", location: "JPJ", org: "CC" };
    const b = { title: "  fall   CAREER fair ", startTime: "2026-09-24T14:00:00Z", location: "jpj", org: "cc" };
    expect(exactKey(a)).toBe(exactKey(b));
  });

  it("differs when the identity fields genuinely differ", () => {
    const a = { title: "Fall Career Fair", startTime: "2026-09-24T14:00:00Z", location: "JPJ", org: "CC" };
    expect(exactKey(a)).not.toBe(exactKey({ ...a, title: "Spring Career Fair" }));
    expect(exactKey(a)).not.toBe(exactKey({ ...a, startTime: "2026-09-25T14:00:00Z" }));
  });
});

describe("toDocument validation", () => {
  it("builds a document with derived blocking fields", () => {
    const doc = toDocument(listing());
    expect(doc.dayBucket).toBe("2026-09-24");
    expect(doc.titleTokens).toEqual(["career", "fair", "fall"]);
    expect(doc.dedupeKey).toHaveLength(64);
    expect(doc.sources).toHaveLength(1);
    expect(doc.duplicateCount).toBe(0);
  });

  it("rejects invalid input with all reasons at once", () => {
    try {
      toDocument({ title: "ab", startTime: "nope", sourceUrl: "ftp://x" });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.details).toHaveLength(3);
    }
  });

  it("rejects an end time before the start time", () => {
    expect(() =>
      toDocument(
        listing({ startTime: "2026-09-24T14:00:00.000Z", endTime: "2026-09-24T10:00:00.000Z" })
      )
    ).toThrow(
      expect.objectContaining({
        details: expect.arrayContaining([expect.stringMatching(/endTime must not precede/)]),
      })
    );
  });

  it("caps and de-duplicates tags", () => {
    const doc = toDocument(listing({ tags: ["a", "a", "b", ...Array(40).fill("c")] }));
    expect(doc.tags).toEqual(["a", "b", "c"]);
  });

  it("ignores non-string tags rather than crashing", () => {
    expect(toDocument(listing({ tags: [1, null, "ok", {}] })).tags).toEqual(["ok"]);
  });
});

describe("indexes", () => {
  it("creates every declared index on a real server", async () => {
    const existing = await ctx.events.indexes();
    const names = existing.map((i) => i.name);
    for (const index of EVENT_INDEXES) {
      expect(names, `missing index ${index.name}`).toContain(index.name);
    }
  });

  it("enforces the dedupeKey unique constraint", async () => {
    const doc = toDocument(listing());
    await ctx.events.insertOne({ ...doc, createdAt: new Date() });
    await expect(
      ctx.events.insertOne({ ...doc, _id: undefined, createdAt: new Date() })
    ).rejects.toMatchObject({ code: 11000 });
  });
});

describe("ingestOne", () => {
  it("inserts a brand new event", async () => {
    const result = await ingestOne(ctx.events, listing());
    expect(result.outcome).toBe("inserted");
    expect(await ctx.events.countDocuments()).toBe(1);
  });

  it("takes the exact fast path for an identical re-scrape", async () => {
    await ingestOne(ctx.events, listing());
    const second = await ingestOne(ctx.events, listing());
    expect(second.outcome).toBe("updated");
    expect(second.candidatesScored).toBe(0); // never entered the fuzzy path
    expect(await ctx.events.countDocuments()).toBe(1);
  });

  it("takes the exact path even when casing and whitespace differ", async () => {
    await ingestOne(ctx.events, listing());
    const second = await ingestOne(ctx.events, listing({ title: "  FALL   career fair " }));
    expect(second.outcome).toBe("updated");
    expect(await ctx.events.countDocuments()).toBe(1);
  });

  it("resolves an abbreviated title on the EXACT path, because the hash is canonicalized", async () => {
    // exactKey() hashes canonicalized fields, so "CS" and "Computer Science"
    // already collide before the fuzzy stage is reached. That is the intended
    // layering: the cheap path absorbs everything it can.
    await ingestOne(
      ctx.events,
      listing({ title: "Computer Science Career Fair", org: "Computer Science" })
    );
    const second = await ingestOne(
      ctx.events,
      listing({
        title: "CS Career Fair",
        org: "CS",
        sourceId: "other-source",
        sourceName: "Engineering School",
        sourceUrl: "https://other.edu/e/1",
      })
    );

    expect(second.outcome).toBe("updated");
    expect(second.candidatesScored).toBe(0);
    expect(await ctx.events.countDocuments()).toBe(1);
  });

  it("fuzzy-merges when the identity hash genuinely differs", async () => {
    // Different venue wording AND an extra title clause AND a time offset:
    // no amount of canonicalization makes these hash alike, so this can only
    // be resolved by the fuzzy matcher.
    await ingestOne(
      ctx.events,
      listing({ title: "Fall Career Fair", location: "John Paul Jones Arena" })
    );
    const second = await ingestOne(
      ctx.events,
      listing({
        title: "Fall Career Fair - All Majors Welcome",
        location: "John Paul Jones Arena, 295 Massie Rd",
        startTime: "2026-09-24T14:12:00.000Z",
        sourceId: "other-source",
        sourceName: "Campus Calendar",
        sourceUrl: "https://other.edu/e/1",
      })
    );

    expect(second.outcome).toBe("merged");
    expect(second.score).toBeGreaterThanOrEqual(0.82);
    expect(second.candidatesScored).toBeGreaterThan(0);
    expect(await ctx.events.countDocuments()).toBe(1);
  });

  it("fuzzy-merges a small time offset and a venue variant", async () => {
    await ingestOne(ctx.events, listing({ location: "Newcomb Hall, Rm 389" }));
    const second = await ingestOne(
      ctx.events,
      listing({
        location: "Newcomb Hall Room 389",
        startTime: "2026-09-24T14:07:00.000Z",
        sourceId: "s2",
        sourceUrl: "https://other.edu/e/2",
      })
    );
    expect(second.outcome).toBe("merged");
    expect(await ctx.events.countDocuments()).toBe(1);
  });

  it("does NOT merge the same series on a different day", async () => {
    await ingestOne(ctx.events, listing());
    const second = await ingestOne(
      ctx.events,
      listing({ startTime: "2026-10-01T14:00:00.000Z", sourceUrl: "https://x.edu/e/2" })
    );
    expect(second.outcome).toBe("inserted");
    expect(await ctx.events.countDocuments()).toBe(2);
  });

  it("does NOT merge Fall vs Spring at the same time and place", async () => {
    await ingestOne(ctx.events, listing({ title: "Fall Involvement Fair" }));
    const second = await ingestOne(
      ctx.events,
      listing({ title: "Spring Involvement Fair", sourceUrl: "https://x.edu/e/2" })
    );
    expect(second.outcome).toBe("inserted");
    expect(await ctx.events.countDocuments()).toBe(2);
  });

  it("records provenance from every contributing source", async () => {
    await ingestOne(ctx.events, listing());
    await ingestOne(
      ctx.events,
      listing({
        title: "Fall Career Fair 2026",
        sourceId: "second",
        sourceName: "Campus Calendar",
        sourceUrl: "https://other.edu/e/9",
      })
    );

    const stored = await ctx.events.findOne({});
    expect(stored.duplicateCount).toBe(1);
    expect(stored.sources).toHaveLength(2);
    expect(stored.sources.map((s) => s.sourceId).sort()).toEqual(["second", "test-source"]);
    expect(stored.mergeLog).toHaveLength(1);
  });

  it("enriches empty fields on merge but never overwrites populated ones", async () => {
    await ingestOne(ctx.events, listing({ location: "", org: "", description: "" }));
    await ingestOne(
      ctx.events,
      listing({
        location: "John Paul Jones Arena",
        org: "UVA Career Center",
        description: "Bring resumes.",
        sourceId: "s2",
        sourceUrl: "https://x.edu/e/2",
      })
    );

    const stored = await ctx.events.findOne({});
    expect(stored.location).toBe("John Paul Jones Arena");
    expect(stored.description).toBe("Bring resumes.");

    // Now a third source disagrees about the venue; the stored value stands.
    await ingestOne(
      ctx.events,
      listing({
        location: "John Paul Jones Arena",
        org: "UVA Career Center",
        description: "Different blurb.",
        sourceId: "s3",
        sourceUrl: "https://x.edu/e/3",
      })
    );
    expect((await ctx.events.findOne({})).description).toBe("Bring resumes.");
  });

  it("merges tags additively", async () => {
    await ingestOne(ctx.events, listing({ tags: ["career"] }));
    await ingestOne(
      ctx.events,
      listing({ tags: ["internships"], sourceId: "s2", sourceUrl: "https://x.edu/e/2" })
    );
    const stored = await ctx.events.findOne({});
    expect(stored.tags.sort()).toEqual(["career", "internships"]);
  });

  it("flags a review-band near-match without merging it", async () => {
    // Same title and venue three hours apart: plausibly one long event
    // reported with different start times, plausibly two sessions. The
    // two-threshold design records the link but refuses to auto-merge.
    await ingestOne(ctx.events, listing({ title: "Fall Career Fair" }));
    const second = await ingestOne(
      ctx.events,
      listing({
        title: "Fall Career Fair",
        startTime: "2026-09-24T17:00:00.000Z",
        sourceId: "s2",
        sourceUrl: "https://x.edu/e/2",
      })
    );

    expect(second.outcome).toBe("inserted");
    const flagged = await ctx.events.findOne({ possibleDuplicateOf: { $exists: true } });
    expect(flagged).not.toBeNull();
    expect(flagged.possibleDuplicateScore).toBeGreaterThanOrEqual(0.72);
    expect(flagged.possibleDuplicateScore).toBeLessThan(0.82);
    expect(await ctx.events.countDocuments()).toBe(2);
  });

  it("does NOT merge Men's vs Women's at the same time and place", async () => {
    await ingestOne(ctx.events, listing({ title: "Men's Basketball vs Duke", org: "Athletics" }));
    const second = await ingestOne(
      ctx.events,
      listing({
        title: "Women's Basketball vs Duke",
        org: "Athletics",
        sourceUrl: "https://x.edu/e/2",
      })
    );
    expect(second.outcome).toBe("inserted");
    expect(await ctx.events.countDocuments()).toBe(2);
  });

  it("does not count a re-scrape of an already recorded listing as a duplicate", async () => {
    await ingestOne(ctx.events, listing());
    await ingestOne(ctx.events, listing());
    await ingestOne(ctx.events, listing({ title: "fall career fair" }));

    const stored = await ctx.events.findOne({});
    expect(stored.duplicateCount).toBe(0);
    expect(stored.sources).toHaveLength(1);

    // A different listing from the same source is a duplicate.
    await ingestOne(ctx.events, listing({ sourceUrl: "https://example.edu/events/fall-career-fair-2" }));
    expect((await ctx.events.findOne({})).duplicateCount).toBe(1);
  });

  it("unions tags across sources so a job-fair source's tag reaches a campus-listed event", async () => {
    await ingestOne(ctx.events, listing({ tags: ["campus"], sourceId: "campus", sourceUrl: "https://x.edu/c" }));
    await ingestOne(
      ctx.events,
      listing({ tags: ["career", "job-fair"], sourceId: "career", sourceUrl: "https://x.edu/k" })
    );
    const stored = await ctx.events.findOne({});
    expect(stored.tags).toEqual(["campus", "career", "job-fair"]);
    expect(await ctx.events.countDocuments({ tags: "job-fair" })).toBe(1);
  });

  it("bounds the merge log so a hot event cannot grow unboundedly", async () => {
    await ingestOne(ctx.events, listing());
    for (let i = 0; i < 30; i++) {
      await ingestOne(
        ctx.events,
        listing({ sourceId: `s${i}`, sourceUrl: `https://x.edu/e/${i}` })
      );
    }
    const stored = await ctx.events.findOne({});
    expect(stored.mergeLog.length).toBeLessThanOrEqual(20);
    expect(stored.sources.length).toBeLessThanOrEqual(25);
    expect(stored.duplicateCount).toBe(30);
  });

  it("rejects an invalid listing with a ValidationError", async () => {
    await expect(ingestOne(ctx.events, { title: "x" })).rejects.toBeInstanceOf(ValidationError);
    expect(await ctx.events.countDocuments()).toBe(0);
  });
});

describe("findCandidates uses the blocking index", () => {
  it("only returns events in the day window sharing a title token", async () => {
    await ingestOne(ctx.events, listing({ title: "Fall Career Fair" }));
    await ingestOne(
      ctx.events,
      listing({ title: "Yoga on the Lawn", sourceUrl: "https://x.edu/y" })
    );
    await ingestOne(
      ctx.events,
      listing({
        title: "Fall Career Fair",
        startTime: "2026-12-01T14:00:00.000Z",
        sourceUrl: "https://x.edu/far",
      })
    );

    const doc = { startTime: new Date("2026-09-24T14:00:00Z"), titleTokens: ["career", "fair", "fall"] };
    const candidates = await findCandidates(ctx.events, doc);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].title).toBe("Fall Career Fair");
  });

  it("is served by an index scan, not a collection scan", async () => {
    await ingestOne(ctx.events, listing());
    const plan = await ctx.events
      .find({ dayBucket: { $in: ["2026-09-23", "2026-09-24", "2026-09-25"] }, titleTokens: { $in: ["career"] } })
      .explain("executionStats");

    // MongoDB 5.1+ nests the plan differently under the slot-based engine, so
    // check both shapes rather than assuming one.
    const winning = plan.queryPlanner.winningPlan;
    const serialized = JSON.stringify(winning.queryPlan ?? winning);
    expect(serialized).toContain("IXSCAN");
    expect(serialized).not.toContain("COLLSCAN");
  });
});

describe("ingestBatch", () => {
  it("collapses duplicates that arrive within the same batch", async () => {
    const summary = await ingestBatch(ctx.events, [
      listing({ title: "Computer Science Career Fair" }),
      listing({ title: "CS Career Fair", sourceId: "b", sourceUrl: "https://x.edu/b" }),
      listing({ title: "C.S. Career Fair", sourceId: "c", sourceUrl: "https://x.edu/c" }),
    ]);

    expect(summary.inserted).toBe(1);
    expect(summary.merged + summary.updated).toBe(2);
    expect(await ctx.events.countDocuments()).toBe(1);
  });

  it("isolates a bad item without dropping the good ones", async () => {
    const summary = await ingestBatch(ctx.events, [
      listing(),
      { title: "x" },
      listing({ title: "Different Event Entirely", sourceUrl: "https://x.edu/z" }),
    ]);

    expect(summary.failed).toBe(1);
    expect(summary.inserted).toBe(2);
    expect(summary.errors[0].index).toBe(1);
    expect(await ctx.events.countDocuments()).toBe(2);
  });

  it("handles an empty batch", async () => {
    const summary = await ingestBatch(ctx.events, []);
    expect(summary).toMatchObject({ inserted: 0, merged: 0, failed: 0 });
  });

  it("rethrows an infrastructure error instead of recording it per item", async () => {
    const { MongoServerSelectionError } = require("mongodb");
    const down = {
      findOne: async () => {
        throw new MongoServerSelectionError("no primary", {});
      },
    };
    await expect(ingestBatch(down, [listing(), listing({ title: "Other Event" })])).rejects.toBeInstanceOf(
      MongoServerSelectionError
    );
  });

  it("is idempotent: re-ingesting the same batch adds no documents", async () => {
    const batch = [
      listing(),
      listing({ title: "Grad School Info Session", sourceUrl: "https://x.edu/g" }),
      listing({ title: "Alumni Networking Night", sourceUrl: "https://x.edu/a" }),
    ];
    await ingestBatch(ctx.events, batch);
    const afterFirst = await ctx.events.countDocuments();

    await ingestBatch(ctx.events, batch);
    expect(await ctx.events.countDocuments()).toBe(afterFirst);
  });
});
