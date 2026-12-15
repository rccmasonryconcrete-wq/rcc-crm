import { test, expect, request as pwRequest, type APIRequestContext } from "@playwright/test";
import { Client as PgClient } from "pg";
import { randomBytes } from "node:crypto";

// End-to-end coverage for the *draft-save* branch of the "add a second quote"
// flow (#321). This mirrors add-second-quote.spec.ts (#320, which covers the
// publish branch) but clicks "Save as Draft" instead of "Publish".
//
// The Create Quote form has two submit modes that share the same client-reuse
// logic: when navigated with a prefilled ?clientId=N (see clients.tsx
// handleOpenAddLead → /create-quote?clientId=N), create-quote.tsx's onSubmit
// treats that id as authoritative and never falls into the new-client branch.
// The only difference between the two submit buttons is the estimate status:
// "Save as Draft" posts status:"draft", "Publish" posts status:"published".
//
// This spec proves that draft-save honours the same contract:
//   * no duplicate customer row is created for an existing identity, and
//   * the freshly-created estimate links to the SAME client id AND is saved
//     with status = 'draft'.
//
// Run with:  E2E_BASE_URL=http://localhost:5173 pnpm exec playwright test
// In Replit the default baseURL falls back to https://$REPLIT_DEV_DOMAIN, so
// `pnpm --filter @workspace/masonry-crm exec playwright test` works out of box.


function uniqueSuffix(): string {
  return randomBytes(4).toString("hex");
}

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "e2e-admin@rcc.test";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? "e2e-admin-password";
// Legacy admin PIN, now the company's one-time hashed setup code. Only used
// to self-register the e2e admin account on a fresh database.
const ADMIN_SETUP_CODE = process.env.E2E_ADMIN_PIN ?? "070727";

