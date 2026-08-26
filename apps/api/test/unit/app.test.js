import { describe, it, expect } from "vitest";
import request from "supertest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { MongoServerSelectionError, MongoNetworkError } = require("mongodb");
const { createApp, parseCorsOrigins, isInfrastructureError } = require("../../src/app.js");

/**
 * The app factory against stub dependencies. Everything here is about the
 * HTTP surface (CORS, optional routes, error mapping), none of it needs a
 * database, so a collection double that throws on demand is enough.
 */

const silent = { error() {}, log() {}, warn() {} };

/** A collection whose every method throws the given error. */
function failingCollection(error) {
  const thrower = async () => {
    throw error;
  };
  return {
    findOne: thrower,
    find: () => ({
      sort: () => ({ skip: () => ({ limit: () => ({ toArray: thrower }) }) }),
    }),
    insertOne: thrower,
    updateOne: thrower,
    distinct: thrower,
    estimatedDocumentCount: thrower,
    aggregate: () => ({ toArray: thrower }),
  };
}

function app(over = {}) {
  return createApp({ db: {}, events: failingCollection(new Error("unused")), logger: silent, ...over });
}

const listing = {
  title: "Fall Career Fair",
  startTime: "2026-09-24T14:00:00.000Z",
  sourceUrl: "https://example.edu/events/1",
};

describe("parseCorsOrigins", () => {
  it("treats empty or missing as no cross-origin access", () => {
    expect(parseCorsOrigins(undefined)).toBe(false);
    expect(parseCorsOrigins("")).toBe(false);
    expect(parseCorsOrigins(" , ")).toBe(false);
    expect(parseCorsOrigins([])).toBe(false);
  });

  it("splits a comma-separated allowlist and trims each entry", () => {
    expect(parseCorsOrigins("https://a.edu, https://b.edu ,")).toEqual([
      "https://a.edu",
      "https://b.edu",
    ]);
    expect(parseCorsOrigins(["https://a.edu"])).toEqual(["https://a.edu"]);
  });
});

describe("CORS", () => {
  it("sends no CORS headers by default", async () => {
    const res = await request(app()).get("/health").set("Origin", "https://evil.example").expect(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("echoes only an allowlisted origin", async () => {
    const server = app({ corsOrigins: "https://dash.example.edu,https://alt.example.edu" });
    const allowed = await request(server).get("/health").set("Origin", "https://alt.example.edu");
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://alt.example.edu");

    const denied = await request(server).get("/health").set("Origin", "https://evil.example");
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("never answers with a wildcard", async () => {
    const server = app({ corsOrigins: "https://dash.example.edu" });
    const res = await request(server).get("/health").set("Origin", "https://dash.example.edu");
    expect(res.headers["access-control-allow-origin"]).not.toBe("*");
  });
});

describe("/whoami", () => {
  it("is absent by default", async () => {
    await request(app()).get("/whoami").expect(404);
  });

  it("identifies the process when explicitly enabled", async () => {
    const res = await request(app({ exposeWhoami: true })).get("/whoami").expect(200);
    expect(res.body.pid).toBe(process.pid);
  });
});

describe("database outage", () => {
  it("isInfrastructureError recognises driver connectivity errors only", () => {
    expect(isInfrastructureError(new MongoServerSelectionError("no primary", {}))).toBe(true);
    expect(isInfrastructureError(new MongoNetworkError("reset"))).toBe(true);
    expect(isInfrastructureError(new Error("boom"))).toBe(false);
    expect(isInfrastructureError(null)).toBe(false);
  });

  it("answers 503 on a batch, not 400 with one failure per item", async () => {
    const server = app({ events: failingCollection(new MongoServerSelectionError("no primary", {})) });
    const res = await request(server)
      .post("/events/batch")
      .send({ events: [listing, { ...listing, title: "Another Event" }] })
      .expect(503);
    expect(res.body.error).toBe("service_unavailable");
    expect(res.body.failed).toBeUndefined();
  });

  it("answers 503 on a single ingest and on a read", async () => {
    const server = app({ events: failingCollection(new MongoNetworkError("connection reset")) });
    await request(server).post("/events").send(listing).expect(503);
    await request(server).get("/events").expect(503);
  });

  it("still reports an ordinary bug as 500", async () => {
    const server = app({ events: failingCollection(new TypeError("undefined is not a function")) });
    const res = await request(server).get("/events").expect(500);
    expect(res.body.error).toBe("internal_error");
  });
});
