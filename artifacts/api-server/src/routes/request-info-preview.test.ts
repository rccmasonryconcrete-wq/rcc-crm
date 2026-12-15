import { beforeEach, describe, expect, it, vi } from "vitest";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

vi.mock("../lib/companyIdentity", () => ({
  getCompanyIdentity: vi.fn(async () => ({
    name: "RCC Masonry & Concrete",
    isRcc: true,
    logoUrl: null,
  })),
}));

import { requestInfoPrivateRouter, requestInfoPublicRouter } from "./request-info";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

const TOKEN = "preview-token";

function buildPublicApp(): Express {
  const app = express();
  app.use(requestInfoPublicRouter);
  return app;
}

function buildPrivateApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(requestInfoPrivateRouter);
  return app;
}

beforeEach(() => {
  resetDbQueue();
});

describe("customer request link preview", () => {
  it("serves customer-friendly Open Graph metadata before opening the form", async () => {
    queueDbResults([{ token: TOKEN, companyId: 42, status: "pending" }]);

    const res = await request(buildPublicApp()).get(`/request-info/open/${TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.text).toContain("RCC Masonry &amp; Concrete — Tell us about your project");
    expect(res.text).toContain(`/api/request-info/open/${TOKEN}/og-image`);
    expect(res.text).toContain(`window.location.replace(\"/request-info/${TOKEN}\")`);
    expect(res.text).not.toContain("CRM Software");
  });

  it("renders the selected project-request preview as a 1200×630 PNG", async () => {
    queueDbResults([{ token: TOKEN, companyId: 42, status: "pending" }]);

    const res = await request(buildPublicApp())
      .get(`/request-info/open/${TOKEN}/og-image`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("image/png");
    expect(Buffer.isBuffer(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(10_000);
  });

  it("returns the preview-aware URL when an admin creates a form link", async () => {
    queueDbResults([]);

    const res = await request(buildPrivateApp()).post("/request-info/send").send({});

    expect(res.status).toBe(201);
    expect(new URL(res.body.link).pathname).toMatch(/^\/api\/request-info\/open\/[a-f0-9]{64}$/);
  });
});