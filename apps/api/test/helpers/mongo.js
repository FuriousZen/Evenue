import { MongoMemoryServer } from "mongodb-memory-server";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { connect } = require("../../src/db/client.js");
const { createApp } = require("../../src/app.js");

/**
 * Boot a REAL mongod (downloaded and run by mongodb-memory-server), connect
 * the app's own db client to it, and create the app's real indexes.
 *
 * These are genuine integration tests: no mocked driver, no in-memory fake.
 * The index definitions, the unique-constraint behaviour, `$text` search and
 * the aggregation pipeline are all exercised against a real server.
 *
 * Platform note: Debian 12 on arm64 has no published mongod build, so the
 * distro is pinned to ubuntu-22.04 in package.json's
 * `config.mongodbMemoryServer`. Both ship OpenSSL 3.x, so the Ubuntu binary
 * runs correctly on bookworm.
 *
 * @returns {Promise<{server, connection, app, events, db, cleanup, reset}>}
 */
export async function startTestMongo() {
  const server = await MongoMemoryServer.create();
  const uri = server.getUri();

  const connection = await connect({ uri, dbName: "evenue_test" });
  const app = createApp({
    db: connection.db,
    events: connection.events,
    logger: { error: () => {}, log: () => {}, warn: () => {} },
  });

  return {
    server,
    connection,
    app,
    db: connection.db,
    events: connection.events,
    /** Empty the collection between tests without dropping the indexes. */
    async reset() {
      await connection.events.deleteMany({});
    },
    async cleanup() {
      await connection.close();
      await server.stop();
    },
  };
}

/**
 * Build a valid listing payload with sensible defaults.
 *
 * `endTime` is DERIVED from whatever `startTime` ends up being (four hours
 * later) unless the caller sets it explicitly. Hard-coding it would mean that
 * overriding only `startTime` silently produces an end-before-start payload
 * that the validator correctly rejects, making every such test fail for the
 * wrong reason.
 *
 * @param {object} [over]
 * @returns {object}
 */
export function listing(over = {}) {
  const base = {
    title: "Fall Career Fair",
    description: "Meet employers from across the region.",
    startTime: "2026-09-24T14:00:00.000Z",
    location: "John Paul Jones Arena",
    org: "UVA Career Center",
    tags: ["career", "job-fair"],
    sourceName: "UVA Career Center",
    sourceId: "test-source",
    sourceUrl: "https://example.edu/events/fall-career-fair",
    ...over,
  };
  if (!("endTime" in over)) {
    base.endTime = new Date(Date.parse(base.startTime) + 4 * 60 * 60 * 1000).toISOString();
  }
  return base;
}
