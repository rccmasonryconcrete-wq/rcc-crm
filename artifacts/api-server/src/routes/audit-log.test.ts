import { describe, it, expect, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async () => {
  const actual = await vi.importActual<typeof import("@workspace/db")>("@workspace/db");
  const { mockDb } = await import("../test/dbMock");
  return { ...actual, db: mockDb };
});

// audit-log.ts imports maybeSendReviewRequestEmail from ./invoices, which
// would otherwise reach the real Resend client on an undo-to-paid.
vi.mock("../lib/googleReviewEmail", () => ({
  GOOGLE_REVIEW_LINK: "https://g.page/r/CcayVgk_T3OKEBM/review",
  sendGoogleReviewEmail: vi.fn(async () => true),
}));

import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import auditLogRouter from "./audit-log";
import { queueDbResults, resetDbQueue, dbOperations, mockDb } from "../test/dbMock";
import { invoicesTable } from "@workspace/db";
import { sendGoogleReviewEmail } from "../lib/googleReviewEmail";

const sendReviewMock = vi.mocked(sendGoogleReviewEmail);

const pgDialect = new PgDialect();

// Renders the captured `where(...)` argument from a select op into a
// concrete SQL string + bound parameters so tests can assert the route
// translated query-string filters into the expected Drizzle conditions.
function renderWhere(opIndex = 0): { sql: string; params: unknown[] } {
  const op = dbOperations.filter((o) => o.method === "select")[opIndex];
  const where = op?.whereArgs?.[0];
  if (!(where instanceof SQL)) {
    throw new Error(`No SQL where() captured for select op #${opIndex}`);
  }
  const q = pgDialect.sqlToQuery(where);
  return { sql: q.sql, params: q.params as unknown[] };
}

type FakeUser = { id: string; companyId: number | null };

function buildApp(user: FakeUser | null = { id: "admin:1", companyId: 42 }): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (user) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (req as any).user = user;
    }
    next();
  });
  app.use(auditLogRouter);
  return app;
}

function row(overrides: Partial<{
  id: number;
  actorType: string;
  actorId: string | null;
  actorLabel: string | null;
  actorRole: string | null;
  method: string;
  path: string;
  entity: string | null;
  entityId: string | null;
  summary: string;
  statusCode: number;
  ipAddress: string | null;
  userAgent: string | null;
  changes: unknown;
  createdAt: Date;
}> = {}) {
  return {
    id: 1,
    actorType: "admin",
    actorId: "admin:1",
    actorLabel: "Alice",
    actorRole: "admin",
    method: "POST",
    path: "/api/leads",
    entity: "leads",
    entityId: "5",
    summary: "Created lead 5",
    statusCode: 201,
    ipAddress: "127.0.0.1",
    userAgent: null,
    changes: null,
    createdAt: new Date("2026-05-10T12:00:00.000Z"),
    ...overrides,
  };
}

