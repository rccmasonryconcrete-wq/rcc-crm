import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import {
  db,
  pool,
  companiesTable,
  clientsTable,
  leadsTable,
  invoicesTable,
} from "@workspace/db";
import { sql, eq, inArray } from "drizzle-orm";
import { isInvoiceNumberConflict } from "./invoiceNumber";

// We swap the mocked `nextInvoiceNumber` between tests so most tests run
// against the real allocator while the "constraint surfaces 409" test can
// force the route to allocate a number that's already in use without
// having to defeat the GREATEST() recovery path of the real allocator.
let nextInvoiceNumberOverride: ((companyId: number, executor?: unknown) => Promise<string>) | null = null;

vi.mock("./invoiceNumber", async () => {
  const actual = await vi.importActual<typeof import("./invoiceNumber")>("./invoiceNumber");
  return {
    ...actual,
    nextInvoiceNumber: async (companyId: number, executor?: unknown) => {
      if (nextInvoiceNumberOverride) return nextInvoiceNumberOverride(companyId, executor);
      return actual.nextInvoiceNumber(companyId, executor as Parameters<typeof actual.nextInvoiceNumber>[1]);
    },
  };
});

// Re-import after vi.mock so we get the wrapped version. Routes also pick
// up the wrapped version because they import from the same module path.
const { nextInvoiceNumber } = await import("./invoiceNumber");
const invoicesRouter = (await import("../routes/invoices")).default;
const leadsRouter = (await import("../routes/leads")).default;

// Track every company we create so afterAll() can scrub their data without
// touching anything that already lived in the dev DB.
const createdCompanyIds: number[] = [];

