import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  HttpError,
  notFound,
  errorHandler,
  shouldExposeStack,
  normalizeStatus,
  codeForStatus,
} = require("../../src/middleware/errors.js");

/** Minimal Express-shaped response double. */
function makeRes({ headersSent = false } = {}) {
  const res = {
    headersSent,
    statusCode: null,
    body: null,
    status(code) {
      // Mirrors Express 5, which validates the argument and throws on a
      // non-integer or out-of-range status.
      if (!Number.isInteger(code) || code < 100 || code > 999) {
        throw new RangeError(`Invalid status code: ${code}`);
      }
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

const REQ = { method: "GET", originalUrl: "/events", path: "/events" };

describe("normalizeStatus", () => {
  it("passes through a valid 4xx/5xx status", () => {
    expect(normalizeStatus({ status: 404 })).toBe(404);
    expect(normalizeStatus({ statusCode: 503 })).toBe(503);
  });

  it("falls back to 500 for anything unusable", () => {
    // These are exactly the values that would make res.status() THROW inside
    // the error handler, turning an error into a crash.
    expect(normalizeStatus({ status: "500" })).toBe(500);
    expect(normalizeStatus({ status: 0 })).toBe(500);
    expect(normalizeStatus({ status: 99 })).toBe(500);
    expect(normalizeStatus({ status: 1000 })).toBe(500);
    expect(normalizeStatus({ status: 3.5 })).toBe(500);
    expect(normalizeStatus({ status: null })).toBe(500);
    expect(normalizeStatus({})).toBe(500);
    expect(normalizeStatus(undefined)).toBe(500);
  });

  it("rejects informational and success codes as error statuses", () => {
    expect(normalizeStatus({ status: 200 })).toBe(500);
    expect(normalizeStatus({ status: 302 })).toBe(500);
  });
});

describe("codeForStatus", () => {
  it("maps known statuses to stable machine-readable codes", () => {
    expect(codeForStatus(400)).toBe("bad_request");
    expect(codeForStatus(404)).toBe("not_found");
    expect(codeForStatus(409)).toBe("conflict");
    expect(codeForStatus(413)).toBe("payload_too_large");
    expect(codeForStatus(429)).toBe("too_many_requests");
    expect(codeForStatus(503)).toBe("service_unavailable");
    expect(codeForStatus(500)).toBe("internal_error");
    expect(codeForStatus(418)).toBe("request_error");
  });
});

describe("notFound", () => {
  it("responds 404 with the offending method and path", () => {
    const res = makeRes();
    notFound()({ ...REQ, method: "DELETE", path: "/nope" }, res, () => {});
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe("not_found");
    expect(res.body.message).toContain("DELETE /nope");
  });
});

describe("errorHandler", () => {
  const silent = { error: () => {} };

  it("has an arity of 4: Express identifies error handlers by arity alone", () => {
    expect(errorHandler().length).toBe(4);
  });

  it("uses the error's status and message for client errors", () => {
    const res = makeRes();
    errorHandler({ logger: silent })(new HttpError(400, "bad input"), REQ, res, () => {});
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ error: "bad_request", message: "bad input" });
  });

  it("includes details when the error carries them", () => {
    const res = makeRes();
    const err = new HttpError(400, "invalid", { details: ["title too short"] });
    errorHandler({ logger: silent })(err, REQ, res, () => {});
    expect(res.body.details).toEqual(["title too short"]);
  });

  it("does not leak an internal message or stack in production mode", () => {
    const res = makeRes();
    const err = new Error("connection string contains the password");
    errorHandler({ logger: silent, exposeStack: false })(err, REQ, res, () => {});
    expect(res.statusCode).toBe(500);
    expect(res.body.message).toBe("Internal server error");
    expect(res.body.stack).toBeUndefined();
  });

  it("includes the stack in development mode for diagnosability", () => {
    const res = makeRes();
    errorHandler({ logger: silent, exposeStack: true })(new Error("boom"), REQ, res, () => {});
    expect(Array.isArray(res.body.stack)).toBe(true);
    expect(res.body.message).toBe("boom");
  });

  it("hides the stack by default, even when NODE_ENV is unset", () => {
    expect(shouldExposeStack({})).toBe(false);
    expect(shouldExposeStack({ NODE_ENV: "production" })).toBe(false);
    expect(shouldExposeStack({ NODE_ENV: "test" })).toBe(false);
    expect(shouldExposeStack({ NODE_ENV: "development" })).toBe(true);
    expect(shouldExposeStack({ EXPOSE_STACK: "true" })).toBe(true);
    expect(shouldExposeStack({ EXPOSE_STACK: "1" })).toBe(false);

    const res = makeRes();
    errorHandler({ logger: silent })(new Error("secret path"), REQ, res, () => {});
    expect(res.body.message).toBe("Internal server error");
    expect(res.body.stack).toBeUndefined();
  });

  it("delegates to the default handler once headers are already sent", () => {
    const res = makeRes({ headersSent: true });
    const next = vi.fn();
    const err = new Error("late failure");
    errorHandler({ logger: silent })(err, REQ, res, next);
    expect(next).toHaveBeenCalledWith(err);
    expect(res.statusCode).toBeNull();
  });

  it("does not crash on an error carrying a bogus status", () => {
    // This is the failure mode the normalization exists to prevent: without
    // it, res.status("500") throws INSIDE the error handler.
    const res = makeRes();
    const err = Object.assign(new Error("weird"), { status: "500" });
    expect(() => errorHandler({ logger: silent })(err, REQ, res, () => {})).not.toThrow();
    expect(res.statusCode).toBe(500);
  });

  it("handles a non-Error thrown value", () => {
    const res = makeRes();
    expect(() => errorHandler({ logger: silent })("just a string", REQ, res, () => {})).not.toThrow();
    expect(res.statusCode).toBe(500);
  });

  it("logs 5xx but stays quiet for 4xx", () => {
    const logger = { error: vi.fn() };
    const handler = errorHandler({ logger });

    handler(new HttpError(400, "client mistake"), REQ, makeRes(), () => {});
    expect(logger.error).not.toHaveBeenCalled();

    handler(new Error("server mistake"), REQ, makeRes(), () => {});
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe("HttpError", () => {
  it("carries status, code and details", () => {
    const err = new HttpError(409, "conflict", { code: "dup", details: { id: 1 } });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("HttpError");
    expect(err.status).toBe(409);
    expect(err.code).toBe("dup");
    expect(err.details).toEqual({ id: 1 });
  });

  it("defaults code and details to null", () => {
    const err = new HttpError(500, "oops");
    expect(err.code).toBeNull();
    expect(err.details).toBeNull();
  });
});
