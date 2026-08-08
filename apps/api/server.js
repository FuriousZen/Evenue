#!/usr/bin/env node
"use strict";

/**
 * Composition root: connect to Mongo, build the app, listen, and shut down
 * cleanly.
 *
 * Graceful shutdown matters here beyond tidiness: Kubernetes sends SIGTERM
 * and then waits `terminationGracePeriodSeconds` before SIGKILL. Without a
 * handler, in-flight requests are severed on every rollout.
 */

require("dotenv").config();

const { connect } = require("./src/db/client");
const { createApp } = require("./src/app");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS || 10_000);

async function main() {
  const connection = await connect();
  console.log(`Connected to MongoDB database "${connection.db.databaseName}"`);

  const app = createApp({ db: connection.db, events: connection.events });

  const server = app.listen(PORT, HOST, () => {
    console.log(`Evenue API listening on http://${HOST}:${PORT}`);
  });

  // Express 5 invokes the listen callback with an error instead of throwing.
  server.on("error", (error) => {
    console.error("Server error:", error);
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down...`);

    const forceExit = setTimeout(() => {
      console.error("Graceful shutdown timed out; forcing exit.");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close(async () => {
      try {
        await connection.close();
        console.log("Shutdown complete.");
        process.exit(0);
      } catch (error) {
        console.error("Error during shutdown:", error);
        process.exit(1);
      }
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => {
  console.error("Failed to start:", error);
  process.exit(1);
});
