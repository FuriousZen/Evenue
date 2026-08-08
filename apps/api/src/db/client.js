"use strict";

/**
 * MongoDB connection management.
 *
 * Targets the Node driver v7 (see package.json). Notable v7 requirements that
 * shape this file:
 *   - Node.js >= 20.19.0 is mandatory.
 *   - `useNewUrlParser` / `useUnifiedTopology` no longer exist even as
 *     accepted no-ops; passing them is an error in TypeScript and pointless
 *     in JS.
 *   - `MongoClient.connect()` now performs a handshake regardless of whether
 *     credentials are configured, so connection problems surface here rather
 *     than on the first query. We keep the explicit connect() for exactly
 *     that fail-fast behaviour, even though operations auto-connect.
 */

const { MongoClient } = require("mongodb");
const { ensureIndexes } = require("./indexes");

const EVENTS_COLLECTION = "events";

/**
 * Resolve the connection URI.
 *
 * There is deliberately NO credential default. The previous implementation
 * fell back to `mongodb://admin:password@localhost:27017`, which meant a
 * misconfigured deployment silently attempted a well-known credential pair.
 * An unauthenticated localhost default is honest about being a dev default.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function resolveMongoUri(env = process.env) {
  if (env.MONGO_URI) return env.MONGO_URI;

  const host = env.MONGO_HOST || "127.0.0.1";
  const port = env.MONGO_PORT || "27017";
  const user = env.MONGO_USERNAME;
  const pass = env.MONGO_PASSWORD;

  if (user && pass) {
    return `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  if (user || pass) {
    throw new Error(
      "MONGO_USERNAME and MONGO_PASSWORD must be set together (or use MONGO_URI)"
    );
  }
  return `mongodb://${host}:${port}`;
}

/**
 * Client options.
 *
 * Driver defaults are 30s server selection and a max pool of 100. We shorten
 * server selection so a dead database surfaces as a fast 503 rather than a
 * 30-second hang that ties up the event loop under load, and we size the pool
 * explicitly so the k6 load test measures a known configuration.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import('mongodb').MongoClientOptions}
 */
function clientOptions(env = process.env) {
  return {
    serverSelectionTimeoutMS: Number(env.MONGO_SERVER_SELECTION_TIMEOUT_MS ?? 5_000),
    connectTimeoutMS: Number(env.MONGO_CONNECT_TIMEOUT_MS ?? 10_000),
    maxPoolSize: Number(env.MONGO_MAX_POOL_SIZE ?? 50),
    minPoolSize: Number(env.MONGO_MIN_POOL_SIZE ?? 5),
    retryWrites: true,
    appName: "evenue-api",
  };
}

/**
 * Connect, select the database, and ensure indexes exist.
 *
 * @param {{uri?: string, dbName?: string, env?: NodeJS.ProcessEnv,
 *          createIndexes?: boolean}} [options]
 * @returns {Promise<{client: import('mongodb').MongoClient,
 *                    db: import('mongodb').Db,
 *                    events: import('mongodb').Collection,
 *                    close: () => Promise<void>}>}
 */
async function connect(options = {}) {
  const env = options.env ?? process.env;
  const uri = options.uri ?? resolveMongoUri(env);
  const dbName = options.dbName ?? env.DB_NAME ?? "evenue";

  const client = new MongoClient(uri, clientOptions(env));
  await client.connect();

  const db = client.db(dbName);
  const events = db.collection(EVENTS_COLLECTION);

  if (options.createIndexes !== false) {
    await ensureIndexes(events);
  }

  return {
    client,
    db,
    events,
    close: () => client.close(),
  };
}

/**
 * Cheap liveness check for the readiness probe.
 * @param {import('mongodb').Db} db
 * @returns {Promise<{ok: boolean, latencyMs: number, error?: string}>}
 */
async function ping(db) {
  const startedAt = Date.now();
  try {
    await db.command({ ping: 1 });
    return { ok: true, latencyMs: Date.now() - startedAt };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error?.message ?? String(error),
    };
  }
}

module.exports = {
  EVENTS_COLLECTION,
  resolveMongoUri,
  clientOptions,
  connect,
  ping,
};
