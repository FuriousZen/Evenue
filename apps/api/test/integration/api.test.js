import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import { startTestMongo, listing } from "../helpers/mongo.js";

let ctx;
let api;

beforeAll(async () => {
  ctx = await startTestMongo();
  api = request(ctx.app);
}, 300_000);

afterAll(async () => {
  await ctx?.cleanup();
});

beforeEach(async () => {
  await ctx.reset();
});

describe("health and readiness", () => {
  it("GET /health does not touch the database", async () => {
    const res = await api.get("/health").expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.service).toBe("evenue-api");
    expect(res.body).not.toHaveProperty("mongo");
  });

  it("GET /ready reports database connectivity", async () => {
    const res = await api.get("/ready").expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.mongo.ok).toBe(true);
    expect(res.body.mongo.latencyMs).toBeTypeOf("number");
  });

  it("GET /whoami is not routed unless EXPOSE_WHOAMI is set", async () => {
    const res = await api.get("/whoami").expect(404);
    expect(res.body.error).toBe("not_found");
  });
});

describe("POST /events", () => {
  it("creates an event and returns 201", async () => {
    const res = await api.post("/events").send(listing()).expect(201);
    expect(res.body.outcome).toBe("inserted");
    expect(res.body.dedupeKey).toHaveLength(64);
  });

  it("returns 200 (not 201) when the listing resolves to an existing event", async () => {
    await api.post("/events").send(listing()).expect(201);
    const res = await api.post("/events").send(listing()).expect(200);
    expect(res.body.outcome).toBe("updated");
  });

  it("rejects an invalid payload with 400 and itemised reasons", async () => {
    const res = await api.post("/events").send({ title: "ab" }).expect(400);
    expect(res.body.error).toBe("bad_request");
    expect(res.body.details.length).toBeGreaterThan(0);
  });

  it("rejects a non-object body with 400", async () => {
    await api.post("/events").set("Content-Type", "application/json").send("[]").expect(400);
  });

  it("does not 500 when no body is sent at all", async () => {
    // Express 5 leaves req.body UNDEFINED rather than {}, so a naive handler
    // throws TypeError here and returns 500.
    const res = await api.post("/events").expect(400);
    expect(res.status).toBe(400);
  });
});

describe("POST /events/batch", () => {
  it("ingests a batch and reports per-outcome counts", async () => {
    const res = await api
      .post("/events/batch")
      .send({
        events: [
          listing(),
          listing({ title: "Grad School Info Session", sourceUrl: "https://x.edu/g" }),
          listing({ title: "Fall Career Fair", sourceId: "b", sourceUrl: "https://x.edu/b" }),
        ],
      })
      .expect(200);

    expect(res.body.inserted).toBe(2);
    expect(res.body.updated + res.body.merged).toBe(1);
    expect(res.body.failed).toBe(0);
  });

  it("accepts an empty batch", async () => {
    const res = await api.post("/events/batch").send({ events: [] }).expect(200);
    expect(res.body.inserted).toBe(0);
  });

  it("rejects a malformed body with 400", async () => {
    await api.post("/events/batch").send({ nope: 1 }).expect(400);
    await api.post("/events/batch").send({ events: "not an array" }).expect(400);
  });

  it("rejects an oversized batch with 413", async () => {
    const events = Array.from({ length: 501 }, (_, i) =>
      listing({ title: `Event ${i}`, sourceUrl: `https://x.edu/${i}` })
    );
    const res = await api.post("/events/batch").send({ events }).expect(413);
    expect(res.body.error).toBe("payload_too_large");
  });

  it("reports partial failure without discarding the good items", async () => {
    const res = await api
      .post("/events/batch")
      .send({ events: [listing(), { title: "x" }] })
      .expect(200);
    expect(res.body.inserted).toBe(1);
    expect(res.body.failed).toBe(1);
    expect(res.body.errors[0].index).toBe(1);
  });
});

