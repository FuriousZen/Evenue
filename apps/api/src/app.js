"use strict";

/**
 * Express 5 application factory.
 *
 * Exported as a factory taking its dependencies so tests can mount the real
 * app against an ephemeral mongod without touching module-level globals, and
 * so `server.js` stays a thin composition root.
 */

const express = require("express");
const cors = require("cors");
const {
  MongoNetworkError,
  MongoServerSelectionError,
  MongoTopologyClosedError,
} = require("mongodb");

const { ping } = require("./db/client");
const { notFound, errorHandler, HttpError } = require("./middleware/errors");
const { search, QueryError } = require("./services/query");
const { ingestOne, ingestBatch, ValidationError } = require("./services/ingest");

/** Hard cap on a single /events/batch submission. */
const MAX_BATCH_SIZE = 500;

/**
 * Parse `CORS_ORIGINS`, a comma-separated allowlist of browser origins.
 *
 * Empty (the default) means no cross-origin access at all: the dashboard
 * calls the API through nginx on the same origin, so nothing needs CORS in
 * the shipped topology, and the write endpoints are unauthenticated, which
 * makes a wildcard the wrong default. Set it only for a dashboard served
 * from a different host, for example `CORS_ORIGINS=https://evenue.example.edu`.
 *
 * @param {unknown} value
 * @returns {string[]|false} an allowlist, or `false` to disable CORS
 */
function parseCorsOrigins(value) {
  if (Array.isArray(value)) return value.length > 0 ? value : false;
  if (typeof value !== "string") return false;
  const origins = value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : false;
}

/**
 * Is this the database being unreachable, as opposed to a bad request or a
 * bug? These are the errors a readiness probe would also catch, and the
 * right answer to a client is 503, not 500.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isInfrastructureError(err) {
  return (
    err instanceof MongoServerSelectionError ||
    err instanceof MongoNetworkError ||
    err instanceof MongoTopologyClosedError
  );
}

/**
 * @param {{db: import('mongodb').Db, events: import('mongodb').Collection,
 *          logger?: object, corsOrigins?: string|string[], bodyLimit?: string,
 *          exposeWhoami?: boolean}} deps
 * @returns {import('express').Express}
 */
