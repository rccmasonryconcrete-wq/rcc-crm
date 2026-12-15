import { describe, it, expect, vi, beforeEach } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { apiNotFoundHandler, apiErrorHandler } from "./lib/apiErrorHandlers";

// Exercises the real terminal middlewares mounted by app.ts, with throwing
// routes in front (importing app.ts itself would boot the full route tree
// and the real DB).
function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.get("/api/boom", () => {
    throw new Error("kaboom");
  });
  app.get("/api/async-boom", async () => {
    throw new Error("async kaboom");
  });
  app.get("/api/client-error", () => {
    const err = new Error("You did a bad request") as Error & { status: number };
    err.status = 400;
    throw err;
  });
  app.use("/api", apiNotFoundHandler);
  app.use(apiErrorHandler);
  return app;
}

describe("API JSON error handling (no HTML ever escapes under /api)", () => {
  let app: Express;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    app = buildApp();
  });

  it("returns JSON 500 for a synchronous unhandled route error", async () => {
    const res = await request(app).get("/api/boom");
    expect(res.status).toBe(500);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: "Internal server error" });
    // Never leak internals for 5xx:
    expect(res.text).not.toContain("kaboom");
    expect(res.text).not.toContain("<html");
    // ...but the error is logged server-side.
    expect(console.error).toHaveBeenCalled();
  });

  it("returns JSON 500 for an async unhandled route error (Express 5 forwarding)", async () => {
    const res = await request(app).get("/api/async-boom");
    expect(res.status).toBe(500);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: "Internal server error" });
  });

  it("preserves 4xx statuses and their messages", async () => {
    const res = await request(app).get("/api/client-error");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "You did a bad request" });
  });

  it("returns JSON 404 for unknown /api routes instead of Express's HTML page", async () => {
    const res = await request(app).get("/api/definitely-not-a-route");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: "Not found" });
    expect(res.text).not.toContain("<html");
  });
});
