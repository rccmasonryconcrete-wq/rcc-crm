import { test, expect, request as pwRequest, type APIRequestContext, type Page } from "@playwright/test";
import { Client as PgClient } from "pg";
import { randomBytes } from "node:crypto";

// End-to-end coverage for the dashboard Permits card flow:
//   * a scheduled lead with `permitNeeded` should appear as a permit row
//   * the row's "Mark complete" button is disabled until a permit doc is uploaded
//   * uploading a permit doc flips the row to "Permit attached" and enables completion
//   * clicking "Mark permit complete" removes the row and stamps `permit_completed_at`
//
// Fixtures are inserted directly via the dev Postgres so the test is self-contained
// and doesn't depend on any pre-existing scheduled lead. A unique suffix per run
// keeps parallel/repeat invocations isolated, and an `afterEach` block tears the
// fixture rows down (FK-safe order) regardless of test outcome.
//
// Run with:  E2E_BASE_URL=http://localhost:5173 pnpm exec playwright test
// In Replit the default baseURL falls back to https://$REPLIT_DEV_DOMAIN, so
// `pnpm --filter @workspace/masonry-crm exec playwright test` works out of the box.


function uniqueSuffix(): string {
  return randomBytes(4).toString("hex");
}

async function resetFixture(
  pg: PgClient,
  companyId: number,
  jobId: number,
  clientId: number,
  rcc: string,
) {
  await pg.query(`DELETE FROM job_documents WHERE job_id = $1`, [jobId]);
  await pg.query(`DELETE FROM jobs WHERE id = $1`, [jobId]);
  await pg.query(
    `DELETE FROM estimates WHERE company_id = $1 AND estimate_number = $2`,
    [companyId, rcc],
  );
  await pg.query(
    `DELETE FROM leads WHERE company_id = $1 AND rcc_number = $2`,
    [companyId, rcc],
  );
  await pg.query(`DELETE FROM clients WHERE id = $1`, [clientId]);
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

test.describe("dashboard Permits card", () => {
  let pg: PgClient;
  let companyId = 0;
  let jobId = 0;
  let clientId = 0;
  let rcc = "";
  let suf = "";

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
    if (jobId && clientId && rcc && companyId) {
      await resetFixture(pg, companyId, jobId, clientId, rcc);
    }
    companyId = 0;
    jobId = 0;
    clientId = 0;
    rcc = "";
  });

  test("admin can upload a permit document and mark the permit complete", async ({ browser, baseURL }) => {
    const api = await pwRequest.newContext({ baseURL });
    companyId = await loginAsAdmin(api);

    suf = uniqueSuffix();
    rcc = `RCC-PT-${suf}`;
    const ins = await pg.query<{ id: number }>(
      `INSERT INTO clients (company_id, first_name, last_name, status)
       VALUES ($1, 'Permit', $2, 'active') RETURNING id`,
      [companyId, `Test-${suf}`],
    );
    clientId = ins.rows[0].id;

    await pg.query(
      `INSERT INTO leads (company_id, first_name, last_name, rcc_number, stage, converted_to_client_id)
       VALUES ($1, 'Permit', $2, $3, 'scheduled', $4)`,
      [companyId, `Test-${suf}`, rcc, clientId],
    );

    await pg.query(
      `INSERT INTO estimates (company_id, estimate_number, client_id, title, notes)
       VALUES ($1, $2, $3, 'Permit test quote', '{"permitNeeded":true}')`,
      [companyId, rcc, clientId],
    );

    const j = await pg.query<{ id: number }>(
      `INSERT INTO jobs (company_id, client_id, title, status, start_date)
       VALUES ($1, $2, $3, 'pending', '2030-01-01') RETURNING id`,
      [companyId, clientId, `Permit Test Job ${suf}`],
    );
    jobId = j.rows[0].id;

    // Reuse the API context's cookies for the browser so the SPA hydrates
    // already-authenticated. Avoids racing the PIN screen render and keeps
    // the test focused on the Permits flow.
    const storageState = await api.storageState();
    const context = await browser.newContext({ baseURL, storageState });
    const page: Page = await context.newPage();

    // Block service-worker registration so Vite's PWA plugin doesn't shim
    // /sw.js requests during the test (those return 404 in dev builds and
    // cause noisy console errors that can confuse waitForLoadState).
    await context.addInitScript(() => {
      // @ts-expect-error mutating navigator for test isolation
      delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    });

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Permits" })).toBeVisible({ timeout: 15_000 });

    // Initially: row appears, "No permit yet" badge, complete button disabled.
    const row = page.getByTestId(`permit-row-${jobId}`);
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expect(row.getByText("No permit yet")).toBeVisible();
    const completeBtn = row.getByRole("button", { name: "Mark permit complete" });
    await expect(completeBtn).toBeDisabled();

    // The complete endpoint must refuse 400 before any permit doc exists —
    // mirrors the route guard tested at the API layer.
    const earlyComplete = await api.post(`/api/jobs/${jobId}/permit/complete`);
    expect(earlyComplete.status()).toBe(400);
    expect(await earlyComplete.json()).toMatchObject({
      error: expect.stringMatching(/permit document/i),
    });

    // Upload: the Upload button triggers a hidden <input type="file">. We
    // intercept the chooser via Playwright's fileChooser API and submit a
    // tiny fake PDF — Drive upload is mocked at the integration boundary
    // in dev (or returns a stub driveFileId), so the route still inserts
    // the job_documents row with category='permit'.
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      row.getByRole("button", { name: "Upload permit document" }).click(),
    ]);
    await chooser.setFiles({
      name: `permit-${suf}.pdf`,
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n%fake\n", "utf8"),
    });

    // Wait for the optimistic refetch — badge should flip to "Permit attached".
    await expect(row.getByText("Permit attached")).toBeVisible({ timeout: 15_000 });
    await expect(completeBtn).toBeEnabled();

    // DB confirms the permit document landed.
    const docCount = await pg.query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM job_documents WHERE job_id = $1 AND category = 'permit'`,
      [jobId],
    );
    expect(Number(docCount.rows[0].n)).toBeGreaterThanOrEqual(1);

    // Mark complete: row disappears, permit_completed_at is set.
    await completeBtn.click();
    await expect(page.getByTestId(`permit-row-${jobId}`)).toHaveCount(0, { timeout: 15_000 });

    const completed = await pg.query<{ permit_completed_at: Date | null }>(
      `SELECT permit_completed_at FROM jobs WHERE id = $1`,
      [jobId],
    );
    expect(completed.rows[0].permit_completed_at).not.toBeNull();

    await context.close();
    await api.dispose();
  });

  test("two admins racing to complete a permit: loser sees the stale toast and the row clears", async ({
    browser,
    baseURL,
  }) => {
    // This spec proves the dashboard's toast wiring for the 409 stale_write
    // envelope returned by /api/jobs/:jobId/permit/complete is intact. Unit
    // tests cover the route-level race; here we drive two real browser
    // contexts clicking "Mark permit complete" in parallel via Promise.all.
    //
    // The race resolves at the row level inside Postgres:
    //   * both handlers SELECT first and observe permitCompletedAt = null,
    //   * both then issue the conditional UPDATE … WHERE updatedAt = $T0,
    //   * Postgres serializes via the row lock — the first UPDATE commits
    //     and bumps updatedAt to T1; the second UPDATE's WHERE no longer
    //     matches (T0 ≠ T1), returns 0 rows, and the handler responds 409
    //     with { code: "stale_write" }.
    //
    // Because both contexts share the same session cookie this is technically
    // one admin in two tabs — but the optimistic-concurrency guard runs at
    // the row level, so the assertion is identical to two distinct admins
    // racing.

    const api = await pwRequest.newContext({ baseURL });
    companyId = await loginAsAdmin(api);

    suf = uniqueSuffix();
    rcc = `RCC-PT-${suf}`;
    const ins = await pg.query<{ id: number }>(
      `INSERT INTO clients (company_id, first_name, last_name, status)
       VALUES ($1, 'Permit', $2, 'active') RETURNING id`,
      [companyId, `Race-${suf}`],
    );
    clientId = ins.rows[0].id;

    await pg.query(
      `INSERT INTO leads (company_id, first_name, last_name, rcc_number, stage, converted_to_client_id)
       VALUES ($1, 'Permit', $2, $3, 'scheduled', $4)`,
      [companyId, `Race-${suf}`, rcc, clientId],
    );

    await pg.query(
      `INSERT INTO estimates (company_id, estimate_number, client_id, title, notes)
       VALUES ($1, $2, $3, 'Permit race quote', '{"permitNeeded":true}')`,
      [companyId, rcc, clientId],
    );

    const j = await pg.query<{ id: number }>(
      `INSERT INTO jobs (company_id, client_id, title, status, start_date)
       VALUES ($1, $2, $3, 'pending', '2030-01-01') RETURNING id`,
      [companyId, clientId, `Permit Race Job ${suf}`],
    );
    jobId = j.rows[0].id;

    // Pre-attach a permit document directly so both browsers can immediately
    // click "Mark permit complete" without going through the upload step.
    // The complete handler only checks for an existing job_documents row with
    // category='permit' (the file itself is opaque to it).
    await pg.query(
      `INSERT INTO job_documents (company_id, job_id, file_name, drive_file_id, category)
       VALUES ($1, $2, $3, $4, 'permit')`,
      [companyId, jobId, `permit-${suf}.pdf`, `fake-drive-${suf}`],
    );

    const storageState = await api.storageState();

    async function openDashboard() {
      const ctx = await browser.newContext({ baseURL, storageState });
      await ctx.addInitScript(() => {
        // @ts-expect-error mutating navigator for test isolation
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      });
      const page = await ctx.newPage();
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "Permits" })).toBeVisible({
        timeout: 15_000,
      });
      const row = page.getByTestId(`permit-row-${jobId}`);
      await expect(row).toBeVisible({ timeout: 10_000 });
      // Both tabs must observe the row in the "permit attached, ready to
      // complete" state before we race — otherwise one tab might still be
      // on "No permit yet" and click a disabled button.
      await expect(row.getByText("Permit attached")).toBeVisible({ timeout: 10_000 });
      const btn = row.getByRole("button", { name: "Mark permit complete" });
      await expect(btn).toBeEnabled();
      return { ctx, page, row, btn };
    }

    const a = await openDashboard();
    const b = await openDashboard();

    // Snapshot the row's updatedAt before the race so we can assert below
    // that the winning UPDATE actually moved it forward (the whole point of
    // the optimistic-concurrency token).
    const preRace = await pg.query<{ updated_at: Date }>(
      `SELECT updated_at FROM jobs WHERE id = $1`,
      [jobId],
    );
    const preRaceUpdatedAt = preRace.rows[0].updated_at;
    expect(preRaceUpdatedAt).toBeInstanceOf(Date);

    // Fire both clicks essentially simultaneously. React Query batches the
    // mutation into a single POST per page, so the two requests hit the
    // server within microseconds — well inside the row-lock window.
    await Promise.all([a.btn.click(), b.btn.click()]);

    // Assert that exactly one page surfaced the success toast and exactly
    // one surfaced the "Permits list out of date" toast. We can't predict
    // which page wins the row lock, so we count outcomes across both pages
    // rather than pinning the result to a specific tab.
    const STALE = "Permits list out of date";
    const OK = "Permit marked complete";

    async function outcome(page: Page): Promise<"stale" | "ok"> {
      // Toaster auto-dismisses at 3s (see src/components/ui/toaster.tsx),
      // so wait with a generous timeout for *either* title to appear.
      const stale = page.getByText(STALE).first();
      const ok = page.getByText(OK).first();
      await expect(stale.or(ok)).toBeVisible({ timeout: 10_000 });
      if (await stale.isVisible().catch(() => false)) return "stale";
      return "ok";
    }

    const [outA, outB] = await Promise.all([outcome(a.page), outcome(b.page)]);
    const outcomes = [outA, outB].sort();
    expect(
      outcomes,
      `expected exactly one winner and one loser, got ${JSON.stringify([outA, outB])}`,
    ).toEqual(["ok", "stale"]);

    // The list refresh on both tabs should now agree with the server: the
    // permit is completed, so the row drops out of /permits/pending. The
    // loser's onError handler invalidates the query the same way the winner's
    // onSuccess does, so both tabs converge on the post-race state.
    await expect(a.page.getByTestId(`permit-row-${jobId}`)).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(b.page.getByTestId(`permit-row-${jobId}`)).toHaveCount(0, {
      timeout: 15_000,
    });

    // And the database confirms the row was completed exactly once with a
    // strictly newer updatedAt than the value both tabs sent as their
    // expectedUpdatedAt token. If updatedAt hadn't moved, the loser would
    // have been able to overwrite the winner — the whole concurrency check
    // hinges on this monotonic bump.
    const completed = await pg.query<{
      permit_completed_at: Date | null;
      updated_at: Date;
    }>(
      `SELECT permit_completed_at, updated_at FROM jobs WHERE id = $1`,
      [jobId],
    );
    expect(completed.rows[0].permit_completed_at).not.toBeNull();
    expect(completed.rows[0].updated_at.getTime()).toBeGreaterThan(
      preRaceUpdatedAt.getTime(),
    );
    // permit_completed_at and updated_at are stamped from the same
    // `new Date()` in the route, so they should match to the millisecond on
    // the surviving write.
    expect(completed.rows[0].permit_completed_at?.getTime()).toBe(
      completed.rows[0].updated_at.getTime(),
    );

    await a.ctx.close();
    await b.ctx.close();
    await api.dispose();
  });
});