describe("GET /audit-log.csv", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("rejects non-admin (worker) callers with 403", async () => {
    const res = await request(buildApp({ id: "worker:7", companyId: 42 }))
      .get("/audit-log.csv");
    expect(res.status).toBe(403);
  });

  it("returns 401 when there is no company context", async () => {
    const res = await request(buildApp({ id: "admin:1", companyId: null }))
      .get("/audit-log.csv");
    expect(res.status).toBe(401);
  });

  it("streams a CSV with header + rows and proper attachment headers", async () => {
    queueDbResults([
      row({ id: 2, summary: "Updated lead 5", method: "PATCH" }),
      row({ id: 1 }),
    ]);
    // The route loops until it gets a short batch; queue a final empty
    // page so the cursor loop terminates after one full+short cycle.
    queueDbResults([]);

    const res = await request(buildApp()).get("/audit-log.csv");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/csv/);
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="audit-log-/);

    // Strip BOM, split on CRLF, drop trailing empty.
    const lines = res.text.replace(/^\uFEFF/, "").split("\r\n").filter(Boolean);
    expect(lines[0]).toBe(
      ['"When"','"Who"','"Role"','"Action"','"Method"','"Target"','"Path"','"Status"','"IP"','"Summary"'].join(","),
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('"Updated lead 5"');
    expect(lines[1]).toContain('"Update"');
    expect(lines[1]).toContain('"PATCH"');
    expect(lines[2]).toContain('"Created lead 5"');
    expect(lines[2]).toContain('"leads#5"');
  });

  it("escapes embedded quotes, commas, and newlines safely", async () => {
    queueDbResults([
      row({ summary: 'has "quotes", comma, and\nnewline', actorLabel: "Bo, Inc." }),
    ]);

    const res = await request(buildApp()).get("/audit-log.csv");

    expect(res.status).toBe(200);
    // Embedded quote doubled, the cell wrapped in quotes; commas and
    // newlines preserved inside the quoted cell.
    expect(res.text).toContain('"has ""quotes"", comma, and\nnewline"');
    expect(res.text).toContain('"Bo, Inc."');
  });

  it("neutralizes CSV formula injection in user-controlled fields", async () => {
    queueDbResults([
      row({ summary: "=SUM(A1:A9)", actorLabel: "+CMD", path: "-1+2", ipAddress: "@evil" }),
    ]);

    const res = await request(buildApp()).get("/audit-log.csv");

    expect(res.status).toBe(200);
    // Each formula-leading cell prefixed with a single quote so Excel
    // renders it as literal text rather than evaluating it.
    expect(res.text).toContain(`"'=SUM(A1:A9)"`);
    expect(res.text).toContain(`"'+CMD"`);
    expect(res.text).toContain(`"'-1+2"`);
    expect(res.text).toContain(`"'@evil"`);
  });

  it("translates date-range, actor, entity, action, and search filters into the SQL where clause", async () => {
    queueDbResults([]);

    const res = await request(buildApp())
      .get("/audit-log.csv")
      .query({
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        actorId: "admin:7",
        entity: "leads,jobs",
        action: "update",
        q: "needle",
      });

    expect(res.status).toBe(200);
    const { sql, params } = renderWhere(0);

    // companyId always scopes the query.
    expect(params).toContain(42);
    // Date range bounds present (Date objects compared by ISO string).
    const isoParams = params.map((p) => (p instanceof Date ? p.toISOString() : p));
    expect(isoParams).toContain("2026-01-01T00:00:00.000Z");
    expect(isoParams).toContain("2026-02-01T00:00:00.000Z");
    // Actor filter forwarded.
    expect(params).toContain("admin:7");
    // Entity multi-select expanded into an IN list.
    expect(params).toContain("leads");
    expect(params).toContain("jobs");
    expect(sql).toMatch(/in \(/i);
    // `action=update` maps to PUT/PATCH HTTP methods.
    expect(params).toContain("PUT");
    expect(params).toContain("PATCH");
    // Free-text search becomes an ILIKE %needle% across summary/actor/path.
    expect(params).toContain("%needle%");
    expect(sql).toMatch(/ilike/i);
  });

  it("ignores unknown action values and omits the method filter", async () => {
    queueDbResults([]);

    const res = await request(buildApp())
      .get("/audit-log.csv")
      .query({ action: "explode" });

    expect(res.status).toBe(200);
    const { params } = renderWhere(0);
    expect(params).not.toContain("PUT");
    expect(params).not.toContain("POST");
    expect(params).not.toContain("DELETE");
  });

  it("paginates through multiple batches until the rows are exhausted", async () => {
    // First page: a full BATCH (500) of rows. Second page: a couple
    // more. Third page: empty -> loop terminates.
    const page1 = Array.from({ length: 500 }, (_v, i) => row({ id: 1000 - i, summary: `r${1000 - i}` }));
    const page2 = [row({ id: 499, summary: "r499" }), row({ id: 498, summary: "r498" })];
    queueDbResults(page1, page2);

    const res = await request(buildApp()).get("/audit-log.csv");

    expect(res.status).toBe(200);
    const dataLines = res.text.replace(/^\uFEFF/, "").split("\r\n").filter(Boolean).slice(1);
    expect(dataLines).toHaveLength(502);
    // First and last rows from across pages are present.
    expect(dataLines[0]).toContain('"r1000"');
    expect(dataLines[dataLines.length - 1]).toContain('"r498"');
  });
});

