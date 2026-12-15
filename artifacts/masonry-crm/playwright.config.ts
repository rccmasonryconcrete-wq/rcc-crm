import { defineConfig, devices } from "@playwright/test";

// The masonry-crm web app is served behind the Replit proxy at the
// project's REPLIT_DEV_DOMAIN. The dev workflow `artifacts/masonry-crm: web`
// (Vite) needs to be running for these e2e tests to work end-to-end.
//
// Tests are intentionally separate from the vitest unit tests
// (`src/**/*.test.ts(x)`) — Playwright owns `e2e/**/*.spec.ts`.
const baseURL = process.env.E2E_BASE_URL
  ?? (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : "http://localhost:5173");

// On Replit's NixOS image, Playwright's downloaded browser binaries are not
// patched for the Nix runtime (they fail to load shared libs like
// libglib-2.0.so.0). Point Playwright at a Nix-provided Chromium when one is
// available via PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH; outside Replit this is
// unset and Playwright falls back to its own bundled browser as usual.
const chromiumExecutablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  retries: 0,
  reporter: "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    ignoreHTTPSErrors: true,
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(chromiumExecutablePath ? { launchOptions: { executablePath: chromiumExecutablePath } } : {}),
      },
    },
  ],
});
