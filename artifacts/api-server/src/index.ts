import app from "./app";
import { ensureCustomerTermsSnapshot } from "./lib/customerTermsMigration";
import { startScheduler } from "./scheduler";
import { backfillLeadJobs, backfillCompletedLeadInvoices, backfillDriveFolders, backfillLeadRccNumbers, backfillQuotePdfs } from "./routes/leads";
import { backfillInappSignedStuckLeads, ensureJobForLead } from "./lib/advanceSignedLead";
import { backfillLeadsForOrphanedEstimates } from "./lib/orphanEstimateLeadBackfill";
import { backfillQuotePricingSync } from "./lib/syncQuotePricing";
import { backfillCustomerRequestDrafts } from "./routes/estimates";
import { deduplicateAllCompanies } from "./lib/dedup";
import { loadCompanySeed } from "./lib/companySeed";
import { db, companiesTable, estimatesTable, clientsTable, leadsTable, invoicesTable } from "@workspace/db";
import { eq, sql, isNull, and, isNotNull, inArray } from "drizzle-orm";
import { ensureStartupMigrationsTable, runOnce } from "./lib/runOnce";
import { ensureAuditLogCreatedAtIndex } from "./lib/auditLogCreatedIdxMigration";
import { hashPassword } from "./lib/passwords";
import {
  applyAddLeadsLastReminderSentAt,
  applyAddLeadsAutoFollowUpSentAt,
  applyAddJobsAutoReminderSentAt,
  applyAddJobsDepositEmailSentAt,
  applyAddJobsScheduledChecklist,
  applyAddJobsInProgressChecklist,
  applyAddJobsArrivalNotifiedAt,
  applyAddNotificationsReadAt,
  applyAddSigningTokensReminderSentAt,
  applyAddCompaniesPhone,
  applyAddCompaniesAddress,
  applyAddCompaniesWebsite,
  applyAddNotificationsWorkerId,
  applyAddNotificationsCompletedAt,
  applyAddJobRequestsTable,
  applyAddJobsPermitCompletedAt,
  applyAddEstimatesSiteVisitDate,
  applyAddEstimatesSiteVisitTimeCrew,
  applyAddScheduleEstimateId,
  applyAddArchivedAt,
  applyAddCompaniesEmail,
  applyAddCompaniesAutoJobReminderSettings,
  applyAddCompaniesInsuranceDocs,
  applyAddCompaniesLogoUrl,
  applyAddCompaniesGoogleReviewLink,
  applyAddIdempotencyKeys,
  applyCompaniesMigration,
  applyAddCompaniesBilling,
  applyAddProjectManagerTables,
  applyAddCrewVisitsAndQuickBooks,
  applyRemoveSharedEmployeePin,
  applyEstimateCountersMigration,
  applyInvoiceCountersMigration,
  applyAddLeadAssignmentsTable,
  applyAddJobDepositsTable,
  applyAddJobsRtpChecklistColumns,
  applyAddAiEstimateSupport,
  applyAddInvoicesContractorPaidOut,
  applyAddInvoicesReviewEmailSentAt,
  applyAddInvoicesPaymentReminderSentAt,
  applyAddCompaniesPaymentReminderEmailEnabled,
  applyAddLeadsRtpEnteredAt,
  applyUnarchivePendingContractorPayouts,
  applyAddMarketingTables,
  applyAddMarketingCampaignNumberUnique,
  applyAddMarketingItemsRepliedAt,
  applyAddMarketingItemsErrorCode,
  applyPruneMarketingCampaignsCap,
  applyAddPasswordResetTokensTable,
  applyAddAdminInvitesTable,
  applyAddLoginRateLimitsTable,
  applyAddTimeTrackingTables,
  applyAddCertifiedPayrollTables,
  applyAddCertifiedPayrollWarningAck,
  applyAddWorkersSsnLastFour,
  applyAddCompaniesThresholdSettings,
} from "./lib/startupMigrations";

async function backfillCompanyId() {
  const tables = [
    "clients", "leads", "jobs", "estimates", "invoices", "schedule",
    "workers", "materials", "job_expenses", "job_photos", "job_documents",
    "signing_tokens", "request_tokens", "pl_reports", "balance_sheets",
    "deposit_allocations", "lead_contracts", "employee_applications",
  ];
  let total = 0;
  for (const table of tables) {
    const result = await db.execute(sql.raw(`UPDATE ${table} SET company_id = 1 WHERE company_id IS NULL`));
    const count = Number(result.rowCount) || 0;
    if (count > 0) total += count;
  }
  if (total > 0) {
    console.log(`[Backfill] Set company_id=1 on ${total} row(s) across all tables`);
  }
}

// Move legacy "scheduled" leads that were signed but never actually dated into
// the new RTP stage. A lead with a job that has a real start_date is a true
// scheduled job and stays put; everything else (signed-but-undated, the old
// "ready to schedule" bucket) belongs in RTP now. Archived (paid) leads are
// left alone. Idempotent + rethrows so a failure is visible in startup logs.
async function backfillRtpLeads(): Promise<void> {
  const rows = await db
    .select({ id: leadsTable.id, companyId: leadsTable.companyId })
    .from(leadsTable)
    .where(
      and(
        eq(leadsTable.stage, "scheduled"),
        isNull(leadsTable.archivedAt),
        sql`NOT EXISTS (
          SELECT 1 FROM jobs j
          WHERE j.company_id = ${leadsTable.companyId}
            AND j.client_id = ${leadsTable.convertedToClientId}
            AND j.start_date IS NOT NULL
            AND btrim(j.start_date) <> ''
        )`,
      ),
    );

  let moved = 0;
  for (const lead of rows) {
    await db
      .update(leadsTable)
      .set({ stage: "rtp", rtpEnteredAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(leadsTable.id, lead.id),
          eq(leadsTable.companyId, lead.companyId),
        ),
      );
    try {
      await ensureJobForLead(lead.companyId, lead.id, db);
    } catch (err) {
      console.error(`[Backfill RTP] ensure job failed for lead ${lead.id}:`, err);
    }
    moved++;
  }
  if (moved > 0) {
    console.log(`[Backfill] Moved ${moved} scheduled-but-undated lead(s) to "rtp"`);
  }
}

async function seedCompanies() {
  const companies = loadCompanySeed();
  if (!companies) {
    console.warn("[Seed] companies.seed.json not found — skipping company seed (see companies.seed.example.json)");
    return;
  }
  for (const c of companies) {
    // Companies are matched by name now; the seed's adminPin is stored only
    // as a hashed one-time setup code that lets the company's first admin
    // register a personal email + password account.
    const [existing] = await db.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.name, c.name)).limit(1);
    if (!existing) {
      await db.insert(companiesTable).values({ name: c.name, adminSetupCodeHash: hashPassword(c.adminPin) });
      console.log(`[Seed] Created company: ${c.name}`);
    }
  }
}