describe("GET /events", () => {
  beforeEach(async () => {
    const soon = (days, hours = 14) =>
      new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10) +
      `T${String(hours).padStart(2, "0")}:00:00.000Z`;

    await api.post("/events/batch").send({
      events: [
        listing({ title: "Fall Career Fair", startTime: soon(3), tags: ["career"], sourceName: "Career Center", sourceUrl: "https://x.edu/1" }),
        listing({ title: "Robotics Club Meeting", startTime: soon(5), tags: ["club"], sourceName: "Student Orgs", org: "Robotics Club", sourceUrl: "https://x.edu/2" }),
        listing({ title: "Alumni Networking Night", startTime: soon(40), tags: ["alumni"], sourceName: "Alumni Association", sourceUrl: "https://x.edu/3" }),
        listing({ title: "Data Science Symposium", startTime: soon(9), tags: ["career"], sourceName: "Career Center", sourceUrl: "https://x.edu/4" }),
      ],
    });
  });

  it("returns upcoming events sorted by start time", async () => {
    const res = await api.get("/events?range=30").expect(200);
    const times = res.body.events.map((e) => e.startTime);
    expect(times).toEqual([...times].sort());
    expect(res.body.count).toBe(3); // the 40-day-out event is outside the window
  });

  it("respects range=all", async () => {
    const res = await api.get("/events?range=all").expect(200);
    expect(res.body.count).toBe(4);
  });

  it("filters by sourceName", async () => {
    const res = await api.get("/events?sourceName=Career%20Center&range=all").expect(200);
    expect(res.body.count).toBe(2);
    expect(res.body.events.every((e) => e.sourceName === "Career Center")).toBe(true);
  });

  it("filters by tag", async () => {
    const res = await api.get("/events?tag=club&range=all").expect(200);
    expect(res.body.count).toBe(1);
    expect(res.body.events[0].title).toBe("Robotics Club Meeting");
  });

  it("finds a job-fair source's events by their registry tag", async () => {
    // What the scraper posts for a source registered with
    // tags ["career", "job-fair"]: registry tags first, then feed tags.
    await api.post("/events/batch").send({
      events: [
        listing({
          title: "Engineering Expo",
          tags: ["career", "job-fair", "Employers"],
          sourceId: "ics-career-test",
          sourceName: "Test U Career Center",
          sourceUrl: "https://x.edu/career/expo",
        }),
        listing({
          title: "Fall Career Fair",
          tags: ["career", "job-fair"],
          sourceId: "ics-career-test",
          sourceName: "Test U Career Center",
          sourceUrl: "https://x.edu/career/fall",
        }),
      ],
    });

    const res = await api.get("/events?tag=job-fair&range=all").expect(200);
    expect(res.body.count).toBe(2);
    expect(res.body.events.map((e) => e.title).sort()).toEqual(["Engineering Expo", "Fall Career Fair"]);
    for (const event of res.body.events) {
      expect(event.tags).toContain("job-fair");
    }

    // Both tags at once narrows further; an absent tag returns nothing.
    const both = await api.get("/events?tag=job-fair&tag=Employers&range=all").expect(200);
    expect(both.body.count).toBe(1);
    expect(both.body.events[0].title).toBe("Engineering Expo");
    const none = await api.get("/events?tag=student-org&range=all").expect(200);
    expect(none.body.count).toBe(0);
  });

  it("runs a full-text search", async () => {
    const res = await api.get("/events?q=robotics&range=all").expect(200);
    expect(res.body.count).toBe(1);
    expect(res.body.events[0].title).toBe("Robotics Club Meeting");
  });

  it("supports relevance sort when a query is given", async () => {
    const res = await api.get("/events?q=career%20fair&range=all&sort=relevance").expect(200);
    expect(res.body.count).toBeGreaterThan(0);
    expect(res.body.events[0]).toHaveProperty("score");
  });

  it("rejects relevance sort without a query", async () => {
    await api.get("/events?sort=relevance&range=all").expect(400);
  });

  it("supports explicit from/to windows", async () => {
    const from = new Date(Date.now() + 4 * 86_400_000).toISOString();
    const to = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const res = await api.get(`/events?from=${from}&to=${to}`).expect(200);
    expect(res.body.count).toBe(2);
  });

  it("rejects an inverted from/to window", async () => {
    const from = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const to = new Date(Date.now() + 1 * 86_400_000).toISOString();
    await api.get(`/events?from=${from}&to=${to}`).expect(400);
  });

  it("rejects an unparseable date", async () => {
    await api.get("/events?from=yesterday-ish").expect(400);
  });

  it("clamps limit to the documented maximum", async () => {
    const res = await api.get("/events?limit=99999&range=all").expect(200);
    expect(res.body.limit).toBe(200);
  });

  it("falls back to the default limit for a non-numeric value", async () => {
    const res = await api.get("/events?limit=lots&range=all").expect(200);
    expect(res.body.limit).toBe(50);
  });

  it("pages with skip", async () => {
    const page1 = await api.get("/events?range=all&limit=2&skip=0").expect(200);
    const page2 = await api.get("/events?range=all&limit=2&skip=2").expect(200);
    const ids1 = page1.body.events.map((e) => e._id);
    const ids2 = page2.body.events.map((e) => e._id);
    expect(ids1).toHaveLength(2);
    expect(ids2).toHaveLength(2);
    expect(ids1.some((id) => ids2.includes(id))).toBe(false);
  });

  it("returns a total only when asked", async () => {
    expect((await api.get("/events?range=all")).body.total).toBeUndefined();
    expect((await api.get("/events?range=all&withTotal=true")).body.total).toBe(4);
  });

  it("does not leak internal pipeline fields", async () => {
    const res = await api.get("/events?range=all").expect(200);
    for (const event of res.body.events) {
      expect(event).not.toHaveProperty("titleTokens");
      expect(event).not.toHaveProperty("canonicalTitle");
      expect(event).not.toHaveProperty("dayBucket");
      expect(event).not.toHaveProperty("mergeLog");
    }
  });
});