async function ensureSchema(): Promise<void> {
  // The test DB doesn't run the prod migration runner, so create the
  // counter table + unique constraint that the race fix depends on.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS invoice_counters (
      company_id integer PRIMARY KEY REFERENCES companies(id),
      val integer NOT NULL,
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.table_constraints
        WHERE constraint_name = 'invoices_company_invoice_number_unique'
      ) THEN
        ALTER TABLE invoices
          ADD CONSTRAINT invoices_company_invoice_number_unique
          UNIQUE (company_id, invoice_number);
      END IF;
    END $$
  `);
  // The drizzle schema declares `last_reminder_sent_at` on leads but the
  // dev DB's prod-migration runner doesn't necessarily add it (there is a
  // separate startup-migration task tracking that). Ensure it exists so
  // INSERTs from the lead-convert flow don't fail with 42703 in the test
  // DB.
  await db.execute(sql`
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_reminder_sent_at timestamp
  `);
}

// admin_pin has a unique constraint in the dev DB, so each test company
// needs its own pin. We use a high-entropy random suffix scoped into
// 6-digit pins to keep the chance of collision with dev-DB rows or other
// concurrent test runs negligible.
function uniquePin(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function createTestCompany(label: string): Promise<number> {
  const [c] = await db
    .insert(companiesTable)
    .values({
      name: `invoiceNumber.race.test ${label} ${Date.now()}-${Math.random().toString(36).slice(2)}`,
      adminSetupCodeHash: `test-${uniquePin()}`,
    })
    .returning();
  createdCompanyIds.push(c.id);
  return c.id;
}

async function createTestClient(companyId: number): Promise<number> {
  const [client] = await db
    .insert(clientsTable)
    .values({
      firstName: "Race",
      lastName: "Tester",
      email: `race-${companyId}-${Date.now()}@example.test`,
      companyId,
    })
    .returning();
  return client.id;
}

function buildApp(companyId: number): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (req as any).user = { companyId };
    next();
  });
  app.use(invoicesRouter);
  app.use(leadsRouter);
  return app;
}

function parseInvoiceNumeric(s: string): number {
  const digits = s.replace(/[^0-9]/g, "");
  return digits.length > 0 ? Number(digits) : NaN;
}

beforeAll(async () => {
  await ensureSchema();
});

afterAll(async () => {
  if (createdCompanyIds.length > 0) {
    // Order matters: invoices/leads/clients reference companies (and
    // each other) — clean leaf rows before parent rows.
    await db.delete(invoicesTable).where(inArray(invoicesTable.companyId, createdCompanyIds));
    await db.execute(
      sql`DELETE FROM invoice_counters WHERE company_id IN ${sql.raw(`(${createdCompanyIds.join(",")})`)}`,
    );
    await db.delete(leadsTable).where(inArray(leadsTable.companyId, createdCompanyIds));
    await db.delete(clientsTable).where(inArray(clientsTable.companyId, createdCompanyIds));
    await db.delete(companiesTable).where(inArray(companiesTable.id, createdCompanyIds));
  }
  await pool.end();
});

beforeEach(() => {
  nextInvoiceNumberOverride = null;
});

describe("nextInvoiceNumber (real DB) under concurrency", () => {
  it("issues N unique sequential numbers when called concurrently for one company", { timeout: 30_000 }, async () => {
    const companyId = await createTestCompany("lib-concurrent");
    const N = 25;

    const results = await Promise.all(
      Array.from({ length: N }, () => nextInvoiceNumber(companyId)),
    );

    // No duplicates.
    expect(new Set(results).size).toBe(N);

    // Numeric values are exactly 1..N (sorted) — i.e. a contiguous, gap-free
    // sequence. This is the property the race condition used to violate.
    const numbers = results.map(parseInvoiceNumeric);
    expect(numbers.every(Number.isInteger)).toBe(true);
    const sorted = [...numbers].sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: N }, (_, i) => i + 1));

    // All formatted as INV-#### with at least 4 digits.
    for (const r of results) {
      expect(r).toMatch(/^INV-\d{4,}$/);
    }
  });

  it("isolates per-company counters: parallel allocations across two companies do not collide", { timeout: 30_000 }, async () => {
    const companyA = await createTestCompany("two-tenant-A");
    const companyB = await createTestCompany("two-tenant-B");
    const N = 10;

    const calls: Array<Promise<{ companyId: number; num: string }>> = [];
    for (let i = 0; i < N; i++) {
      calls.push(nextInvoiceNumber(companyA).then((num) => ({ companyId: companyA, num })));
      calls.push(nextInvoiceNumber(companyB).then((num) => ({ companyId: companyB, num })));
    }
    const results = await Promise.all(calls);

    const aNums = results.filter((r) => r.companyId === companyA).map((r) => parseInvoiceNumeric(r.num)).sort((x, y) => x - y);
    const bNums = results.filter((r) => r.companyId === companyB).map((r) => parseInvoiceNumeric(r.num)).sort((x, y) => x - y);
    const expected = Array.from({ length: N }, (_, i) => i + 1);
    expect(aNums).toEqual(expected);
    expect(bNums).toEqual(expected);
  });

  it("seeds the counter from MAX(invoices.invoice_number) when historical rows already exist (GREATEST recovery)", async () => {
    const companyId = await createTestCompany("seed-recovery");
    const clientId = await createTestClient(companyId);

    // Pre-insert an invoice with a high number, bypassing the counter
    // entirely (the way a backfill / manual data fix might).
    await db.insert(invoicesTable).values({
      companyId,
      clientId,
      invoiceNumber: "INV-0042",
      title: "preexisting",
    });

    const next = await nextInvoiceNumber(companyId);
    expect(parseInvoiceNumeric(next)).toBe(43);
  });
});

describe("POST /invoices under concurrency", () => {
  it("assigns N unique sequential invoice numbers to N concurrent POST /invoices requests", { timeout: 30_000 }, async () => {
    const companyId = await createTestCompany("route-invoices");
    const clientId = await createTestClient(companyId);
    const app = buildApp(companyId);

    const N = 20;
    const responses = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        request(app)
          .post("/invoices")
          .send({
            clientId,
            title: `Concurrent invoice #${i}`,
            lineItems: [{ description: "Work", quantity: 1, unitPrice: 100, total: 100 }],
            taxRate: 0,
            amountPaid: 0,
          }),
      ),
    );

    // Every request should have succeeded with 201 and a fresh invoice.
    for (const res of responses) {
      expect(res.status).toBe(201);
      expect(typeof res.body.invoiceNumber).toBe("string");
      expect(res.body.invoiceNumber).toMatch(/^INV-\d{4,}$/);
    }

    const numbers = responses.map((r) => parseInvoiceNumeric(r.body.invoiceNumber));
    expect(new Set(numbers).size).toBe(N);
    const sorted = [...numbers].sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: N }, (_, i) => i + 1));

    // The persisted rows match what the API returned — no duplicates were
    // inserted under the unique constraint, no rows were silently dropped.
    const persisted = await db
      .select({ invoiceNumber: invoicesTable.invoiceNumber })
      .from(invoicesTable)
      .where(eq(invoicesTable.companyId, companyId));
    expect(persisted.length).toBe(N);
    const persistedSet = new Set(persisted.map((p) => p.invoiceNumber));
    expect(persistedSet.size).toBe(N);
  });
});