async function backfillEstimateQuoteData() {
  const estimates = await db.select().from(estimatesTable);

  const pending: typeof estimates = [];
  const clientIds = new Set<number>();
  const estimateNumbers = new Set<string>();
  for (const est of estimates) {
    let hasQuoteData = false;
    try {
      const parsed = typeof est.notes === "string" ? JSON.parse(est.notes) : null;
      if (parsed && parsed._quoteData && parsed.scopeOfWork) hasQuoteData = true;
    } catch {}
    if (hasQuoteData) continue;
    pending.push(est);
    if (est.clientId) clientIds.add(est.clientId);
    if (est.estimateNumber) estimateNumbers.add(est.estimateNumber);
  }

  const clientsMap = new Map<number, typeof clientsTable.$inferSelect>();
  if (clientIds.size > 0) {
    const clients = await db.select().from(clientsTable).where(inArray(clientsTable.id, Array.from(clientIds)));
    for (const c of clients) clientsMap.set(c.id, c);
  }

  const leadsMap = new Map<string, typeof leadsTable.$inferSelect>();
  if (estimateNumbers.size > 0) {
    const leads = await db.select().from(leadsTable).where(inArray(leadsTable.rccNumber, Array.from(estimateNumbers)));
    for (const l of leads) {
      if (l.rccNumber) leadsMap.set(l.rccNumber, l);
    }
  }

  let updated = 0;
  for (const est of pending) {
    let clientName = "";
    let clientEmail = "";
    let clientPhone = "";
    let clientAddress = "";
    if (est.clientId) {
      const client = clientsMap.get(est.clientId);
      if (client) {
        clientName = `${client.firstName} ${client.lastName}`.trim();
        clientEmail = client.email || "";
        clientPhone = client.phone || "";
        clientAddress = client.address || "";
      }
    }

    let scopeOfWork = "";
    try {
      const parsed = typeof est.notes === "string" ? JSON.parse(est.notes) : null;
      if (parsed && parsed._quoteData) {
        scopeOfWork = parsed.scopeOfWork || "";
      } else {
        scopeOfWork = est.notes || "";
      }
    } catch {
      scopeOfWork = est.notes || "";
    }

    if (est.estimateNumber) {
      const lead = leadsMap.get(est.estimateNumber);
      if (lead) {
        if (!clientName) clientName = `${lead.firstName} ${lead.lastName}`.trim();
        if (!clientEmail) clientEmail = lead.email || "";
        if (!clientPhone) clientPhone = lead.phone || "";
        if (!clientAddress) clientAddress = lead.address || "";
        if (!scopeOfWork) scopeOfWork = lead.notes || "";
      }
    }

    if (!clientName) clientName = est.title || "";

    let existingData: any = {};
    try {
      const parsed = typeof est.notes === "string" ? JSON.parse(est.notes) : null;
      if (parsed && parsed._quoteData) existingData = parsed;
    } catch {}

    const quoteData = {
      ...existingData,
      _quoteData: true,
      clientName: existingData.clientName || clientName,
      clientEmail: existingData.clientEmail || clientEmail,
      clientPhone: existingData.clientPhone || clientPhone,
      clientAddress: existingData.clientAddress || clientAddress,
      scopeOfWork: existingData.scopeOfWork || scopeOfWork,
      projectManagerName: existingData.projectManagerName || "",
      projectManagerPhone: existingData.projectManagerPhone || "",
      additionalNotes: existingData.additionalNotes || "",
      date: existingData.date || (est.createdAt ? est.createdAt.toISOString().split("T")[0] : new Date().toISOString().split("T")[0]),
      deposits: existingData.deposits || { scheduling: 25, commencement: 50, completion: 25 },
    };

    await db.update(estimatesTable).set({ notes: JSON.stringify(quoteData) }).where(eq(estimatesTable.id, est.id));
    updated++;
  }
  if (updated > 0) {
    console.log(`[Backfill] Populated quoteData for ${updated} estimate(s)`);
  }
}