async function loginAsAdmin(api: APIRequestContext): Promise<number> {
  // Personal email+password accounts replaced the shared admin PIN. Try a
  // normal login first; on the first-ever run against a fresh DB the account
  // may not exist yet, so fall back to one-time registration with the legacy
  // PIN (the company's setup code).
  let res = await api.post(`/api/auth/login`, {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  if (res.status() === 401) {
    const companiesRes = await api.get(`/api/auth/companies`);
    expect(companiesRes.status()).toBe(200);
    const companies = (await companiesRes.json()) as { id: number; name: string }[];
    for (const company of companies) {
      res = await api.post(`/api/auth/register-admin`, {
        data: { companyId: company.id, setupCode: ADMIN_SETUP_CODE, email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      if (res.ok()) break;
    }
  }
  expect(res.status(), `admin login failed: ${await res.text()}`).toBe(200);
  const me = await api.get(`/api/auth/user`);
  expect(me.status()).toBe(200);
  const body = (await me.json()) as { user?: { companyId?: number | null } };
  const companyId = body.user?.companyId;
  expect(companyId, "login did not stamp a companyId on the session").toBeTruthy();
  return companyId as number;
}

test.describe("add a second quote as draft (Clients → Add separate lead)", () => {
  let pg: PgClient;
  let companyId = 0;
  let clientId = 0;
  let jobId = 0;
  let existingRcc = "";
  let lastName = "";

  test.beforeAll(async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL must be set to run e2e tests");
    pg = new PgClient({ connectionString: url });
    await pg.connect();
  });

  test.afterAll(async () => {
    await pg.end();
  });

  test.afterEach(async () => {
    // FK-safe teardown scoped to the seeded client id so parallel/repeat runs
    // don't trample one another. Remove every row the seed + draft-save flow can
    // attach to this customer: the lead the from-quote step inserts (linked
    // via converted_to_client_id), all estimates (seed + the new one), jobs,
    // then the client itself.
    if (clientId && companyId) {
      await pg.query(`DELETE FROM leads WHERE company_id = $1 AND converted_to_client_id = $2`, [companyId, clientId]);
      await pg.query(`DELETE FROM jobs WHERE client_id = $1`, [clientId]);
      await pg.query(`DELETE FROM estimates WHERE client_id = $1`, [clientId]);
      await pg.query(`DELETE FROM clients WHERE id = $1`, [clientId]);
    }
    companyId = 0;
    clientId = 0;
    jobId = 0;
    existingRcc = "";
    lastName = "";
  });

  test("saving a second quote as draft reuses the customer and links a draft estimate to its id", async ({ browser, baseURL }) => {
    const api = await pwRequest.newContext({ baseURL });
    companyId = await loginAsAdmin(api);

    const suf = uniqueSuffix();
    lastName = `DraftQuote-${suf}`;
    existingRcc = `RCC-DQ-${suf}`;
    const email = `repeat-draft-${suf}@example.com`;
    const phone = "555-700-5678";

    // Seed an existing customer with a prior engagement: a client row, an
    // estimate (their first quote), and a job (work already on the books).
    const c = await pg.query<{ id: number }>(
      `INSERT INTO clients (company_id, first_name, last_name, email, phone, address, status)
       VALUES ($1, 'Riley', $2, $3, $4, '300 Brick Ln', 'active') RETURNING id`,
      [companyId, lastName, email, phone],
    );
    clientId = c.rows[0].id;

    await pg.query(
      `INSERT INTO estimates (company_id, estimate_number, client_id, title, status, total)
       VALUES ($1, $2, $3, 'First quote', 'published', '2500.00')`,
      [companyId, existingRcc, clientId],
    );

    const j = await pg.query<{ id: number }>(
      `INSERT INTO jobs (company_id, client_id, title, status, start_date)
       VALUES ($1, $2, $3, 'pending', '2030-02-01') RETURNING id`,
      [companyId, clientId, `Existing Job ${suf}`],
    );
    jobId = j.rows[0].id;

    // Snapshot the customer count for this identity before the flow runs.
    // The whole point of the test is that this number does NOT grow.
    const before = await pg.query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM clients WHERE company_id = $1 AND email = $2`,
      [companyId, email],
    );
    expect(Number(before.rows[0].n)).toBe(1);

    // Reuse the API context's auth cookie so the SPA hydrates logged-in.
    const storageState = await api.storageState();
    const context = await browser.newContext({ baseURL, storageState });
    await context.addInitScript(() => {
      // @ts-expect-error mutating navigator for test isolation
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    });
    const page = await context.newPage();

    // Open the Clients page and narrow to our seeded customer via search.
    await page.goto("/clients");
    const search = page.getByPlaceholder(/Search by name or RCC#/i);
    await expect(search).toBeVisible({ timeout: 15_000 });
    await search.fill(lastName);

    // The customer's row must render. The actions menu trigger lives in the
    // last cell of that row; open it, then click "Add separate lead".
    const row = page.getByRole("row").filter({ hasText: lastName });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.getByRole("button").last().click();

    const addLead = page.getByTestId(`add-lead-${clientId}`);
    await expect(addLead).toBeVisible({ timeout: 10_000 });
    await addLead.click();

    // We should land on the Create Quote form with ?clientId=N.
    await expect(page).toHaveURL(/\/create-quote\?clientId=/, { timeout: 15_000 });

    // Fill the three required fields. clientName is prefilled from the
    // existing customer, but we set it explicitly (same name) so the test is
    // deterministic regardless of prefill timing; projectManagerName and
    // scopeOfWork are not prefilled.
    await page.locator('input[name="clientName"]').fill(`Riley ${lastName}`);
    await page.locator('input[name="projectManagerName"]').fill("Sam PM");
    await page.locator('textarea[name="scopeOfWork"]').fill("Pour a second slab out back");

    // Click "Save as Draft" instead of "Publish" — this is the branch under test.
    await page.getByTestId("button-save-as-draft").click();

    // Success toast confirms the full create chain (estimate → lead) resolved.
    await expect(page.getByText("Quote created").first()).toBeVisible({ timeout: 20_000 });
    // And the page redirects to the new quote's view.
    await expect(page).toHaveURL(/\/view-quote\/\d+/, { timeout: 15_000 });

    // DB assertion #1: no duplicate customer was created for this identity.
    const after = await pg.query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM clients WHERE company_id = $1 AND email = $2`,
      [companyId, email],
    );
    expect(Number(after.rows[0].n)).toBe(1);

    // DB assertion #2: a brand-new estimate exists (separate from the seeded
    // "First quote"), it links to the SAME client id, and it was saved as a
    // draft.
    const estimates = await pg.query<{ id: number; client_id: number; estimate_number: string; status: string }>(
      `SELECT id, client_id, estimate_number, status FROM estimates
        WHERE company_id = $1 AND client_id = $2
        ORDER BY id DESC`,
      [companyId, clientId],
    );
    expect(estimates.rows.length).toBeGreaterThanOrEqual(2);
    expect(estimates.rows.every((r) => r.client_id === clientId)).toBe(true);

    const newEstimate = estimates.rows.find((r) => r.estimate_number !== existingRcc);
    expect(newEstimate, "expected a newly-created estimate distinct from the seed").toBeTruthy();
    expect(newEstimate!.client_id).toBe(clientId);
    expect(newEstimate!.status, "second quote should be saved as a draft").toBe("draft");

    await context.close();
    await api.dispose();
  });
});
