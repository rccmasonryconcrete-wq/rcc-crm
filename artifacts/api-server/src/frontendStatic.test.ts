// The API server also serves the built CRM app (one Render web service).
import { describe, it, expect, beforeAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("./test/dbMock");
  return { ...actual, db: mockDb };
});

let app: import("express").Express;

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crm-frontend-"));
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>CRM app</title>");
  fs.writeFileSync(path.join(dir, "assets", "app-abc123.js"), "console.log(1)");
  process.env.FRONTEND_DIR = dir;
  vi.resetModules();
  app = (await import("./app")).default;
});

describe("serving the CRM app", () => {
  it("serves index.html for app pages (single-page app routes)", async () => {
    const res = await request(app).get("/rtp-leads");
    expect(res.status).toBe(200);
    expect(res.text).toContain("<title>CRM app</title>");
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("serves built assets with long caching", async () => {
    const res = await request(app).get("/assets/app-abc123.js");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("immutable");
  });

  it("keeps /api routes as JSON (never the app page)", async () => {
    const res = await request(app).get("/api/does-not-exist");
    expect([401, 404]).toContain(res.status);
    expect(res.text).not.toContain("CRM app");
    expect(res.headers["content-type"]).toContain("application/json");
  });
});