function createApp(deps) {
  const { db, events } = deps;
  const logger = deps.logger ?? console;
  const exposeWhoami = deps.exposeWhoami ?? process.env.EXPOSE_WHOAMI === "true";

  const app = express();
  app.disable("x-powered-by");

  app.use(
    cors({
      origin: parseCorsOrigins(deps.corsOrigins ?? process.env.CORS_ORIGINS),
      methods: ["GET", "POST", "OPTIONS"],
    })
  );

  // Express 5 ships express.json() built in (it wraps body-parser); the
  // separate body-parser dependency is unnecessary. Default limit is 100kb,
  // which a 500-event batch exceeds, so it is raised explicitly.
  app.use(express.json({ limit: deps.bodyLimit ?? "8mb" }));

  // ---- Liveness / readiness ----------------------------------------------

  // Liveness: is the process itself wedged? Deliberately does NOT touch the
  // database. A liveness probe that fails during a Mongo outage restart-loops
  // every replica and turns a degraded service into a dead one.
  app.get("/health", (req, res) => {
    res.json({
      ok: true,
      service: "evenue-api",
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  // Readiness: should this pod receive traffic? This one DOES check Mongo,
  // because a pod that cannot reach the database cannot serve requests.
  app.get("/ready", async (req, res) => {
    const result = await ping(db);
    res.status(result.ok ? 200 : 503).json({
      ok: result.ok,
      mongo: result,
    });
  });

  // Which replica answered? Useful when watching a load balancer spread
  // requests, but it names the pod and the process, so it is off unless
  // EXPOSE_WHOAMI=true. When off it is indistinguishable from an unknown route.
  if (exposeWhoami) {
    app.get("/whoami", (req, res) => {
      res.json({ pod: process.env.HOSTNAME ?? null, pid: process.pid });
    });
  }

  // ---- Read side ----------------------------------------------------------

  // No try/catch: Express 5 forwards a rejected promise from an async handler
  // to the error middleware automatically.
  app.get("/events", async (req, res) => {
    const result = await search(events, req.query, {
      withTotal: req.query.withTotal === "true",
    });
    res.json(result);
  });

  app.get("/events/:id", async (req, res) => {
    const { ObjectId } = require("mongodb");
    if (!ObjectId.isValid(req.params.id)) {
      throw new HttpError(400, "invalid event id", { code: "bad_request" });
    }
    const event = await events.findOne(
      { _id: new ObjectId(req.params.id) },
      { projection: { titleTokens: 0, canonicalTitle: 0, dayBucket: 0 } }
    );
    if (!event) throw new HttpError(404, "event not found", { code: "not_found" });
    res.json(event);
  });

  app.get("/meta", async (req, res) => {
    const [sources, tags, total] = await Promise.all([
      events.distinct("sourceName"),
      events.distinct("tags"),
      events.estimatedDocumentCount(),
    ]);
    res.json({
      sources: sources.filter(Boolean).sort(),
      tags: tags.filter(Boolean).sort(),
      totalEvents: total,
    });
  });

  app.get("/stats", async (req, res) => {
    const [aggregate] = await events
      .aggregate([
        {
          $group: {
            _id: null,
            canonicalEvents: { $sum: 1 },
            duplicatesMerged: { $sum: "$duplicateCount" },
            distinctSources: { $addToSet: "$sourceName" },
          },
        },
      ])
      .toArray();

    const canonicalEvents = aggregate?.canonicalEvents ?? 0;
    const duplicatesMerged = aggregate?.duplicatesMerged ?? 0;
    const listingsSeen = canonicalEvents + duplicatesMerged;

    res.json({
      canonicalEvents,
      duplicatesMerged,
      listingsSeen,
      // The headline dedup number, computed from stored state rather than
      // from a remembered counter, so it cannot drift from reality.
      duplicateReductionRate:
        listingsSeen === 0 ? 0 : Number((duplicatesMerged / listingsSeen).toFixed(4)),
      distinctSources: (aggregate?.distinctSources ?? []).filter(Boolean).length,
    });
  });

  // ---- Write side ---------------------------------------------------------

  app.post("/events", async (req, res) => {
    // Express 5 leaves req.body UNDEFINED (not {}) when nothing was parsed,
    // so this must be checked before any property access.
    if (!req.body || typeof req.body !== "object") {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const result = await ingestOne(events, req.body);
    res.status(result.outcome === "inserted" ? 201 : 200).json(result);
  });

  app.post("/events/batch", async (req, res) => {
    if (!req.body || !Array.isArray(req.body.events)) {
      throw new HttpError(400, "body must be {\"events\": [...]}");
    }
    if (req.body.events.length === 0) {
      return res.json({ inserted: 0, updated: 0, merged: 0, failed: 0, results: [], errors: [] });
    }
    if (req.body.events.length > MAX_BATCH_SIZE) {
      throw new HttpError(413, `batch too large: ${req.body.events.length} > ${MAX_BATCH_SIZE}`);
    }

    const summary = await ingestBatch(events, req.body.events);
    res.status(summary.failed > 0 && summary.inserted + summary.merged + summary.updated === 0 ? 400 : 200)
      .json(summary);
  });

  // ---- Tail ---------------------------------------------------------------

  // A terminal, path-less middleware. `app.use('*')` would throw under
  // path-to-regexp v8.
  app.use(notFound());

  // Map domain errors onto HTTP statuses before the generic handler sees them.
  app.use((err, req, res, next) => {
    if (err instanceof ValidationError || err instanceof QueryError) {
      err.status = err.status ?? 400;
    } else if (isInfrastructureError(err)) {
      next(
        new HttpError(503, "database unavailable", {
          code: "service_unavailable",
          details: { cause: err.name },
        })
      );
      return;
    }
    next(err);
  });

  app.use(errorHandler({ logger }));

  return app;
}

module.exports = { createApp, parseCorsOrigins, isInfrastructureError, MAX_BATCH_SIZE };
