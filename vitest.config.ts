import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    testTimeout: 10000,
    // Use Node pool instead of Bun — better-sqlite3 requires native Node bindings
    pool: "forks",
  },
});
