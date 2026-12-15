import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
    // Under a loaded full-suite validation run, heavy cold imports can blow
    // the default 5s per-test budget and cascade timeouts onto unrelated
    // tests. Give every test generous headroom.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
