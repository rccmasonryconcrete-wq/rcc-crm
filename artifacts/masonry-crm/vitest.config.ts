import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // vite-plugin-pwa isn't loaded here, so its virtual module wouldn't
      // resolve; point it at a no-op stub (tests mock it when needed).
      "virtual:pwa-register": path.resolve(
        import.meta.dirname,
        "src/test/pwa-register-stub.ts",
      ),
      "@": path.resolve(import.meta.dirname, "src"),
      "@assets": path.resolve(
        import.meta.dirname,
        "..",
        "..",
        "attached_assets",
      ),
    },
    dedupe: ["react", "react-dom"],
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./vitest.setup.ts"],
    css: false,
    // Under a loaded full-suite run (e.g. CI validation running several
    // suites in parallel), jsdom cold-imports of heavy component graphs can
    // blow the default 5s per-test budget and cascade timeouts across
    // unrelated tests. Give every test generous headroom instead of patching
    // timeouts test-by-test.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
