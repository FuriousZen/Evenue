import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/// <reference types="vitest" />

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // Fail the build rather than silently shipping a bundle that needs a
    // browser newer than the deployment targets.
    target: "es2022",
    sourcemap: false,
    // The default is 500 kB; this app is small, so a warning here means
    // something unexpected got pulled in.
    chunkSizeWarningLimit: 400,
  },
  server: {
    port: 5173,
    host: true,
    // In `vite dev` the app calls the same-origin /api path, exactly as it
    // does in production behind nginx. Without this proxy the dev server and
    // the production build would exercise different code paths.
    proxy: {
      "/api": {
        target: process.env.VITE_DEV_API_TARGET || "http://localhost:3000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
  preview: {
    port: 4173,
    host: true,
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./test/setup.js"],
    include: ["test/**/*.test.jsx", "test/**/*.test.js"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.jsx"],
      reporter: ["text", "lcov"],
    },
  },
});
