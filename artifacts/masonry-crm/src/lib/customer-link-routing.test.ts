import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// These guards cover the two pieces that must stay in sync: network-only API
// navigation and a public SPA fallback for previously installed service workers.
describe("customer preview link routing", () => {
  it("keeps API previews out of the offline SPA fallback", () => {
    const config = readFileSync("vite.config.ts", "utf8");
    expect(config).toContain("navigateFallbackDenylist: [/\\/api(?:\\/|$)/]");
    const pattern = /\/api(?:\/|$)/;
    expect(pattern.test("/api/request-info/open/example")).toBe(true);
    expect(pattern.test("/crm/api/request-info/open/example")).toBe(true);
    expect(pattern.test("/request-info/example")).toBe(false);
    expect(pattern.test("/intake/3")).toBe(false);
  });

  it("renders the customer form before the login fallback for cached preview links", () => {
    const app = readFileSync("src/App.tsx", "utf8");
    const publicRouter = app.slice(app.indexOf("function PublicRouter()"));
    const route = '<Route path="/api/request-info/open/:token" component={RequestInfo} />';
    expect(publicRouter).toContain(route);
    expect(publicRouter.indexOf(route)).toBeLessThan(publicRouter.indexOf('<Route path="/login">'));
    expect(publicRouter).toContain('<Route>{() => <AuthGate />}</Route>');
  });
});
