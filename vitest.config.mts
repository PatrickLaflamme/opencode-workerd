import { defineConfig } from "vitest/config"

// Plain Node unit tests for pure modules (no workerd pool: fast, low memory). Modules that import cloudflare:* at runtime
// (index.ts, sandbox.ts) are covered through the pure helpers they delegate to (providers.ts, sandbox-size.ts, release.ts).
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    pool: "threads",
    testTimeout: 10_000,
  },
})