describe("GET /events/:id", () => {
  it("returns a single event", async () => {
    const created = await api.post("/events").send(listing()).expect(201);
    const res = await api.get(`/events/${created.body.id}`).expect(200);
    expect(res.body.title).toBe("Fall Career Fair");
  });

  it("400s on a malformed id and 404s on an absent one", async () => {
    await api.get("/events/not-an-objectid").expect(400);
    await api.get("/events/0123456789abcdef01234567").expect(404);
  });
});

describe("GET /meta and /stats", () => {
  it("lists distinct sources and tags", async () => {
    await api.post("/events/batch").send({
      events: [
        listing({ tags: ["career"], sourceName: "A", sourceUrl: "https://x.edu/1" }),
        listing({ title: "Other Event", tags: ["club"], sourceName: "B", sourceUrl: "https://x.edu/2" }),
      ],
    });
    const res = await api.get("/meta").expect(200);
    expect(res.body.sources).toEqual(["A", "B"]);
    expect(res.body.tags).toEqual(["career", "club"]);
    expect(res.body.totalEvents).toBeGreaterThanOrEqual(0);
  });

  it("computes the duplicate reduction rate from stored state", async () => {
    await api.post("/events/batch").send({
      events: [
        listing(),
        listing({ sourceId: "b", sourceUrl: "https://x.edu/b" }),
        listing({ sourceId: "c", sourceUrl: "https://x.edu/c" }),
        listing({ title: "Something Else Entirely", sourceUrl: "https://x.edu/d" }),
      ],
    });

    const res = await api.get("/stats").expect(200);
    expect(res.body.canonicalEvents).toBe(2);
    expect(res.body.duplicatesMerged).toBe(2);
    expect(res.body.listingsSeen).toBe(4);
    expect(res.body.duplicateReductionRate).toBe(0.5);
  });

  it("does not let a repeated scrape inflate the duplicate count", async () => {
    const batch = { events: [listing(), listing({ sourceId: "b", sourceUrl: "https://x.edu/b" })] };
    await api.post("/events/batch").send(batch);
    await api.post("/events/batch").send(batch);
    await api.post("/events/batch").send(batch);

    const res = await api.get("/stats").expect(200);
    expect(res.body.canonicalEvents).toBe(1);
    expect(res.body.duplicatesMerged).toBe(1);
    expect(res.body.listingsSeen).toBe(2);
  });

  it("returns zeroes rather than NaN on an empty collection", async () => {
    const res = await api.get("/stats").expect(200);
    expect(res.body).toMatchObject({
      canonicalEvents: 0,
      duplicatesMerged: 0,
      duplicateReductionRate: 0,
    });
  });
});

describe("error handling", () => {
  it("returns a JSON 404 for an unknown route", async () => {
    const res = await api.get("/no/such/route").expect(404);
    expect(res.body.error).toBe("not_found");
    expect(res.body.message).toContain("GET /no/such/route");
  });

  it("404s an unknown route on any method", async () => {
    await api.post("/nope").send({}).expect(404);
    await api.delete("/events").expect(404);
  });

  it("returns 400 for malformed JSON rather than crashing", async () => {
    const res = await api
      .post("/events")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(res.status).toBe(400);
  });

  it("never returns an HTML error page", async () => {
    const res = await api.get("/definitely/not/here").expect(404);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
  });

  it("does not advertise the framework", async () => {
    const res = await api.get("/health");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});
