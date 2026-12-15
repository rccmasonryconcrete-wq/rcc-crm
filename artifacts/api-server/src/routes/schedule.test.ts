import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

import scheduleRouter from "./schedule";
import { queueDbResults, resetDbQueue } from "../test/dbMock";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Stub the auth context the route reads via `req.user?.companyId`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId: 42 };
    next();
  });
  app.use(scheduleRouter);
  return app;
}

// Minimal body that satisfies UpdateScheduleEntryBody (= CreateScheduleEntryBody
// + expectedUpdatedAt). `title` and `date` are the only non-defaulted required
// fields; `jobId`/`clientId` are left null so the handler skips the ownership
// lookups and the only queued DB ops are the conditional UPDATE (+ the stale
// re-read on conflict).
function makeUpdateBody(overrides: Record<string, unknown> = {}) {
  return {
    title: "Concrete delivery",
    date: "2026-07-02",
    type: "delivery",
    ...overrides,
  };
}

describe("PUT /schedule/:id (manual-entry update — concurrency)", () => {
  let app: Express;

  beforeEach(() => {
    resetDbQueue();
    app = buildApp();
  });

  it("happy path: 200 when expectedUpdatedAt matches and returns the updated entry", async () => {
    const expected = new Date("2026-07-01T12:00:00.000Z");
    const newUpdatedAt = new Date("2026-07-01T12:05:00.000Z");

    queueDbResults(
      // Conditional UPDATE scheduleTable RETURNING → row exists (still fresh)
      [
        {
          id: 7,
          companyId: 42,
          jobId: null,
          clientId: null,
          title: "Concrete delivery",
          date: "2026-07-02",
          startTime: null,
          endTime: null,
          crew: null,
          notes: null,
          type: "delivery",
          createdAt: new Date("2026-06-20T10:00:00.000Z"),
          updatedAt: newUpdatedAt,
        },
      ],
    );

    const res = await request(app)
      .put("/schedule/7")
      .send(makeUpdateBody({ expectedUpdatedAt: expected.toISOString() }));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: 7,
      title: "Concrete delivery",
      date: "2026-07-02",
      type: "delivery",
      updatedAt: newUpdatedAt.toISOString(),
    });
  });

  it("returns 400 when expectedUpdatedAt is missing entirely", async () => {
    // No DB results queued — validateBody must reject before any DB work.
    const res = await request(app).put("/schedule/7").send(makeUpdateBody());

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/expectedUpdatedAt is required/);
  });

  it("returns 400 when expectedUpdatedAt is a malformed timestamp string", async () => {
    // No DB results queued — validateBody must reject before any DB work.
    const res = await request(app)
      .put("/schedule/7")
      .send(makeUpdateBody({ expectedUpdatedAt: "not-a-date" }));

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/Invalid expectedUpdatedAt/);
  });

  it("returns 409 with the stale_write envelope when expectedUpdatedAt is out-of-date", async () => {
    const stale = new Date("2026-07-01T11:00:00.000Z");
    const latest = new Date("2026-07-01T13:00:00.000Z");

    queueDbResults(
      // 1) Conditional UPDATE scheduleTable RETURNING → empty (someone else
      //    moved the row past the expected version)
      [],
      // 2) buildStaleRowConflict SELECT scheduleTable → latest updatedAt
      [{ updatedAt: latest }],
    );

    const res = await request(app)
      .put("/schedule/7")
      .send(makeUpdateBody({ expectedUpdatedAt: stale.toISOString() }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "stale_write",
      current: { updatedAt: latest.toISOString() },
    });
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/modified by someone else/);
  });

  it("returns 404 when the entry id is unknown (no row at the expected version and no row at all)", async () => {
    const expected = new Date("2026-07-01T12:00:00.000Z");

    queueDbResults(
      // 1) Conditional UPDATE scheduleTable RETURNING → empty
      [],
      // 2) buildStaleRowConflict SELECT scheduleTable → no row at all
      [],
    );

    const res = await request(app)
      .put("/schedule/999")
      .send(makeUpdateBody({ expectedUpdatedAt: expected.toISOString() }));

    expect(res.status).toBe(404);
    expect(typeof res.body.error).toBe("string");
  });
});