async function backfillMissingEstimatesForLeads() {
  const allLeads = await db.select().from(leadsTable).where(isNotNull(leadsTable.rccNumber));
  let created = 0;
  for (const lead of allLeads) {
    if (!lead.rccNumber) continue;
    // Brand-new leads (POST /leads) now have an rccNumber but no
    // convertedToClientId: that's intentional — a freshly added lead is
    // not yet a client, so it must not silently spawn an estimate row
    // here either. The estimates table requires a non-null client_id, so
    // skip until the lead is actually converted.
    if (!lead.convertedToClientId) continue;
    const [existing] = await db.select({ id: estimatesTable.id }).from(estimatesTable)
      .where(and(eq(estimatesTable.estimateNumber, lead.rccNumber), eq(estimatesTable.companyId, lead.companyId)));
    if (existing) continue;

    const estValue = parseFloat(lead.estimatedValue?.replace(/[^0-9.]/g, "") || "0");
    const lineItems = estValue > 0
      ? [{ description: lead.projectType || "Project", quantity: 1, unitPrice: estValue, total: estValue }]
      : [];

    let clientName = `${lead.firstName} ${lead.lastName}`.trim();
    let clientEmail = lead.email || "";
    let clientPhone = lead.phone || "";
    let clientAddress = lead.address || "";

    if (lead.convertedToClientId) {
      const [client] = await db.select().from(clientsTable).where(eq(clientsTable.id, lead.convertedToClientId));
      if (client) {
        clientName = `${client.firstName} ${client.lastName}`.trim();
        clientEmail = client.email || clientEmail;
        clientPhone = client.phone || clientPhone;
        clientAddress = client.address || clientAddress;
      }
    }

    const quoteData = {
      _quoteData: true,
      clientName,
      clientEmail,
      clientPhone,
      clientAddress,
      scopeOfWork: lead.notes || "",
      projectManagerName: "",
      projectManagerPhone: "",
      additionalNotes: "",
      date: lead.createdAt ? lead.createdAt.toISOString().split("T")[0] : new Date().toISOString().split("T")[0],
      deposits: { scheduling: 25, commencement: 50, completion: 25 },
    };

    await db.insert(estimatesTable).values({
      estimateNumber: lead.rccNumber,
      // Non-null per the `!lead.convertedToClientId` skip above.
      clientId: lead.convertedToClientId,
      companyId: lead.companyId,
      title: `${lead.projectType || "Project"} - ${lead.firstName} ${lead.lastName}`,
      status: "draft",
      subtotal: String(estValue),
      taxRate: "0",
      taxAmount: "0",
      total: String(estValue),
      lineItems,
      notes: JSON.stringify(quoteData),
    });
    created++;
  }
  if (created > 0) {
    console.log(`[Backfill] Created ${created} missing estimate(s) for leads with RCC numbers`);
  }
}

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function runStartupBackfills() {
  const logDedup = (label: string) => (result: { clientsMerged: number; leadsMerged: number; leadsSuperseded: number; docsRemoved: number; jobsMerged: number }) => {
    const { clientsMerged, leadsMerged, leadsSuperseded, docsRemoved, jobsMerged } = result;
    if (clientsMerged || leadsMerged || leadsSuperseded || docsRemoved || jobsMerged) {
      console.log(`[Dedup ${label}] Cleaned up: ${clientsMerged} client(s), ${leadsMerged} lead(s) merged, ${leadsSuperseded} lead(s) superseded, ${docsRemoved} doc(s), ${jobsMerged} job(s)`);
    }
  };
  const runStep = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      console.error(`[Startup] ${label} failed:`, err);
    }
  };

  await ensureStartupMigrationsTable();

  // Schema migrations: run all DDL before any data backfill or seed step so a
  // freshly-cloned dev DB heals itself instead of crashing on missing
  // columns/tables. Each step is idempotent and tracked in startup_migrations.
  await runStep("applyCompaniesMigration", () => runOnce("apply_companies_migration", () => applyCompaniesMigration()));
  await runStep("applyRemoveSharedEmployeePin", () => runOnce("apply_remove_shared_employee_pin", () => applyRemoveSharedEmployeePin()));
  // Per-user login credentials (task #143). Replaces the shared 4–6 digit
  // company PINs with per-user email + password accounts:
  //  - users.company_id + password_hash back the new admin accounts;
  //  - workers.password_hash backs per-worker passwords;
  //  - the old plaintext companies.admin_pin is re-hashed (scrypt) into
  //    admin_setup_code_hash — it can no longer log anyone in, it only
  //    authorizes one-time per-admin account registration — and then the
  //    plaintext admin_pin/employee_pin columns and their cross-column
  //    uniqueness trigger are dropped.
  await runStep("applyPerUserCredentials", () => runOnce("apply_per_user_credentials", () => applyPerUserCredentialsMigration()));
  // Runs EVERY boot (no runOnce): production databases recorded
  // apply_per_user_credentials before their PIN columns were renamed by the
  // publish schema sync, leaving an orphaned trigger + a TEXT
  // payment_reminder_email_enabled column that this repairs.
  await runStep("repairCompaniesPinTriggerDrift", () => repairCompaniesPinTriggerDrift());
  await runStep("ensureRecoveredAdminAccounts", () => ensureRecoveredAdminAccounts());
  await runStep("applyWorkerSetupCodes", () => runOnce("apply_worker_setup_codes", () => applyWorkerSetupCodesMigration()));
  await runStep("applyEstimateCountersMigration", () => runOnce("apply_estimate_counters_migration", () => applyEstimateCountersMigration()));
  await runStep("applyInvoiceCountersMigration", () => runOnce("apply_invoice_counters_migration", () => applyInvoiceCountersMigration()));
  await runStep("addLeadsLastReminderSentAt", () => runOnce("add_leads_last_reminder_sent_at", () => applyAddLeadsLastReminderSentAt()));
  await runStep("addLeadsAutoFollowUpSentAt", () => runOnce("add_leads_auto_follow_up_sent_at", () => applyAddLeadsAutoFollowUpSentAt()));
  await runStep("addJobsAutoReminderSentAt", () => runOnce("add_jobs_auto_reminder_sent_at", () => applyAddJobsAutoReminderSentAt()));
  // Adds the "combined signing thank-you + deposit request email sent" marker
  // on jobs, stamping jobs that already have a deposit link as sent so the
  // new flow never retro-emails old customers.
  await runStep("addJobsDepositEmailSentAt", () => runOnce("add_jobs_deposit_email_sent_at", () => applyAddJobsDepositEmailSentAt()));
  // Scheduled-leads prep checklist stamps (sub pay sheet shared / client
  // schedule update sent) surfaced on the Scheduled Leads cards.
  await runStep("addJobsScheduledChecklist", () => runOnce("add_jobs_scheduled_checklist", () => applyAddJobsScheduledChecklist()));
  // In-progress checklist: crew arrival time shown/set on In Progress cards
  // ("50% deposit paid" is derived from job_deposits, no column needed).
  await runStep("addJobsInProgressChecklist", () => runOnce("add_jobs_in_progress_checklist", () => applyAddJobsInProgressChecklist()));
  await runStep("addJobsArrivalNotifiedAt", () => runOnce("add_jobs_arrival_notified_at", () => applyAddJobsArrivalNotifiedAt()));
  await runStep("addNotificationsReadAt", () => runOnce("add_notifications_read_at", () => applyAddNotificationsReadAt()));
  // Plat-upload reminder dedup stamp: the daily sweep marks reminded tokens
  // so the "still waiting for your plat of survey" email never sends twice.
  await runStep("addSigningTokensReminderSentAt", () => runOnce("add_signing_tokens_reminder_sent_at", () => applyAddSigningTokensReminderSentAt()));
  await runStep("addCompaniesPhone", () => runOnce("add_companies_phone", () => applyAddCompaniesPhone()));
  // Company mailing address printed in the WH-347 certified payroll header.
  await runStep("addCompaniesAddress", () => runOnce("add_companies_address", () => applyAddCompaniesAddress()));
  await runStep("addCompaniesWebsite", () => runOnce("add_companies_website", () => applyAddCompaniesWebsite()));
  // Adds the optional `worker_id` pointer + supporting index on
  // notifications so per-crew-member alerts (assigned/unassigned/job
  // finished by another worker) can be surfaced through the worker
  // portal without polluting the admin company feed. See task #262.
  await runStep("addNotificationsWorkerId", () => runOnce("add_notifications_worker_id", () => applyAddNotificationsWorkerId()));
  await runStep("addNotificationsCompletedAt", () => runOnce("add_notifications_completed_at", () => applyAddNotificationsCompletedAt()));
  await runStep("addJobRequestsTable", () => runOnce("add_job_requests_table", () => applyAddJobRequestsTable()));
  await runStep("addJobsPermitCompletedAt", () => runOnce("add_jobs_permit_completed_at", () => applyAddJobsPermitCompletedAt()));
  // Site-visit date on drafts + linked site_visit calendar entries. The
  // estimates column must land before the schedule FK that references it.
  await runStep("addEstimatesSiteVisitDate", () => runOnce("add_estimates_site_visit_date", () => applyAddEstimatesSiteVisitDate()));
  await runStep("addEstimatesSiteVisitTimeCrew", () => runOnce("add_estimates_site_visit_time_crew", () => applyAddEstimatesSiteVisitTimeCrew()));
  await runStep("addScheduleEstimateId", () => runOnce("add_schedule_estimate_id", () => applyAddScheduleEstimateId()));
  await runStep("addArchivedAt", () => runOnce("add_archived_at", () => applyAddArchivedAt()));
  await runStep("addCompaniesEmail", () => runOnce("add_companies_email", () => applyAddCompaniesEmail()));
  await runStep("addCompaniesAutoJobReminderSettings", () => runOnce("add_companies_auto_job_reminder_settings", () => applyAddCompaniesAutoJobReminderSettings()));
  await runStep("addCompaniesInsuranceDocs", () => runOnce("add_companies_insurance_docs", () => applyAddCompaniesInsuranceDocs()));
  // Subscription billing columns; existing companies become billing-exempt.
  await runStep("addCompaniesBilling", () => runOnce("add_companies_billing", () => applyAddCompaniesBilling()));
  await runStep("addCompaniesLogoUrl", () => runOnce("add_companies_logo_url", () => applyAddCompaniesLogoUrl()));
  await runStep("addCompaniesGoogleReviewLink", () => runOnce("add_companies_google_review_link", () => applyAddCompaniesGoogleReviewLink()));
  // Adds the idempotency_key columns + partial unique indexes on
  // clients/estimates/leads so the create-quote flow can dedupe retried
  // submissions instead of inserting duplicate rows. See task #268.
  await runStep("addIdempotencyKeys", () => runOnce("add_idempotency_keys", () => applyAddIdempotencyKeys()));

  // Adds the supersede-tracking columns + supporting index. Without
  // running this on startup, dev DBs (which don't go through the formal
  // migration pipeline) would crash the moment GET /leads or the
  // supersede pass tries to read/write these columns.
  await runStep("addLeadsSupersededColumns", () => runOnce("add_leads_superseded_columns", async () => {
    await db.execute(sql`ALTER TABLE leads ADD COLUMN IF NOT EXISTS superseded_by_lead_id integer REFERENCES leads(id) ON DELETE SET NULL`);
    await db.execute(sql`ALTER TABLE leads ADD COLUMN IF NOT EXISTS superseded_at timestamp`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS leads_company_active_idx ON leads(company_id, superseded_by_lead_id)`);
  }));

  // Explicit worker payout amount on leads. When null the worker portal
  // falls back to computing the contractor payout (estimated_value minus
  // RCC's 25% profit + 14% overhead); an admin sets it from the
  // scheduled-quote view. See task #258.
  await runStep("addLeadsPayout", () => runOnce("add_leads_payout", async () => {
    await db.execute(sql`ALTER TABLE leads ADD COLUMN IF NOT EXISTS payout numeric(12, 2)`);
  }));

  // Multi-worker assignment join table. Backfills one row per existing
  // `leads.assigned_worker_id` so legacy single-worker assignments become
  // single-row (is_primary=true) assignments. See task #259.
  await runStep("addLeadAssignmentsTable", () => runOnce("add_lead_assignments_table", () => applyAddLeadAssignmentsTable()));
  await runStep("addJobDepositsTable", () => runOnce("add_job_deposits_table", () => applyAddJobDepositsTable()));

  // RTP (Ready To Proceed) checklist columns on jobs. Without running this on
  // startup, dev/old DBs crash the moment GET /rtp-leads or the RTP checklist
  // PATCH tries to read/write these columns. See task #389.
  await runStep("addJobsRtpChecklistColumns", () => runOnce("add_jobs_rtp_checklist_columns", () => applyAddJobsRtpChecklistColumns()));
  await runStep("addAiEstimateSupport", () => runOnce("add_ai_estimate_support", () => applyAddAiEstimateSupport()));
  await runStep("addInvoicesContractorPaidOut", () => runOnce("add_invoices_contractor_paid_out", () => applyAddInvoicesContractorPaidOut()));
  await runStep("addInvoicesReviewEmailSentAt", () => runOnce("add_invoices_review_email_sent_at", () => applyAddInvoicesReviewEmailSentAt()));
  await runStep("addLeadsRtpEnteredAt", () => runOnce("add_leads_rtp_entered_at", () => applyAddLeadsRtpEnteredAt()));
  await runStep("addInvoicesPaymentReminderSentAt", () => runOnce("add_invoices_payment_reminder_sent_at", () => applyAddInvoicesPaymentReminderSentAt()));
  await runStep("addCompaniesPaymentReminderEmailEnabled", () => runOnce("add_companies_reminder_emails_enabled", () => applyAddCompaniesPaymentReminderEmailEnabled()));

  // Rule change: archiving now requires BOTH client paid AND contractor paid
  // out. Un-archive jobs/leads whose invoices are paid but still awaiting the
  // contractor payout so the new rule applies to existing data.
  await runStep("unarchivePendingContractorPayouts", () => runOnce("unarchive_pending_contractor_payouts", () => applyUnarchivePendingContractorPayouts()));

  // General overhead expenses (bank-statement imports and receipts filed as
  // "General") are job_expenses rows with no job attached. Drop the NOT NULL
  // on job_id so a company-level expense can exist without a job.
  await runStep("addJobExpensesNullableJob", () => runOnce("job_expenses_job_id_nullable", async () => {
    await db.execute(sql`ALTER TABLE job_expenses ALTER COLUMN job_id DROP NOT NULL`);
  }));

  // Tombstones for intentionally deleted leads. Populated by DELETE /leads/:id
  // and consulted by the orphaned-estimate backfill so a deleted lead with a
  // still-live (non-draft) quote is never resurrected on restart. See task #464.
  await runStep("addLeadDeletionTombstonesTable", () => runOnce("add_lead_deletion_tombstones_table", async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS lead_deletion_tombstones (
        id serial PRIMARY KEY,
        company_id integer NOT NULL REFERENCES companies(id),
        rcc_number text,
        client_id integer,
        email text,
        phone text,
        first_name text,
        last_name text,
        deleted_at timestamp NOT NULL DEFAULT now()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS lead_tombstones_company_rcc_idx ON lead_deletion_tombstones(company_id, rcc_number)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS lead_tombstones_company_client_idx ON lead_deletion_tombstones(company_id, client_id)`);
  }));

  // Per-period claims for the scheduler's catch-up sweeps (see scheduler.ts).
  // The primary key on (name, period_key) is what makes a claim exclusive
  // across autoscale instances and restarts: only the process that wins the
  // INSERT runs that sweep for that period. completed_at NULL + an expired
  // claimed_at lease means the owner crashed and the claim may be taken over.
  // NOTE: scheduler.ts also ensures this DDL itself right before its first
  // tick (idempotent), because this backfill runs after the scheduler starts.
  await runStep("addSchedulerRunsTable", () => runOnce("add_scheduler_runs_table", async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS scheduler_runs (
        name text NOT NULL,
        period_key text NOT NULL,
        owner text,
        claimed_at timestamp NOT NULL DEFAULT now(),
        completed_at timestamp,
        PRIMARY KEY (name, period_key)
      )
    `);
  }));
  await runStep("addSchedulerRunsCompletedAt", () => runOnce("add_scheduler_runs_completed_at", async () => {
    await db.execute(sql`ALTER TABLE scheduler_runs ADD COLUMN IF NOT EXISTS completed_at timestamp`);
  }));
  await runStep("addSchedulerRunsOwner", () => runOnce("add_scheduler_runs_owner", async () => {
    await db.execute(sql`ALTER TABLE scheduler_runs ADD COLUMN IF NOT EXISTS owner text`);
  }));

  // Soft-delete column for clients. Replaces the old `restoreRccClients`
  // safety net, which would re-insert any client that an admin (or a GDPR
  // takedown) had intentionally deleted on the next deploy. With a real
  // soft-delete column, deletions stick and are reversible from the UI.
  await runStep("addClientsDeletedAt", () => runOnce("add_clients_deleted_at", async () => {
    await db.execute(sql`ALTER TABLE clients ADD COLUMN IF NOT EXISTS deleted_at timestamp`);
  }));

  // Worker role column. Drives what each crew member can see in the
  // worker portal. Allowed values: "member" (default), "foreman",
  // "project_manager". Existing rows get backfilled to "member" via the
  // column default.
  await runStep("addWorkersRole", () => runOnce("add_workers_role", async () => {
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'member'`);
  }));

  // Optional worker phone number. The schema + the GET /workers SELECT both
  // reference this column, but it shipped without a migration — so any DB
  // that pre-dates it errors on every /workers fetch (the Workers page comes
  // back empty) while /payroll/workers, which doesn't select phone, still
  // works. Add it idempotently so existing databases self-heal on boot.
  await runStep("addWorkersPhone", () => runOnce("add_workers_phone", async () => {
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS phone text`);
  }));

  // Payroll columns on workers + payroll_runs table. W2 workers carry
  // an hourly rate and a per-worker federal withholding %, 1099 workers
  // are paid per job. payroll_runs records every pay event so we can
  // re-render PDFs and avoid double-paying the same 1099 worker for the
  // same job.
  await runStep("addWorkersPayrollColumns", () => runOnce("add_workers_payroll_columns", async () => {
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS classification text NOT NULL DEFAULT 'w2'`);
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS hourly_rate numeric(10,2)`);
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS federal_withholding_percent numeric(5,2)`);
  }));

  // W-4 / W-9 tax form attached to each worker. The file itself lives in
  // Google Drive (same per-company tree as lead attachments); these columns
  // just store the pointer + metadata so the admin UI can render the name,
  // upload date, and a view link.
  await runStep("addWorkersTaxFormColumns", () => runOnce("add_workers_tax_form_columns", async () => {
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS tax_form_drive_file_id text`);
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS tax_form_file_name text`);
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS tax_form_mime_type text`);
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS tax_form_kind text`);
    await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS tax_form_uploaded_at timestamp`);
  }));

  await runStep("addPayrollRunsTable", () => runOnce("add_payroll_runs_table", async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS payroll_runs (
        id serial PRIMARY KEY,
        company_id integer NOT NULL REFERENCES companies(id),
        worker_id integer NOT NULL REFERENCES workers(id),
        classification text NOT NULL,
        job_id integer REFERENCES jobs(id),
        hours numeric(10,2),
        hourly_rate numeric(10,2),
        gross numeric(12,2) NOT NULL,
        federal_withholding_percent numeric(5,2),
        federal_amount numeric(12,2) NOT NULL DEFAULT 0,
        state_amount numeric(12,2) NOT NULL DEFAULT 0,
        social_security_amount numeric(12,2) NOT NULL DEFAULT 0,
        medicare_amount numeric(12,2) NOT NULL DEFAULT 0,
        net numeric(12,2) NOT NULL,
        notes text,
        drive_file_id text,
        drive_web_view_link text,
        created_at timestamp NOT NULL DEFAULT now()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS payroll_runs_company_created_idx ON payroll_runs(company_id, created_at)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS payroll_runs_company_worker_idx ON payroll_runs(company_id, worker_id)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS payroll_runs_company_job_idx ON payroll_runs(company_id, job_id)`);
  }));

  // Adds pay_date so backdated payroll entries land in the correct
  // accounting period (instead of always bucketing by created_at) and
  // adds a race-safe partial unique index that prevents double-paying
  // a 1099 worker for the same job under concurrent requests.
  await runStep("addPayrollRunsPayDate", () => runOnce("add_payroll_runs_pay_date_and_1099_unique", async () => {
    await db.execute(sql`ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS pay_date date`);
    await db.execute(sql`UPDATE payroll_runs SET pay_date = (created_at AT TIME ZONE 'UTC')::date WHERE pay_date IS NULL`);
    await db.execute(sql`ALTER TABLE payroll_runs ALTER COLUMN pay_date SET NOT NULL`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS payroll_runs_company_pay_date_idx ON payroll_runs(company_id, pay_date)`);
    await db.execute(sql`
      CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_1099_unique_job_idx
      ON payroll_runs(company_id, worker_id, job_id)
      WHERE classification = '1099' AND job_id IS NOT NULL
    `);
  }));

  // Audit log table for the admin-only "who edited what" page. Every
  // successful mutating /api/* request is recorded here by
  // auditMiddleware. Idempotent via IF NOT EXISTS so dev DBs heal
  // themselves on the next boot.
  // Per-company subscriptions to the recurring audit-log PDF email. The
  // scheduled job in `scheduler.ts` reads from this table once a day and
  // emails the matching subscribers (one row per recipient/frequency).
  await runStep("addAuditLogEmailSubsTable", () => runOnce("add_audit_log_email_subs_table", async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS audit_log_email_subscriptions (
        id serial PRIMARY KEY,
        company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        email text NOT NULL,
        frequency text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        last_sent_at timestamp,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_log_email_subs_company_idx ON audit_log_email_subscriptions(company_id)`);
  }));

  // Per-attempt delivery log for the audit-log email subscriptions. Lets
  // admins see the last few sends (success or failure), the window covered,
  // the row count, and any error returned by the mail provider.
  await runStep("addAuditLogEmailDeliveriesTable", () => runOnce("add_audit_log_email_deliveries_table", async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS audit_log_email_deliveries (
        id serial PRIMARY KEY,
        subscription_id integer NOT NULL REFERENCES audit_log_email_subscriptions(id) ON DELETE CASCADE,
        attempted_at timestamp NOT NULL DEFAULT now(),
        status text NOT NULL,
        error text,
        row_count integer,
        window_start timestamp,
        window_end timestamp,
        resend_message_id text
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_log_email_deliveries_sub_attempted_idx ON audit_log_email_deliveries(subscription_id, attempted_at)`);
  }));

  // Task #199: per-subscription customization — pick a day-of-week / day-of-month,
  // narrow by entities/actions, add a custom subject prefix and body note.
  await runStep("addAuditLogEmailSubsCustomization", () => runOnce("add_audit_log_email_subs_customization", async () => {
    await db.execute(sql`ALTER TABLE audit_log_email_subscriptions ADD COLUMN IF NOT EXISTS day_of_week integer`);
    await db.execute(sql`ALTER TABLE audit_log_email_subscriptions ADD COLUMN IF NOT EXISTS day_of_month integer`);
    await db.execute(sql`ALTER TABLE audit_log_email_subscriptions ADD COLUMN IF NOT EXISTS entities text[]`);
    await db.execute(sql`ALTER TABLE audit_log_email_subscriptions ADD COLUMN IF NOT EXISTS actions text[]`);
    await db.execute(sql`ALTER TABLE audit_log_email_subscriptions ADD COLUMN IF NOT EXISTS subject_prefix text`);
    await db.execute(sql`ALTER TABLE audit_log_email_subscriptions ADD COLUMN IF NOT EXISTS body_note text`);
  }));

  await runStep("addAuditLogTable", () => runOnce("add_audit_log_table", async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS audit_log (
        id serial PRIMARY KEY,
        company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        actor_type text NOT NULL,
        actor_id text,
        actor_label text,
        actor_role text,
        method text NOT NULL,
        path text NOT NULL,
        entity text,
        entity_id text,
        summary text NOT NULL,
        changes jsonb,
        status_code integer NOT NULL,
        ip_address text,
        user_agent text,
        created_at timestamp NOT NULL DEFAULT now()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_log_company_created_idx ON audit_log(company_id, created_at DESC)`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS audit_log_company_actor_created_idx ON audit_log(company_id, actor_id, created_at DESC)`);
  }));

  // Standalone created_at index for the daily audit-log retention sweep —
  // its own migration marker so existing deployments (where
  // add_audit_log_table already ran) still get the index.
  await runStep("addAuditLogCreatedIdx", () => ensureAuditLogCreatedAtIndex());

  await runStep("seedCompanies", () => seedCompanies());
  await runStep("backfillCompanyId", () => runOnce("backfill_company_id", () => backfillCompanyId()));
  await runStep("deduplicateAllCompanies (startup)", async () => {
    const result = await deduplicateAllCompanies();
    logDedup("startup")(result);
  });

  await runStep("backfillCustomerRequestDrafts", () => runOnce("backfill_customer_request_drafts", () => backfillCustomerRequestDrafts()));
  await runStep("backfillMissingEstimatesForLeads", () => runOnce("backfill_missing_estimates_for_leads", () => backfillMissingEstimatesForLeads()));
  await runStep("backfillLeadsForOrphanedEstimates", () => runOnce("backfill_leads_for_orphaned_estimates", () => backfillLeadsForOrphanedEstimates()));
  await runStep("backfillEstimateQuoteData", () => runOnce("backfill_estimate_quote_data", () => backfillEstimateQuoteData()));

  await runStep("backfillLeadRccNumbers", () => runOnce("backfill_lead_rcc_numbers", () => backfillLeadRccNumbers()));
  await runStep("backfillLeadJobs", () => runOnce("backfill_lead_jobs", () => backfillLeadJobs()));
  await runStep("backfillCompletedLeadInvoices", () => runOnce("backfill_completed_lead_invoices", () => backfillCompletedLeadInvoices()));
  await runStep("backfillInappSignedStuckLeads", () => runOnce("backfill_inapp_signed_stuck_leads", () => backfillInappSignedStuckLeads()));
  // One-time re-sync of lead estimatedValue / job totalValue from the latest
  // non-draft quote total, catching prices that drifted before PUT /estimates
  // started keeping them in lockstep (precise rcc-number matching only).
  await runStep("backfillQuotePricingSync", () => runOnce("backfill_quote_pricing_sync", () => backfillQuotePricingSync()));
  // Second pass with payout repair: stored sub payouts that drifted from the
  // 61% of the CURRENT quote total (price was edited before payouts started
  // following it) are re-synced once.
  await runStep("backfillQuotePayoutSync", () => runOnce("backfill_quote_payout_sync", () => backfillQuotePricingSync({ repairStalePayouts: true })));
  await runStep("backfillRtpLeads", () => runOnce("backfill_rtp_leads", () => backfillRtpLeads()));
  // Inverse repair: leads stuck in "rtp" whose job was scheduled OUTSIDE the
  // RTP flow (jobs-page reschedule dialog, calendar drag) before those paths
  // learned to advance the lead stage (see advanceRtpLeadsForDatedJob in
  // routes/jobs.ts). Their card already shows as scheduled — the jobs page
  // partitions by job status/date — but stage-gated actions (crew assignment)
  // rejected them. Mirror of the grouped advance in POST /rtp-leads/:id/schedule.
  await runStep("backfillScheduledStageForDatedJobs", () => runOnce("backfill_scheduled_stage_for_dated_jobs", async () => {
    const result = await db
      .update(leadsTable)
      .set({ stage: "scheduled", updatedAt: new Date() })
      .where(
        and(
          eq(leadsTable.stage, "rtp"),
          isNull(leadsTable.archivedAt),
          sql`EXISTS (
            SELECT 1 FROM jobs j
            WHERE j.company_id = ${leadsTable.companyId}
              AND j.client_id = ${leadsTable.convertedToClientId}
              AND j.start_date IS NOT NULL
              AND btrim(j.start_date) <> ''
              AND j.status NOT IN ('completed', 'cancelled')
              AND j.archived_at IS NULL
          )`,
        ),
      )
      .returning({ id: leadsTable.id });
    if (result.length > 0) {
      console.log(`[Backfill] Advanced ${result.length} rtp lead(s) with dated jobs to scheduled: ${result.map((r) => r.id).join(", ")}`);
    }
  }));
  await runStep("deduplicateAllCompanies (post-backfill)", async () => {
    const result = await deduplicateAllCompanies();
    logDedup("post-backfill")(result);
  });

  await runStep("backfillDriveFolders", () => runOnce("backfill_drive_folders", () => backfillDriveFolders()));
  await runStep("backfillQuotePdfs", () => runOnce("backfill_quote_pdfs", () => backfillQuotePdfs()));
  await runStep("addMarketingTables", () => runOnce("add_marketing_tables", () => applyAddMarketingTables()));
  await runStep("addMarketingCampaignNumberUnique", () =>
    runOnce("add_marketing_campaign_number_unique", () => applyAddMarketingCampaignNumberUnique()),
  );
  await runStep("addMarketingItemsRepliedAt", () =>
    runOnce("add_marketing_items_replied_at", () => applyAddMarketingItemsRepliedAt()),
  );
  await runStep("addMarketingItemsErrorCode", () =>
    runOnce("add_marketing_items_error_code", () => applyAddMarketingItemsErrorCode()),
  );
  await runStep("pruneMarketingCampaignsCap", () =>
    runOnce("prune_marketing_campaigns_cap_5", () => applyPruneMarketingCampaignsCap()),
  );
  await runStep("addPasswordResetTokensTable", () =>
    runOnce("add_password_reset_tokens_table", () => applyAddPasswordResetTokensTable()),
  );
  await runStep("addAdminInvitesTable", () =>
    runOnce("add_admin_invites_table", () => applyAddAdminInvitesTable()),
  );
  // Worker time clock + timesheets: time_entries, timesheet_approvals, and
  // the payroll_runs timesheet-period pointer. The worker-portal clock
  // routes and admin Timesheets page read these on first use, so the DDL
  // is ALSO applied pre-listen in startServer() — this pass is the
  // idempotent recording for fresh databases.
  await runStep("addTimeTrackingTables", () =>
    runOnce("add_time_tracking_tables", () => applyAddTimeTrackingTables()),
  );
  // Certified payroll (WH-347): job/worker/company columns + the
  // work_classifications and certified_payroll_reports tables. Also applied
  // pre-listen in startServer() (jobs routes SELECT the new columns on
  // every read); this pass is the idempotent recording for fresh DBs.
  await runStep("addCertifiedPayrollTables", () =>
    runOnce("add_certified_payroll_tables", () => applyAddCertifiedPayrollTables()),
  );
  await runStep("addWorkersSsnLastFour", () =>
    runOnce("add_workers_ssn_last_four", () => applyAddWorkersSsnLastFour()),
  );
  await runStep("addCertifiedPayrollWarningAck", () =>
    runOnce("add_certified_payroll_warning_ack", () => applyAddCertifiedPayrollWarningAck()),
  );
  // Per-company "Where We Stand" dashboard thresholds (awaiting_quote_days,
  // overdue_invoice_days). Column defaults match the previous hardcoded
  // values (2 and 14) so existing behaviour is unchanged until an admin
  // customises their company.
  await runStep("addCompaniesThresholdSettings", () =>
    runOnce("add_companies_threshold_settings", () => applyAddCompaniesThresholdSettings()),
  );

}

// One-time opt-out for the automatic 2-day follow-up email (see
// sendAutoLeadFollowUps in routes/leads.ts). Per the owner's decision,
// only unsigned leads created within the last 30 days should receive the
// first automatic sweep; anything older is stamped as "already handled"
// so the cron never emails a months-old lead. Runs once per DB, and MUST
// complete before the scheduler starts — otherwise a deploy shortly
// before 10:00 ET could let the sweep fire ahead of the suppression.
async function suppressAutoFollowUpForStaleLeads(): Promise<void> {
  await ensureStartupMigrationsTable();
  await runOnce("suppress_auto_follow_up_stale_leads", async () => {
    const res = await db.execute(sql`
      UPDATE leads
      SET last_reminder_sent_at = now()
      WHERE stage = 'new'
        AND superseded_by_lead_id IS NULL
        AND last_reminder_sent_at IS NULL
        AND created_at < now() - interval '30 days'
    `);
    console.log(`[Startup] suppressAutoFollowUpForStaleLeads: suppressed ${res.rowCount ?? 0} stale lead(s)`);
  });
}

// Pre-scheduler gate for the client payment-reminder feature. The unpaid-
// invoice sweep reads invoices.payment_reminder_sent_at and the company
// toggle, and relies on the historic-invoice suppression (invoices that
// already had an internal "unpaid" alert are stamped as reminded) — all
// created by runOnce migrations. Those normally run inside
// runStartupBackfills(), which is fire-and-forget AFTER the scheduler
// starts, so a deploy shortly before 07:00 ET could let the sweep query a
// missing column or mass-email historic overdue invoices before the
// suppression lands. Running the same runOnce names here (idempotent —
// the later backfill pass skips them) guarantees schema + suppression are
// in place before any sweep can fire.
async function ensurePaymentReminderMigrations(): Promise<void> {
  await ensureStartupMigrationsTable();
  await runOnce("add_invoices_payment_reminder_sent_at", () => applyAddInvoicesPaymentReminderSentAt());
  await runOnce("add_companies_reminder_emails_enabled", () => applyAddCompaniesPaymentReminderEmailEnabled());
}

// Pre-listen gate for companies.phone: the authenticated company-settings
// routes SELECT this column on every read, so on an existing database the
// DDL must land before the server accepts any traffic — not in the
// fire-and-forget backfill pass. Idempotent runOnce; the later
// runStartupBackfills() call with the same name skips it.
async function ensureCompaniesPhoneColumn(): Promise<void> {
  await ensureStartupMigrationsTable();
  await runOnce("add_companies_phone", () => applyAddCompaniesPhone());
  // companies.address is read by the certified-payroll company-settings
  // route and the WH-347 generation snapshot, so it needs the same
  // pre-listen guarantee.
  await runOnce("add_companies_address", () => applyAddCompaniesAddress());
  // companies.website is read by the same settings routes — apply pre-listen.
  await runOnce("add_companies_website", () => applyAddCompaniesWebsite());
}

// Pre-listen gate for the per-user credential schema (task #143): the
// login/register routes SELECT users.company_id, workers.password_hash and
// companies.admin_setup_code_hash on their very first request, so on an
// existing database this DDL must land before the server accepts any auth
// traffic. Idempotent runOnce; the later runStartupBackfills() call with the
// same name skips it.
async function ensurePerUserCredentialSchema(): Promise<void> {
  await ensureStartupMigrationsTable();
  await runOnce("apply_per_user_credentials", () => applyPerUserCredentialsMigration());
  await runOnce("apply_worker_setup_codes", () => applyWorkerSetupCodesMigration());
  // Forgot-password routes read password_reset_tokens on their first
  // request, so the table must exist before the listener binds.
  await runOnce("add_password_reset_tokens_table", () => applyAddPasswordResetTokensTable());
  // Teammate-invite routes read admin_invites on their first request, so
  // this table too must exist before the listener binds.
  await runOnce("add_admin_invites_table", () => applyAddAdminInvitesTable());
  // The login rate limiter persists failure counts / lockouts in
  // login_rate_limits and reads it on every login attempt, so the table
  // must exist before any auth traffic is served.
  await runOnce("add_login_rate_limits_table", () => applyAddLoginRateLimitsTable());
}

// Pre-listen gate for marketing_items.error_code: the Marketing routes
// SELECT * from marketing_items on every campaign list/approve/retry, so on
// an existing database this DDL must land before the server accepts any
// traffic — not in the fire-and-forget backfill pass. Idempotent runOnce;
// the later runStartupBackfills() call with the same name skips it.
// Pre-listen gate for the time-clock schema: the worker portal's clock
// routes and the admin Timesheets page SELECT time_entries on their very
// first request, so on an existing database this DDL must land before the
// server accepts traffic. Idempotent runOnce; the later backfill pass with
// the same name skips it.
async function ensureTimeTrackingTables(): Promise<void> {
  await ensureStartupMigrationsTable();
  await runOnce("add_time_tracking_tables", () => applyAddTimeTrackingTables());
}

// Pre-listen gate for the certified-payroll schema: every jobs read SELECTs
// the new certified_payroll_enabled/cp_* columns via the drizzle schema, so
// on an existing database this DDL must land before the server accepts
// traffic. Idempotent runOnce; the later backfill pass skips it.
async function ensureCertifiedPayrollTables(): Promise<void> {
  await ensureStartupMigrationsTable();
  await runOnce("add_certified_payroll_tables", () => applyAddCertifiedPayrollTables());
  // Added after the base migration shipped; separate runOnce so existing
  // databases pick up the WH-347 identifying-number column.
  await runOnce("add_workers_ssn_last_four", () => applyAddWorkersSsnLastFour());
  // Blocking-warning acknowledgment stamps: the reports list SELECTs these
  // columns, so on an existing database they must land before listen.
  await runOnce("add_certified_payroll_warning_ack", () => applyAddCertifiedPayrollWarningAck());
}

async function ensureMarketingErrorCodeColumn(): Promise<void> {
  await ensureStartupMigrationsTable();
  // On a fresh database the marketing tables don't exist yet, so establish
  // them first (their CREATE TABLE now includes error_code); on an existing
  // database that runOnce is already recorded and skips, and the ALTER adds
  // the column. Both are idempotent and re-skipped by the later backfill pass.
  await runOnce("add_marketing_tables", () => applyAddMarketingTables());
  await runOnce("add_marketing_items_error_code", () => applyAddMarketingItemsErrorCode());
}

// Replaces the 4-digit worker PIN with one-time, high-entropy setup codes.
// Existing workers who never set a password lose the PIN path; the admin
// issues them a fresh setup code from the Workers screen (credential reset).
async function applyWorkerSetupCodesMigration(): Promise<void> {
  await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS setup_code_hash text`);
  await db.execute(sql`ALTER TABLE workers DROP COLUMN IF EXISTS pin_hash`);
}

async function startServer(): Promise<void> {
  // Hard prerequisite: never bind the listener until the phone DDL has
  // applied — otherwise settings routes would immediately SELECT a missing
  // column. Retry a few times (transient DB unavailability at boot), then
  // fail startup so the supervisor restarts us and tries again.
  const MIGRATION_ATTEMPTS = 5;
  for (let attempt = 1; ; attempt++) {
    try {
      await ensureCompaniesPhoneColumn();
      // The settings routes also select the payment-reminder columns, so
      // apply that schema pre-listen too (idempotent; the post-listen
      // scheduler gate re-checks it and becomes a no-op).
      await ensurePaymentReminderMigrations();
      // Auth routes need the per-user credential schema from the very first
      // request — fail closed rather than serving broken logins.
      await ensurePerUserCredentialSchema();
      await ensureCustomerTermsSnapshot();
      // Marketing routes SELECT marketing_items.error_code on every read,
      // so that DDL must also land before traffic is served.
      await ensureMarketingErrorCodeColumn();
      // Time-clock tables must exist before any worker taps Clock In or an
      // admin opens Timesheets.
      await ensureTimeTrackingTables();
      // Certified-payroll columns are read by every jobs SELECT, so their
      // DDL must land before traffic is served.
      await ensureCertifiedPayrollTables();
      // The intake form, client page and setup checklist read these tables.
      await ensureStartupMigrationsTable();
      await runOnce("add_project_manager_tables", () => applyAddProjectManagerTables());
      await runOnce("add_crew_visits_and_quickbooks", () => applyAddCrewVisitsAndQuickBooks());
      // Every-boot production drift repair: the orphaned PIN trigger 500s
      // ALL companies UPDATEs (settings saves, marketing stamps, company
      // creation), so it must be gone — and admin setup codes recovered —
      // before any traffic or scheduler sweep runs. Idempotent no-op on a
      // healthy database.
      await repairCompaniesPinTriggerDrift();
      // Env-gated: recreates admin login accounts that exist only in the dev
      // database (accounts never transfer on publish). No-op without the var.
      await ensureRecoveredAdminAccounts();
      break;
    } catch (err) {
      console.error(`[Startup] ensureCompaniesPhoneColumn failed (attempt ${attempt}/${MIGRATION_ATTEMPTS}):`, err);
      if (attempt >= MIGRATION_ATTEMPTS) {
        console.error("[Startup] Required migration could not be applied — refusing to start.");
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  app.listen(port, async () => {
  console.log(`Server listening on port ${port}`);
  // Gate the scheduler on the stale-lead suppression so the first
  // follow-up sweep can never race ahead of it. If suppression fails we
  // still start the scheduler (runOnce leaves it unmarked, so it retries
  // on the next boot), but log loudly.
  try {
    await suppressAutoFollowUpForStaleLeads();
  } catch (err) {
    console.error("[Startup] suppressAutoFollowUpForStaleLeads failed (will retry next boot):", err);
  }
  // Same gate for the payment-reminder schema + historic suppression: the
  // unpaid-invoice sweep must never run before these have applied. If they
  // fail, do NOT start the scheduler blind — a scheduler start without the
  // suppression could email every historic overdue client. Retry next boot.
  try {
    await ensurePaymentReminderMigrations();
  } catch (err) {
    console.error("[Startup] ensurePaymentReminderMigrations failed — scheduler NOT started (will retry next boot):", err);
    runStartupBackfills().catch(e => console.error("[Startup] Unexpected runner failure:", e));
    return;
  }
  startScheduler();
  runStartupBackfills().catch(err => console.error("[Startup] Unexpected runner failure:", err));
  });
}

startServer().catch(err => console.error("[Startup] startServer failed:", err));

// Every-boot repair for production drift from the per-user credentials
// rollout. The publish schema sync removed/renamed the plaintext PIN columns
// (employee_pin ended up renamed to payment_reminder_email_enabled as TEXT,
// still holding old PIN strings) BEFORE applyPerUserCredentialsMigration ever
// ran there, so its column-gated cleanup was skipped: the orphaned
// trg_pin_cross_column_unique trigger kept referencing the dropped admin_pin
// column and made every UPDATE on companies fail with a 500 (all
// company-settings saves broken). Idempotent; a healthy database performs no
// DDL beyond the two IF EXISTS drops.
async function repairCompaniesPinTriggerDrift(): Promise<void> {
  await db.execute(sql`DROP TRIGGER IF EXISTS trg_pin_cross_column_unique ON companies`);
  await db.execute(sql`DROP FUNCTION IF EXISTS check_pin_cross_column_uniqueness()`);

  // The mis-renamed TEXT column (old SQL name payment_reminder_email_enabled)
  // is the old companies.admin_pin — it sits at admin_pin's original ordinal
  // and holds 4–6 digit PINs. The publish rename also prevented the
  // per-user-credentials migration from re-hashing those PINs into
  // admin_setup_code_hash, leaving it NULL — which blocks admin account
  // registration entirely. Recover the PINs into setup codes while the legacy
  // column still exists (the publish schema sync drops it).
  // BOTH earlier SQL names can hold the mis-renamed PIN text: the first
  // publish renamed admin_pin → payment_reminder_email_enabled, and a later
  // publish's rename mapping moved it again to payment_reminder_emails_enabled.
  const legacyCol = await db.execute(sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'companies'
      AND column_name IN ('payment_reminder_email_enabled', 'payment_reminder_emails_enabled')
      AND data_type <> 'boolean'
    LIMIT 1
  `);
  const legacyName = (legacyCol.rows?.[0] as { column_name?: string } | undefined)?.column_name;
  if (legacyName) {
    // Identifier comes from the fixed IN-list above, never user input.
    const col = sql.raw(`"${legacyName}"`);
    const pinRows = await db.execute(sql`
      SELECT id, ${col}::text AS pin FROM companies
      WHERE admin_setup_code_hash IS NULL
        AND ${col}::text ~ '^[0-9]{4,8}$'
    `);
    for (const row of (pinRows.rows ?? []) as { id: number; pin: string }[]) {
      await db.execute(sql`
        UPDATE companies SET admin_setup_code_hash = ${hashPassword(row.pin)}
        WHERE id = ${row.id} AND admin_setup_code_hash IS NULL
      `);
      console.log(`[Migration] Recovered admin setup code for company ${row.id} from mis-renamed PIN column`);
    }
  }

  // Fallback in case the legacy column was already dropped (the publish
  // schema sync removes it before the new app boots): setup-code verifier
  // hashes supplied via the ADMIN_SETUP_CODE_RECOVERY_HASHES environment
  // variable — a JSON object mapping trimmed company name to a
  // `scrypt:<salt>:<hash>` verifier. Kept out of source on purpose; applied
  // only where the setup code is still missing. Remove the variable once
  // recovery has run.
  const recoveryJson = process.env.ADMIN_SETUP_CODE_RECOVERY_HASHES;
  if (recoveryJson) {
    let recovery: Record<string, string>;
    try {
      recovery = JSON.parse(recoveryJson);
    } catch {
      console.error("[Migration] ADMIN_SETUP_CODE_RECOVERY_HASHES is not valid JSON — skipping setup-code recovery fallback");
      return;
    }
    for (const [name, hash] of Object.entries(recovery)) {
      if (typeof hash !== "string" || !hash.startsWith("scrypt:")) continue;
      const updated = await db.execute(sql`
        UPDATE companies SET admin_setup_code_hash = ${hash}
        WHERE trim(name) = ${name} AND admin_setup_code_hash IS NULL
        RETURNING id
      `);
      for (const row of (updated.rows ?? []) as { id: number }[]) {
        console.log(`[Migration] Restored admin setup code for company ${row.id} (${name}) from recovery env`);
      }
    }
  }
}

// Every-boot production repair: admin login accounts live in the database and
// database rows never transfer on publish, so an account created in the dev
// workspace does not exist in production. The ADMIN_ACCOUNT_RECOVERY env var
// (production only) holds a JSON array of
// { email, companyName, passwordHash } entries where passwordHash is a
// scrypt:<salt>:<hash> verifier — never a plaintext password. For each entry:
// insert the user if the email is missing, or, when the existing row has no
// company yet (company_id IS NULL — a pre-migration stub that cannot log in),
// attach the company and set the password verifier. Rows that already have a
// company are never touched, so the repair cannot clobber a live account.
// Remove the variable once the login works in production.
async function ensureRecoveredAdminAccounts(): Promise<void> {
  const raw = process.env.ADMIN_ACCOUNT_RECOVERY;
  if (!raw) return;
  let entries: { email?: string; companyName?: string; passwordHash?: string }[];
  try {
    entries = JSON.parse(raw);
  } catch {
    console.error("[Migration] ADMIN_ACCOUNT_RECOVERY is not valid JSON — skipping admin account recovery");
    return;
  }
  if (!Array.isArray(entries)) return;
  for (const e of entries) {
    if (!e?.email || !e?.companyName || typeof e.passwordHash !== "string" || !e.passwordHash.startsWith("scrypt:")) continue;
    const email = e.email.trim().toLowerCase();
    const company = await db.execute(sql`
      SELECT id FROM companies WHERE trim(name) = ${e.companyName} LIMIT 1
    `);
    const companyId = (company.rows?.[0] as { id?: number } | undefined)?.id;
    if (companyId == null) {
      console.error(`[Migration] ADMIN_ACCOUNT_RECOVERY: company "${e.companyName}" not found — skipping ${email}`);
      continue;
    }
    const existing = await db.execute(sql`
      SELECT id, company_id FROM users WHERE lower(email) = ${email} LIMIT 1
    `);
    const row = existing.rows?.[0] as { id: string; company_id: number | null } | undefined;
    if (!row) {
      await db.execute(sql`
        INSERT INTO users (email, password_hash, company_id, email_verified)
        VALUES (${email}, ${e.passwordHash}, ${companyId}, true)
      `);
      console.log(`[Migration] Created recovered admin account ${email} for company ${companyId}`);
    } else if (row.company_id == null) {
      await db.execute(sql`
        UPDATE users SET password_hash = ${e.passwordHash}, company_id = ${companyId}
        WHERE id = ${row.id} AND company_id IS NULL
      `);
      console.log(`[Migration] Attached recovered admin account ${email} to company ${companyId}`);
    }
  }
}

async function applyPerUserCredentialsMigration(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS users (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      email varchar UNIQUE,
      password_hash varchar,
      email_verified boolean NOT NULL DEFAULT false,
      email_verify_token varchar,
      reset_token varchar,
      reset_token_expiry timestamptz,
      first_name varchar,
      last_name varchar,
      profile_image_url varchar,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS company_id integer REFERENCES companies(id)`);
  await db.execute(sql`ALTER TABLE workers ADD COLUMN IF NOT EXISTS password_hash text`);
  await db.execute(sql`ALTER TABLE companies ADD COLUMN IF NOT EXISTS admin_setup_code_hash text`);

  // Re-hash any remaining plaintext admin PINs into setup codes, then
  // drop the plaintext columns and the trigger that referenced them.
  const colCheck = await db.execute(sql`
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'companies' AND column_name = 'admin_pin'
  `);
  if ((colCheck.rows ?? []).length > 0) {
    const rows = await db.execute(sql`
      SELECT id, admin_pin FROM companies
      WHERE admin_pin IS NOT NULL AND admin_setup_code_hash IS NULL
    `);
    for (const row of rows.rows as { id: number; admin_pin: string }[]) {
      await db.execute(sql`UPDATE companies SET admin_setup_code_hash = ${hashPassword(row.admin_pin)} WHERE id = ${row.id}`);
    }
    await db.execute(sql`DROP TRIGGER IF EXISTS trg_pin_cross_column_unique ON companies`);
    await db.execute(sql`DROP FUNCTION IF EXISTS check_pin_cross_column_uniqueness()`);
    await db.execute(sql`ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_admin_pin_unique`);
    await db.execute(sql`ALTER TABLE companies DROP COLUMN IF EXISTS admin_pin`);
    await db.execute(sql`ALTER TABLE companies DROP COLUMN IF EXISTS employee_pin`);
    console.log(`[Migration] Converted ${rows.rows?.length ?? 0} admin PIN(s) to hashed setup codes and dropped the plaintext PIN columns`);
  }
}
