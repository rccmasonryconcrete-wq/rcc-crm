import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import notificationsRouter from "./notifications";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

function buildApp(companyId: number | null = 42): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (companyId !== null) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = { companyId };
    }
    next();
  });
  app.use(notificationsRouter);
  return app;
}

describe("POST /notifications/:id/read", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("marks an unread notification read and returns the new readAt", async () => {
    const readAt = new Date("2026-05-01T12:00:00.000Z");
    queueDbResults(
      // UPDATE notifications RETURNING ...
      [{ id: 17, readAt }],
    );

    const res = await request(buildApp()).post("/notifications/17/read");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      readAt: readAt.toISOString(),
    });
  });

  it("returns 404 when the notification does not belong to this company", async () => {
    queueDbResults([]);

    const res = await request(buildApp()).post("/notifications/17/read");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Notification not found" });
  });

  it("returns 400 for a non-numeric id", async () => {
    const res = await request(buildApp()).post("/notifications/abc/read");

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "Invalid notification id" });
  });

  it("returns 401 when there is no company context", async () => {
    const res = await request(buildApp(null)).post("/notifications/17/read");

    expect(res.status).toBe(401);
  });
});

describe("POST /notifications/read-all", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("marks every unread notification read and reports how many were updated", async () => {
    queueDbResults(
      // UPDATE notifications WHERE company_id = ? AND read_at IS NULL RETURNING id
      [{ id: 1 }, { id: 2 }, { id: 3 }],
    );

    const res = await request(buildApp()).post("/notifications/read-all");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, updated: 3 });
  });

  it("reports 0 updated when there are no unread notifications", async () => {
    queueDbResults([]);

    const res = await request(buildApp()).post("/notifications/read-all");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, updated: 0 });
  });

  it("returns 401 when there is no company context", async () => {
    const res = await request(buildApp(null)).post("/notifications/read-all");

    expect(res.status).toBe(401);
  });
});

describe("GET /notifications", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("returns the rows from the database, including readAt", async () => {
    const createdAt = new Date("2026-04-30T10:00:00.000Z");
    const readAt = new Date("2026-05-01T08:00:00.000Z");
    queueDbResults([
      {
        id: 1,
        companyId: 42,
        type: "lead_advance_ambiguous",
        title: "Pick a lead",
        message: null,
        relatedType: "estimate",
        relatedId: 99,
        createdAt,
        readAt: null,
      },
      {
        id: 2,
        companyId: 42,
        type: "estimate_signed",
        title: "Quote signed",
        message: "Signed",
        relatedType: "estimate",
        relatedId: 100,
        createdAt,
        readAt,
      },
    ]);

    const res = await request(buildApp()).get("/notifications");

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toMatchObject({ id: 1, readAt: null });
    expect(res.body[1]).toMatchObject({ id: 2, readAt: readAt.toISOString() });
  });
});