describe("GET /audit-log.pdf", () => {
  beforeEach(() => {
    resetDbQueue();
  });

  it("rejects non-admin (worker) callers with 403", async () => {
    const res = await request(buildApp({ id: "worker:7", companyId: 42 }))
      .get("/audit-log.pdf");
    expect(res.status).toBe(403);
  });

  it("returns 401 when there is no company context", async () => {
    const res = await request(buildApp({ id: "admin:1", companyId: null }))
      .get("/audit-log.pdf");
    expect(res.status).toBe(401);
  });

  it("renders a PDF with proper attachment headers", async () => {
    queueDbResults([
      row({ id: 2, summary: "Updated lead 5", method: "PATCH" }),
      row({ id: 1 }),
    ]);
    queueDbResults([]);

    const res = await request(buildApp())
      .get("/audit-log.pdf")
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/pdf/);
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="audit-log-/);
    const body = res.body as Buffer;
    expect(body.length).toBeGreaterThan(100);
    // PDFs always start with the magic bytes "%PDF-".
    expect(body.subarray(0, 5).toString("utf8")).toBe("%PDF-");
  });

  it("returns 413 when the filtered result set exceeds the row cap", async () => {
    // Queue enough full batches (500 each) of rows to push past the
    // 3000-row cap. We need 7 full batches to confirm overflow on the
    // 7th — feed the cursor loop pages of 500 rows.
    for (let i = 0; i < 7; i++) {
      const page = Array.from({ length: 500 }, (_v, k) => row({ id: 10_000 - i * 500 - k }));
      queueDbResults(page);
    }
    const res = await request(buildApp()).get("/audit-log.pdf");
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/Too many rows/i);
  });
});

// Undoing an invoice update can flip the row back to "paid" — that path
// must run the same one-time Google-review hook as the regular paid
// transitions, exactly once, and only when the stamp is still clear.
describe("POST /audit-log/:id/undo — invoices review-email hook", () => {
  beforeEach(() => {
    resetDbQueue();
    sendReviewMock.mockClear();
    sendReviewMock.mockResolvedValue(true);
    // Open the boot-race gate: the review_email_sent_at backfill migration
    // is recorded. (invoices.ts caches this positively per module registry.)
    vi.spyOn(mockDb, "execute").mockResolvedValue({ rowCount: 1, rows: [{ "?column?": 1 }] } as never);
  });

  function restoredInvoiceRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 9,
      companyId: 42,
      clientId: 5,
      jobId: 7,
      status: "paid",
      reviewEmailSentAt: null,
      contractorPaidOut: false,
      createdAt: new Date("2026-07-01T00:00:00Z"),
      updatedAt: new Date("2026-07-01T00:00:00Z"),
      ...overrides,
    };
  }

  function undoAuditRow(before: Record<string, unknown>) {
    return row({
      id: 31,
      method: "PUT",
      path: "/api/invoices/9",
      entity: "invoices",
      entityId: "9",
      summary: "Updated invoice 9",
      changes: { before },
    });
  }

  it("undo restoring 'paid' triggers the review email exactly once and stamps the claim", async () => {
    queueDbResults(
      // 1) SELECT audit row
      [undoAuditRow({ status: "paid", amountPaid: "100", balance: "0" })],
      // 2) undoUpdate: UPDATE invoices ... RETURNING → restored paid row
      [restoredInvoiceRow()],
      // 3) maybeSend: client lookup
      [{ email: "ana@example.com", firstName: "Ana" }],
      // 4) maybeSend: company lookup (per-company review link)
      [{ name: "RCC Masonry", googleReviewLink: "https://g.page/r/test/review" }],
      // 5) maybeSend: claim UPDATE (stamp) succeeded
      [{ id: 9 }],
      // 6) maybeSend: getCompanyIdentity (branding phone for the email footer)
      [{ name: "RCC Masonry", phone: "(555) 111-2222" }],
      // 7) audit-log INSERT recording the undo
      [],
    );

    const res = await request(buildApp()).post("/audit-log/31/undo").send({});

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true });
    expect(sendReviewMock).toHaveBeenCalledTimes(1);
    expect(sendReviewMock).toHaveBeenCalledWith({
      to: "ana@example.com",
      firstName: "Ana",
      companyName: "RCC Masonry",
      reviewLink: "https://g.page/r/test/review",
      companyPhone: "(555) 111-2222",
    });

    // Exactly one claim write beyond the restore itself, stamping a Date.
    const invoiceUpdates = dbOperations.filter(
      (op) => op.method === "update" && op.table === invoicesTable,
    );
    expect(invoiceUpdates).toHaveLength(2);
    const claim = invoiceUpdates[1]?.setArgs?.[0] as { reviewEmailSentAt?: unknown };
    expect(claim.reviewEmailSentAt).toBeInstanceOf(Date);
  });

  it("undo does NOT re-send when the restored invoice was already stamped", async () => {
    queueDbResults(
      [undoAuditRow({ status: "paid" })],
      [restoredInvoiceRow({ reviewEmailSentAt: new Date("2026-07-02T00:00:00Z") })],
      [], // audit-log INSERT
    );

    const res = await request(buildApp()).post("/audit-log/31/undo").send({});

    expect(res.status).toBe(200);
    expect(sendReviewMock).not.toHaveBeenCalled();
  });
});
