import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.js"],
    // Integration tests boot a real mongod via mongodb-memory-server. The
    // first run downloads the binary, which can take a while on a cold cache.
    testTimeout: 120_000,
    hookTimeout: 300_000,
    // Each integration file owns its own mongod + Express app, so files must
    // not share a process-global Mongo connection.
    pool: "forks",
    coverage: {
      provider: "v8",
      include: ["src/**/*.js"],
      reporter: ["text", "lcov"],
    },
  },
});
