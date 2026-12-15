import { test, expect, request as pwRequest, type APIRequestContext } from "@playwright/test";
import { Client as PgClient } from "pg";
import { randomBytes } from "node:crypto";

// Regression coverage for #279: customer-submitted quote drafts must not
// silently vanish when published from the Edit Quote page. The frontend's
// edit-quote.tsx detects `_customerRequest: true` on the estimate's notes
// JSON and routes the publish through POST /api/estimates/:id/publish
// (which creates a lead row) instead of the generic PUT (which does not).
//
// This spec seeds a customer-request draft directly via Postgres, opens
// /edit-quote/:id, clicks Publish, and asserts the new lead appears in
// the /estimates "New Leads" section — proving the end-to-end wiring
// stays intact even if someone refactors edit-quote's branching.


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

test.describe("customer-request draft publish (Edit Quote page)", () => {
  let pg: PgClient;
  let companyId = 0;
  let clientId = 0;
  let estimateId = 0;
  let rcc = "";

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
    // FK-safe cleanup: leads reference clients via converted_to_client_id;
    // estimates reference clients via client_id. Drop the lead the publish
    // flow inserted (matched by rcc_number), then the estimate, then the
    // client. Each delete is scoped to the test's unique RCC so parallel
    // runs don't trample one another.
    if (rcc && companyId) {
      await pg.query(`DELETE FROM leads WHERE company_id = $1 AND rcc_number = $2`, [companyId, rcc]);
      await pg.query(`DELETE FROM estimates WHERE company_id = $1 AND estimate_number = $2`, [companyId, rcc]);
    }
    if (clientId) {
      await pg.query(`DELETE FROM clients WHERE id = $1`, [clientId]);
    }
    companyId = 0;
    clientId = 0;
    estimateId = 0;
    rcc = "";
  });

  test("clicking Publish on a customer-request draft creates a lead that appears in /estimates", async ({ browser, baseURL }) => {
    const api = await pwRequest.newContext({ baseURL });
    companyId = await loginAsAdmin(api);

    const suf = uniqueSuffix();
    rcc = `RCC-CR-${suf}`;

    // Seed a client (publish endpoint reads it for fallback contact info).
    const c = await pg.query<{ id: number }>(
      `INSERT INTO clients (company_id, first_name, last_name, email, phone, address, status)
       VALUES ($1, 'Casey', $2, 'casey@example.com', '555-9999', '200 Elm St', 'active') RETURNING id`,
      [companyId, `CustReq-${suf}`],
    );
    clientId = c.rows[0].id;

    // Seed the customer-request draft. The `_customerRequest: true` marker
    // on the notes blob is what edit-quote.tsx keys off to send the
    // dedicated POST /publish (which creates the lead).
    const notes = JSON.stringify({
      _customerRequest: true,
      _quoteData: true,
      projectType: "Patio",
      description: "Replace cracked back patio",
      submittedFirstName: "Casey",
      submittedLastName: `CustReq-${suf}`,
      submittedEmail: "casey@example.com",
      submittedPhone: "555-9999",
      submittedAddress: "200 Elm St",
    });
    const e = await pg.query<{ id: number }>(
      `INSERT INTO estimates (company_id, estimate_number, client_id, title, status, total, notes)
       VALUES ($1, $2, $3, 'Customer Request Quote', 'draft', '1500.00', $4)
       RETURNING id`,
      [companyId, rcc, clientId, notes],
    );
    estimateId = e.rows[0].id;

    const storageState = await api.storageState();
    const context = await browser.newContext({ baseURL, storageState });
    await context.addInitScript(() => {
      // @ts-expect-error mutating navigator for test isolation
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    });
    const page = await context.newPage();

    await page.goto(`/edit-quote/${estimateId}`);

    // The publish button only renders for draft estimates (see edit-quote.tsx).
    const publishBtn = page.getByTestId("button-publish-quote");
    await expect(publishBtn).toBeVisible({ timeout: 15_000 });
    await expect(publishBtn).toBeEnabled();
    await publishBtn.click();

    // Wait for the success toast — the publish path resolves only after
    // both the PUT and the POST /publish complete.
    await expect(page.getByText("Quote published").first()).toBeVisible({ timeout: 15_000 });

    // Navigate to /estimates and search by the unique RCC number; the lead
    // row created by POST /publish must show up under "New Leads".
    await page.goto("/estimates");
    const search = page.getByPlaceholder(/Search by name or RCC#/i);
    await expect(search).toBeVisible({ timeout: 15_000 });
    await search.fill(rcc);

    await expect(page.getByText(/New Lead/).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(`RCC ${rcc}`).first()).toBeVisible({ timeout: 15_000 });

    // DB confirms the publish flow actually wrote the lead row with the
    // expected contract (source/stage/rcc), not just that something
    // matching the RCC string rendered on screen.
    const lead = await pg.query<{
      source: string | null;
      stage: string | null;
      rcc_number: string | null;
      converted_to_client_id: number | null;
    }>(
      `SELECT source, stage, rcc_number, converted_to_client_id
         FROM leads WHERE company_id = $1 AND rcc_number = $2`,
      [companyId, rcc],
    );
    expect(lead.rows).toHaveLength(1);
    expect(lead.rows[0]).toMatchObject({
      source: "Customer Request",
      stage: "new",
      rcc_number: rcc,
      converted_to_client_id: clientId,
    });

    // And the estimate's status was flipped to 'pending' by the publish
    // endpoint (so the draft no longer haunts the Dashboard Drafts tab).
    const est = await pg.query<{ status: string }>(
      `SELECT status FROM estimates WHERE id = $1`,
      [estimateId],
    );
    expect(est.rows[0].status).toBe("pending");

    await context.close();
    await api.dispose();
  });
});