describe("POST /leads/:id/convert under concurrency", () => {
  it("assigns N unique sequential invoice numbers to N concurrent lead conversions for the same company", { timeout: 30_000 }, async () => {
    const companyId = await createTestCompany("route-lead-convert");
    const app = buildApp(companyId);

    const N = 10;
    // Each conversion needs a distinct lead (they get deleted on convert).
    const autoRemoveAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const leads = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        db
          .insert(leadsTable)
          .values({
            firstName: `Lead${i}`,
            lastName: "Convert",
            email: `lead${i}-${companyId}@example.test`,
            phone: `555-000-${String(i).padStart(4, "0")}`,
            stage: "scheduled",
            projectType: "Concrete",
            estimatedValue: "1000",
            autoRemoveAt,
            companyId,
          })
          .returning(),
      ),
    );

    const responses = await Promise.all(
      leads.map(([lead]) =>
        request(app)
          .post(`/leads/${lead.id}/convert`)
          .send({ createEstimate: false, createInvoice: true }),
      ),
    );

    for (const res of responses) {
      // Either 200 or 201 depending on whether convert returns the
      // generic JSON envelope (it uses res.json which defaults to 200).
      expect([200, 201]).toContain(res.status);
      expect(res.body.invoiceId).toBeTypeOf("number");
    }

    // Pull every invoice the conversions inserted and verify uniqueness.
    const persisted = await db
      .select({ invoiceNumber: invoicesTable.invoiceNumber })
      .from(invoicesTable)
      .where(eq(invoicesTable.companyId, companyId));
    expect(persisted.length).toBe(N);
    const numbers = persisted.map((p) => parseInvoiceNumeric(p.invoiceNumber));
    expect(new Set(numbers).size).toBe(N);
    const sorted = [...numbers].sort((a, b) => a - b);
    expect(sorted).toEqual(Array.from({ length: N }, (_, i) => i + 1));
  });
});

describe("invoices.company_invoice_number unique constraint", () => {
  it("rejects a direct duplicate INSERT with Postgres SQLSTATE 23505 that isInvoiceNumberConflict recognises", async () => {
    const companyId = await createTestCompany("constraint-direct");
    const clientId = await createTestClient(companyId);

    await db.insert(invoicesTable).values({
      companyId,
      clientId,
      invoiceNumber: "INV-0777",
      title: "first",
    });

    let caught: unknown = null;
    try {
      await db.insert(invoicesTable).values({
        companyId,
        clientId,
        invoiceNumber: "INV-0777",
        title: "second (duplicate)",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).not.toBeNull();
    // Drizzle wraps the pg error; isInvoiceNumberConflict unwraps `cause`.
    expect(isInvoiceNumberConflict(caught)).toBe(true);
  });

  it("POST /invoices surfaces the unique violation as a 409 (not a 500) when an allocation collides with an existing invoice number", async () => {
    const companyId = await createTestCompany("constraint-route");
    const clientId = await createTestClient(companyId);
    const app = buildApp(companyId);

    // Pre-insert an invoice that occupies INV-0500.
    await db.insert(invoicesTable).values({
      companyId,
      clientId,
      invoiceNumber: "INV-0500",
      title: "preexisting",
    });

    // Force the route's allocator to return the exact number we just used.
    // The real allocator's GREATEST() path would normally jump past it; we
    // override here to simulate the failure mode the unique constraint
    // exists to defend against (e.g. someone "simplifies" the upsert back
    // to SELECT-then-INSERT and the race resurfaces).
    nextInvoiceNumberOverride = async () => "INV-0500";

    const res = await request(app)
      .post("/invoices")
      .send({
        clientId,
        title: "should collide",
        lineItems: [{ description: "Work", quantity: 1, unitPrice: 100, total: 100 }],
        taxRate: 0,
        amountPaid: 0,
      });

    expect(res.status).toBe(409);
    expect(typeof res.body.error).toBe("string");
    expect(res.body.error).toMatch(/invoice number/i);

    // The duplicate row was rejected — only the original INV-0500 remains.
    const rows = await db
      .select({ invoiceNumber: invoicesTable.invoiceNumber })
      .from(invoicesTable)
      .where(eq(invoicesTable.companyId, companyId));
    expect(rows.length).toBe(1);
    expect(rows[0].invoiceNumber).toBe("INV-0500");
  });
});
