import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  mapConcurrent,
  validateEvent,
  withSourceTags,
  harvestSource,
  harvestAll,
  publishEvents,
} = require("../../src/pipeline.js");
const {
  HostRateLimiter,
  createFetcher,
  backoffDelay,
  isRetryable,
  retryAfterMs,
  HttpError,
} = require("../../src/fetcher.js");

const goodEvent = (over = {}) => ({
  title: "Fall Career Fair",
  startTime: "2026-09-24T14:00:00.000Z",
  sourceUrl: "https://x.edu/e/1",
  ...over,
});

describe("mapConcurrent", () => {
  it("preserves input order regardless of completion order", async () => {
    const out = await mapConcurrent([30, 10, 20, 0], 4, async (ms, i) => {
      await new Promise((r) => setTimeout(r, ms));
      return i;
    });
    expect(out).toEqual([0, 1, 2, 3]);
  });

  it("never exceeds the concurrency limit", async () => {
    let active = 0;
    let peak = 0;
    await mapConcurrent(Array.from({ length: 20 }, (_, i) => i), 3, async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    });
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("handles an empty list", async () => {
    expect(await mapConcurrent([], 4, async () => 1)).toEqual([]);
  });
});

describe("validateEvent", () => {
  it("accepts a well-formed event", () => {
    expect(validateEvent(goodEvent()).ok).toBe(true);
  });

  it("rejects short or absurdly long titles", () => {
    expect(validateEvent(goodEvent({ title: "ab" })).reason).toBe("title-too-short");
    expect(validateEvent(goodEvent({ title: "x".repeat(501) })).reason).toBe("title-too-long");
  });

  it("rejects an unparseable start time", () => {
    expect(validateEvent(goodEvent({ startTime: "soon" })).reason).toBe("unparseable-start-time");
  });

  it("rejects sentinel years that feeds emit for missing dates", () => {
    expect(validateEvent(goodEvent({ startTime: "1970-01-01T00:00:00Z" })).reason).toBe(
      "implausible-year"
    );
    expect(validateEvent(goodEvent({ startTime: "9999-01-01T00:00:00Z" })).reason).toBe(
      "implausible-year"
    );
  });

  it("rejects a missing or non-http source url", () => {
    expect(validateEvent(goodEvent({ sourceUrl: "" })).reason).toBe(
      "missing-or-invalid-source-url"
    );
    expect(validateEvent(goodEvent({ sourceUrl: "javascript:alert(1)" })).reason).toBe(
      "missing-or-invalid-source-url"
    );
  });

  it("rejects an end time before the start time", () => {
    expect(
      validateEvent(goodEvent({ endTime: "2026-09-24T10:00:00.000Z" })).reason
    ).toBe("end-before-start");
  });

  it("rejects non-objects", () => {
    expect(validateEvent(null).ok).toBe(false);
    expect(validateEvent("nope").ok).toBe(false);
  });
});

describe("harvestSource failure isolation", () => {
  const source = { id: "s1", institution: "Test U", name: "S1", adapter: "ics", url: "https://x.edu/c.ics" };

  it("never throws when the adapter throws", async () => {
    const fetcher = {
      get: () => Promise.reject(Object.assign(new Error("boom"), { code: "ECONNRESET" })),
    };
    const result = await harvestSource(source, fetcher);
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("ECONNRESET");
    expect(result.events).toEqual([]);
  });

  it("reports an unknown adapter as a failure rather than crashing", async () => {
    const result = await harvestSource({ ...source, adapter: "carrier-pigeon" }, { get: vi.fn() });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("ENOADAPTER");
  });

  it("counts rejected events by reason", async () => {
    const doc = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:1",
      "SUMMARY:Valid Career Fair",
      "DTSTART:20260924T140000Z",
      "URL:https://x.edu/e/1",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:2",
      "SUMMARY:ab",
      "DTSTART:20260924T140000Z",
      "URL:https://x.edu/e/2",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const fetcher = { get: async () => ({ data: doc, status: 200, headers: {} }) };
    const result = await harvestSource(source, fetcher, { windowDays: 100000 });
    expect(result.ok).toBe(true);
    expect(result.validCount).toBe(1);
    expect(result.rejected["title-too-short"]).toBe(1);
  });
});

describe("registry tags on harvested events", () => {
  it("withSourceTags puts registry tags first, keeps feed tags, drops repeats", () => {
    const source = { id: "s", tags: ["career", "job-fair"] };
    const event = withSourceTags(source, { title: "x", tags: ["Career Fair", "job-fair", " ", 7] });
    expect(event.tags).toEqual(["career", "job-fair", "Career Fair"]);
  });

  it("withSourceTags tolerates a source or event with no tags at all", () => {
    expect(withSourceTags({ id: "s" }, { title: "x" }).tags).toEqual([]);
    expect(withSourceTags({ id: "s", tags: ["campus"] }, { title: "x" }).tags).toEqual(["campus"]);
  });

  it("harvestSource stamps every valid event with the source's registry tags", async () => {
    const source = {
      id: "ics-career-test",
      institution: "Test U",
      name: "Test U Career Center",
      adapter: "ics",
      url: "https://x.edu/career.ics",
      tags: ["career", "job-fair"],
    };
    const doc = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:1",
      "SUMMARY:Fall Career Fair",
      "DTSTART:20260924T140000Z",
      "CATEGORIES:Employers,Career Fair",
      "URL:https://x.edu/e/1",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:2",
      "SUMMARY:Resume Review Drop-in",
      "DTSTART:20260925T140000Z",
      "URL:https://x.edu/e/2",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const fetcher = { get: async () => ({ data: doc, status: 200, headers: {} }) };

    const result = await harvestSource(source, fetcher, { windowDays: 100000 });
    expect(result.ok).toBe(true);
    expect(result.events).toHaveLength(2);
    for (const event of result.events) {
      expect(event.tags).toEqual(expect.arrayContaining(["career", "job-fair"]));
    }
    expect(result.events[0].tags).toEqual(["career", "job-fair", "Employers", "Career Fair"]);
    expect(result.events[1].tags).toEqual(["career", "job-fair"]);
  });
});

describe("harvestAll", () => {
  it("keeps going when some sources fail", async () => {
    const sources = [
      { id: "ok1", institution: "A", name: "A", adapter: "ics", url: "https://a.edu/c.ics" },
      { id: "bad", institution: "B", name: "B", adapter: "ics", url: "https://b.edu/c.ics" },
      { id: "ok2", institution: "C", name: "C", adapter: "ics", url: "https://c.edu/c.ics" },
    ];
    const doc = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:1",
      "SUMMARY:Career Fair",
      "DTSTART:20260924T140000Z",
      "URL:https://x.edu/e/1",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const fetcher = {
      async get(url) {
        if (url.includes("b.edu")) throw Object.assign(new Error("503"), { status: 503 });
        return { data: doc, status: 200, headers: {} };
      },
    };

    const { summary, events } = await harvestAll(sources, fetcher, {
      concurrency: 3,
      windowDays: 100000,
    });
    expect(summary.sourcesAttempted).toBe(3);
    expect(summary.sourcesSucceeded).toBe(2);
    expect(summary.sourcesFailed).toBe(1);
    expect(summary.failures[0].sourceId).toBe("bad");
    expect(events).toHaveLength(2);
  });
});

describe("publishEvents", () => {
  it("batches and aggregates the API's counters", async () => {
    const seen = [];
    const post = vi.fn(async (_url, body) => {
      seen.push(body.events.length);
      return { data: { inserted: body.events.length - 1, merged: 1, failed: 0 } };
    });
    const events = Array.from({ length: 250 }, (_, i) => goodEvent({ title: `Event ${i}` }));
    const stats = await publishEvents(events, { apiBase: "http://api", batchSize: 100, post });

    expect(seen).toEqual([100, 100, 50]);
    expect(stats.batches).toBe(3);
    expect(stats.sent).toBe(250);
    expect(stats.merged).toBe(3);
    expect(stats.inserted).toBe(247);
  });

  it("records a failed batch without aborting the rest", async () => {
    let call = 0;
    const post = vi.fn(async (_url, body) => {
      call++;
      if (call === 1) throw Object.assign(new Error("500"), { response: { status: 500 } });
      return { data: { inserted: body.events.length, merged: 0, failed: 0 } };
    });
    const events = Array.from({ length: 150 }, (_, i) => goodEvent({ title: `E${i}` }));
    const stats = await publishEvents(events, { apiBase: "http://api", batchSize: 100, post });

    expect(stats.batches).toBe(2);
    expect(stats.failed).toBe(100);
    expect(stats.inserted).toBe(50);
    expect(stats.errors).toHaveLength(1);
    expect(stats.errors[0].status).toBe(500);
  });
});

describe("fetcher retry policy", () => {
  it("retries 5xx and 429 but not 404", () => {
    expect(isRetryable({ response: { status: 503 } })).toBe(true);
    expect(isRetryable({ response: { status: 429 } })).toBe(true);
    expect(isRetryable({ response: { status: 404 } })).toBe(false);
    expect(isRetryable({ response: { status: 403 } })).toBe(false);
    expect(isRetryable({ code: "ECONNRESET" })).toBe(true);
    expect(isRetryable({ code: "ENOTFOUND" })).toBe(false);
  });

  it("honours Retry-After in seconds and as an HTTP date", () => {
    expect(retryAfterMs({ response: { headers: { "retry-after": "5" } } })).toBe(5000);
    const future = new Date(Date.now() + 10_000).toUTCString();
    expect(retryAfterMs({ response: { headers: { "retry-after": future } } })).toBeGreaterThan(0);
    expect(retryAfterMs({ response: { headers: {} } })).toBeNull();
  });

  it("caps exponential backoff at the configured maximum", () => {
    const opts = { backoffBaseMs: 500, backoffMaxMs: 8000 };
    // rng()===1 gives the full jittered window.
    expect(backoffDelay(0, opts, () => 1)).toBe(500);
    expect(backoffDelay(3, opts, () => 1)).toBe(4000);
    expect(backoffDelay(10, opts, () => 1)).toBe(8000);
    expect(backoffDelay(5, opts, () => 0)).toBe(0);
  });

  it("retries a retryable failure then succeeds", async () => {
    let attempts = 0;
    const client = {
      get: async () => {
        attempts++;
        if (attempts < 3) throw Object.assign(new Error("503"), { response: { status: 503 } });
        return { data: "ok", status: 200, headers: {} };
      },
    };
    const fetcher = createFetcher({
      client,
      retries: 3,
      minHostIntervalMs: 0,
      sleepFn: async () => {},
      rng: () => 0,
    });
    const result = await fetcher.get("https://x.edu/a");
    expect(result.data).toBe("ok");
    expect(result.attempts).toBe(3);
  });

  it("does not retry a non-retryable failure", async () => {
    let attempts = 0;
    const client = {
      get: async () => {
        attempts++;
        throw Object.assign(new Error("404"), { response: { status: 404 } });
      },
    };
    const fetcher = createFetcher({
      client,
      retries: 3,
      minHostIntervalMs: 0,
      sleepFn: async () => {},
    });
    await expect(fetcher.get("https://x.edu/a")).rejects.toBeInstanceOf(HttpError);
    expect(attempts).toBe(1);
  });

  it("gives up after the retry budget and reports attempt count", async () => {
    const client = {
      get: async () => {
        throw Object.assign(new Error("503"), { response: { status: 503 } });
      },
    };
    const fetcher = createFetcher({
      client,
      retries: 2,
      minHostIntervalMs: 0,
      sleepFn: async () => {},
      rng: () => 0,
    });
    await expect(fetcher.get("https://x.edu/a")).rejects.toMatchObject({
      name: "HttpError",
      status: 503,
      attempts: 3,
    });
  });
});

describe("HostRateLimiter", () => {
  it("serializes requests to the same host", async () => {
    const limiter = new HostRateLimiter(0);
    const order = [];
    await Promise.all([
      limiter.schedule("a.edu", async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push("first");
      }),
      limiter.schedule("a.edu", async () => {
        order.push("second");
      }),
    ]);
    expect(order).toEqual(["first", "second"]);
  });

  it("lets different hosts run in parallel", async () => {
    const limiter = new HostRateLimiter(0);
    const order = [];
    await Promise.all([
      limiter.schedule("a.edu", async () => {
        await new Promise((r) => setTimeout(r, 25));
        order.push("slow");
      }),
      limiter.schedule("b.edu", async () => {
        order.push("fast");
      }),
    ]);
    expect(order).toEqual(["fast", "slow"]);
  });

  it("does not wedge a host's queue when one task rejects", async () => {
    const limiter = new HostRateLimiter(0);
    await expect(
      limiter.schedule("a.edu", async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    await expect(limiter.schedule("a.edu", async () => "ok")).resolves.toBe("ok");
  });
});
