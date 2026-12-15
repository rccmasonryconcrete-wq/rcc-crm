import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// Stub the session layer so requireAdmin in auth.ts sees an admin
// session with a known companyId without us needing real cookies.
vi.mock("../lib/auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/auth");
  return {
    ...actual,
    getSessionId: vi.fn(() => "test-sid"),
    getSession: vi.fn(async () => ({
      pinVerified: true,
      verifiedPortal: "admin",
      companyId: 42,
      userId: 1,
    })),
    updateSession: vi.fn(async () => undefined),
  };
});

// Mock the shared streaming helper so the admin route test can assert
// inline-vs-attachment behavior end-to-end without touching object storage.
vi.mock("../lib/insuranceDocStream", () => ({
  streamCompanyInsuranceDoc: vi.fn(async (res, params) => {
    if (!params.objectPath) {
      res.status(404).json({ error: "Document not on file" });
      return;
    }
    res.setHeader("Content-Type", "application/pdf");
    const disposition = params.forceDownload ? "attachment" : "inline";
    res.setHeader("Content-Disposition", `${disposition}; filename="${params.fileName ?? "x"}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).end();
  }),
}));

import authRouter from "./auth";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(authRouter);
  return app;
}

describe("Admin company insurance download (/companies/current/insurance-document/:type)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("400 when the document type is unknown", async () => {
    const res = await request(app).get("/companies/current/insurance-document/not-a-real-type");
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "Invalid document type" });
  });

  it("404 when the admin's company has no doc of that type on file", async () => {
    queueDbResults(
      [{
        id: 42,
        generalLiabilityDocPath: null,
        generalLiabilityDocName: null,
        workersCompDocPath: null,
        workersCompDocName: null,
      }],
    );
    const res = await request(app).get("/companies/current/insurance-document/general-liability");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Document not on file" });
  });

  it("streams the document inline via the shared helper when on file", async () => {
    queueDbResults(
      [{
        id: 42,
        generalLiabilityDocPath: "/objects/uploads/abc",
        generalLiabilityDocName: "GL.pdf",
        workersCompDocPath: null,
        workersCompDocName: null,
      }],
    );
    const res = await request(app).get("/companies/current/insurance-document/general-liability");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.headers["content-disposition"]).toContain("inline");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("forces a save-as response when ?download=1 is passed", async () => {
    queueDbResults(
      [{
        id: 42,
        generalLiabilityDocPath: "/objects/uploads/abc",
        generalLiabilityDocName: "GL.pdf",
        workersCompDocPath: null,
        workersCompDocName: null,
      }],
    );
    const res = await request(app).get("/companies/current/insurance-document/general-liability?download=1");
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toContain("attachment");
  });
});
