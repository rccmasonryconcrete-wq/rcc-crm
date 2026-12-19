import { pool } from "@workspace/db";

/**
 * Inlined raw-SQL migrations that historically lived under `lib/db/*.sql` and
 * were applied by hand. They are wrapped in `runOnce(...)` from `index.ts` so
 * any environment whose database has drifted from the Drizzle schema heals
 * itself on the next boot. Each block is idempotent (`IF NOT EXISTS`, `DO $$`
 * guards) but `runOnce` still records execution in `startup_migrations` to
 * skip repeated work.
 *
 * SQL is executed through `pool.query` (the pg driver's simple-query protocol)
 * because these scripts contain multiple statements and `DO $$ ... $$` blocks
 * which Drizzle's extended-protocol `db.execute` cannot run in one call.
 */

const COMPANIES_SQL = `
CREATE TABLE IF NOT EXISTS "companies" (
  "id" serial PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "admin_pin" text NOT NULL,
  "employee_pin" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'companies_admin_pin_unique'
  ) THEN
    ALTER TABLE companies ADD CONSTRAINT companies_admin_pin_unique UNIQUE (admin_pin);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'companies_employee_pin_unique'
  ) THEN
    ALTER TABLE companies ADD CONSTRAINT companies_employee_pin_unique UNIQUE (employee_pin);
  END IF;
END $$;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'clients', 'leads', 'jobs', 'estimates', 'invoices', 'schedule',
      'workers', 'job_expenses', 'job_photos', 'job_documents',
      'lead_contracts', 'deposit_allocations', 'materials',
      'pl_reports', 'balance_sheets', 'employee_applications',
      'signing_tokens', 'request_tokens'
    ])
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = tbl AND column_name = 'company_id'
    ) THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN company_id integer', tbl);
    END IF;
  END LOOP;
END $$;

UPDATE clients SET company_id = 1 WHERE company_id IS NULL;
UPDATE leads SET company_id = 1 WHERE company_id IS NULL;
UPDATE jobs SET company_id = 1 WHERE company_id IS NULL;
UPDATE estimates SET company_id = 1 WHERE company_id IS NULL;
UPDATE invoices SET company_id = 1 WHERE company_id IS NULL;
UPDATE schedule SET company_id = 1 WHERE company_id IS NULL;
UPDATE workers SET company_id = 1 WHERE company_id IS NULL;
UPDATE job_expenses SET company_id = 1 WHERE company_id IS NULL;
UPDATE job_photos SET company_id = 1 WHERE company_id IS NULL;
UPDATE job_documents SET company_id = 1 WHERE company_id IS NULL;
UPDATE lead_contracts SET company_id = 1 WHERE company_id IS NULL;
UPDATE deposit_allocations SET company_id = 1 WHERE company_id IS NULL;
UPDATE materials SET company_id = 1 WHERE company_id IS NULL;
UPDATE pl_reports SET company_id = 1 WHERE company_id IS NULL;
UPDATE balance_sheets SET company_id = 1 WHERE company_id IS NULL;
UPDATE employee_applications SET company_id = 1 WHERE company_id IS NULL;
UPDATE signing_tokens SET company_id = 1 WHERE company_id IS NULL;
UPDATE request_tokens SET company_id = 1 WHERE company_id IS NULL;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'clients', 'leads', 'jobs', 'estimates', 'invoices', 'schedule',
      'workers', 'job_expenses', 'job_photos', 'job_documents',
      'lead_contracts', 'deposit_allocations', 'materials',
      'pl_reports', 'balance_sheets', 'employee_applications',
      'signing_tokens', 'request_tokens'
    ])
  LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN company_id SET NOT NULL', tbl);
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.table_constraints
      WHERE constraint_name = tbl || '_company_id_companies_id_fk'
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (company_id) REFERENCES companies(id)',
        tbl, tbl || '_company_id_companies_id_fk'
      );
    END IF;
  END LOOP;
END $$;

ALTER TABLE pl_reports DROP CONSTRAINT IF EXISTS pl_reports_period_unique;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'pl_reports_company_period_unique'
  ) THEN
    ALTER TABLE pl_reports ADD CONSTRAINT pl_reports_company_period_unique UNIQUE (company_id, period);
  END IF;
END $$;

ALTER TABLE balance_sheets DROP CONSTRAINT IF EXISTS balance_sheets_period_unique;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'balance_sheets_company_period_unique'
  ) THEN
    ALTER TABLE balance_sheets ADD CONSTRAINT balance_sheets_company_period_unique UNIQUE (company_id, period);
  END IF;
END $$;

DROP INDEX IF EXISTS schedule_unique_estimate_date_idx;
CREATE UNIQUE INDEX IF NOT EXISTS schedule_unique_estimate_date_company_idx
  ON schedule (company_id, date) WHERE type = 'estimate_request';

CREATE OR REPLACE FUNCTION check_pin_cross_column_uniqueness()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM companies WHERE id != NEW.id AND admin_pin = NEW.admin_pin
  ) THEN
    RAISE EXCEPTION 'PIN already in use by another company';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_pin_cross_column_unique ON companies;
CREATE TRIGGER trg_pin_cross_column_unique
BEFORE INSERT OR UPDATE ON companies
FOR EACH ROW EXECUTE FUNCTION check_pin_cross_column_uniqueness();
`;

// Removes the legacy shared employee PIN. Drops the cross-column trigger,
// drops the unique constraint, makes the column nullable, and clears any
// existing values so the leaked shared PIN (e.g. RCC's "2580") stops
// working everywhere on next boot.
const REMOVE_SHARED_EMPLOYEE_PIN_SQL = `
DROP TRIGGER IF EXISTS trg_pin_cross_column_unique ON companies;

CREATE OR REPLACE FUNCTION check_pin_cross_column_uniqueness()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM companies WHERE id != NEW.id AND admin_pin = NEW.admin_pin
  ) THEN
    RAISE EXCEPTION 'PIN already in use by another company';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_pin_cross_column_unique
BEFORE INSERT OR UPDATE ON companies
FOR EACH ROW EXECUTE FUNCTION check_pin_cross_column_uniqueness();

ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_employee_pin_unique;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'companies' AND column_name = 'employee_pin'
  ) THEN
    EXECUTE 'ALTER TABLE companies ALTER COLUMN employee_pin DROP NOT NULL';
    EXECUTE 'UPDATE companies SET employee_pin = NULL WHERE employee_pin IS NOT NULL';
  END IF;
END $$;
`;

const ESTIMATE_COUNTERS_SQL = `
CREATE TABLE IF NOT EXISTS "estimate_counters" (
  "company_id" integer PRIMARY KEY NOT NULL REFERENCES companies(id),
  "val" integer NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'estimates_company_estimate_number_unique'
  ) THEN
    ALTER TABLE estimates
      ADD CONSTRAINT estimates_company_estimate_number_unique
      UNIQUE (company_id, estimate_number);
  END IF;
END $$;
`;

const INVOICE_COUNTERS_SQL = `
CREATE TABLE IF NOT EXISTS "invoice_counters" (
  "company_id" integer PRIMARY KEY NOT NULL REFERENCES companies(id),
  "val" integer NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'invoices_company_invoice_number_unique'
  ) THEN
    ALTER TABLE invoices
      ADD CONSTRAINT invoices_company_invoice_number_unique
      UNIQUE (company_id, invoice_number);
  END IF;
END $$;
`;

export async function applyAddLeadsLastReminderSentAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_reminder_sent_at timestamp`,
  );
}

export async function applyAddLeadsAutoFollowUpSentAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS auto_follow_up_sent_at timestamp`,
  );
  // Historic rows: we can't tell whether an existing last_reminder_sent_at
  // came from the automatic sweep or a manual send. Treat them all as
  // already-nudged so switching gates doesn't re-email old customers.
  await pool.query(
    `UPDATE leads SET auto_follow_up_sent_at = last_reminder_sent_at
     WHERE auto_follow_up_sent_at IS NULL AND last_reminder_sent_at IS NOT NULL`,
  );
}

export async function applyAddJobsAutoReminderSentAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS auto_reminder_sent_at timestamp`,
  );
}

// Scheduled-leads prep checklist stamps: when the sub pay sheet was emailed
// to the assigned contractor and when the client was emailed the schedule
// update. Both NULL for existing rows (nothing was ever sent under the old
// UI, so nothing should show as done retroactively).
export async function applyAddJobsScheduledChecklist(): Promise<void> {
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS sub_pay_sheet_shared_at timestamp`,
  );
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS client_schedule_notified_at timestamp`,
  );
}

export async function applyAddJobsInProgressChecklist(): Promise<void> {
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS arrival_time text`,
  );
}

// In-progress checklist: when the client was emailed the crew's arrival
// time (POST /jobs/:id/notify-client-arrival). NULL for existing rows —
// nothing was ever sent under the old UI, so nothing shows as done
// retroactively.
export async function applyAddJobsArrivalNotifiedAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS arrival_notified_at timestamp`,
  );
}

export async function applyAddJobsDepositEmailSentAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS deposit_email_sent_at timestamp`,
  );
  // Historic rows: jobs that already have a deposit link were handled under
  // the old flow (confirmation email at signing time). Mark them as sent so
  // the new deposit-entry email can never retroactively blast old customers
  // when someone edits an existing link.
  await pool.query(
    `UPDATE jobs SET deposit_email_sent_at = now()
     WHERE deposit_email_sent_at IS NULL
       AND deposit_link IS NOT NULL AND btrim(deposit_link) <> ''`,
  );
}

export async function applyAddCompaniesPhone(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS phone text`,
  );
}

// Company mailing address for the WH-347 certified payroll header.
export async function applyAddCompaniesAddress(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS address text`,
  );
}

// Per-company public website shown on quotes, invoices, and PDFs.
// Non-RCC companies get null when blank; RCC falls back to its historical
// hardcoded value so existing output is unchanged until the owner edits it.
export async function applyAddCompaniesWebsite(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS website text`,
  );
}
export async function applyAddSigningTokensReminderSentAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE signing_tokens ADD COLUMN IF NOT EXISTS reminder_sent_at timestamp`,
  );
}

export async function applyAddNotificationsReadAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS read_at timestamp`,
  );
}

// Adds an optional `worker_id` pointer + supporting index to notifications.
// When set, the row targets a specific crew member ("you were assigned to
// RCC #123") instead of the company-wide admin feed. NULL workerId keeps
// the legacy admin-only semantics so existing rows behave as before.
// See task #262.
export async function applyAddNotificationsWorkerId(): Promise<void> {
  await pool.query(`
    ALTER TABLE notifications
      ADD COLUMN IF NOT EXISTS worker_id integer REFERENCES workers(id) ON DELETE CASCADE;
    CREATE INDEX IF NOT EXISTS notifications_worker_created_idx
      ON notifications (worker_id, created_at DESC);
  `);
}

// Adds a nullable `completed_at` column to notifications. Set when the office
// checks off a task-style notification (e.g. "contractor payout due") via the
// dedicated checkmark. Independent of `read_at` so opening the notification
// doesn't auto-complete it.
export async function applyAddNotificationsCompletedAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS completed_at timestamp`,
  );
}

// Internal worker marketplace requests. The partial unique index is the
// database backstop for duplicate-clicks and concurrent submissions: denied
// requests remain as history, while only one pending request can exist for a
// worker + job at a time.
export async function applyAddJobRequestsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS job_requests (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id),
      job_id integer NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      worker_id integer NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      pricing_choice text NOT NULL,
      own_bid_amount numeric(12, 2),
      status text NOT NULL DEFAULT 'pending',
      decided_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT job_requests_pricing_choice_check
        CHECK (pricing_choice IN ('company_pricing', 'own_bid')),
      CONSTRAINT job_requests_status_check
        CHECK (status IN ('pending', 'accepted', 'denied')),
      CONSTRAINT job_requests_bid_choice_check
        CHECK (
          (pricing_choice = 'company_pricing' AND own_bid_amount IS NULL)
          OR (pricing_choice = 'own_bid' AND own_bid_amount IS NOT NULL AND own_bid_amount > 0)
        )
    );
    CREATE INDEX IF NOT EXISTS job_requests_company_status_created_idx
      ON job_requests (company_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS job_requests_worker_created_idx
      ON job_requests (worker_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS job_requests_job_status_idx
      ON job_requests (job_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS job_requests_pending_worker_job_unique
      ON job_requests (company_id, job_id, worker_id)
      WHERE status = 'pending';
  `);
}

export async function applyAddJobsPermitCompletedAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS permit_completed_at timestamp`,
  );
}

// Adds a nullable `site_visit_date` column to estimates. Stored as a plain
// `yyyy-MM-dd` string (matching schedule.date) so an admin can book a
// walk-through on a draft. Setting it auto-creates a linked `site_visit`
// calendar entry. Without this column, /estimates routes 500 on old DBs.
export async function applyAddEstimatesSiteVisitDate(): Promise<void> {
  await pool.query(
    `ALTER TABLE estimates ADD COLUMN IF NOT EXISTS site_visit_date text`,
  );
}

// Adds nullable `site_visit_time` / `site_visit_crew` columns to estimates.
// These ride along with `site_visit_date` and are mirrored onto the linked
// `site_visit` schedule row so the calendar can show the walk-through time and
// assigned crew. Without these columns, the /estimates/:id/site-visit route
// 500s on old DBs once the code starts reading/writing them.
export async function applyAddEstimatesSiteVisitTimeCrew(): Promise<void> {
  await pool.query(
    `ALTER TABLE estimates ADD COLUMN IF NOT EXISTS site_visit_time text;
     ALTER TABLE estimates ADD COLUMN IF NOT EXISTS site_visit_crew text;`,
  );
}

// Adds a nullable `estimate_id` pointer to schedule rows plus a partial
// unique index guaranteeing one `site_visit` calendar entry per draft
// estimate. The estimate_id links a site-visit entry back to the draft so
// re-saving updates the same row instead of duplicating it.
export async function applyAddScheduleEstimateId(): Promise<void> {
  await pool.query(`
    ALTER TABLE schedule
      ADD COLUMN IF NOT EXISTS estimate_id integer REFERENCES estimates(id);
    CREATE UNIQUE INDEX IF NOT EXISTS schedule_unique_site_visit_estimate_idx
      ON schedule (company_id, estimate_id)
      WHERE type = 'site_visit';
  `);
}

// Adds a nullable `archived_at` column to jobs and leads. When an invoice is
// marked Paid, the linked job and its scheduled lead get archived_at set so
// they drop out of every active view (Scheduled Leads, Jobs, Calendar,
// Dashboard) and only remain accessible through the Paid invoice in the
// Invoices "Archived" folder. Soft-archive only — no rows or receipts are
// deleted; un-marking the invoice as paid clears archived_at again.
export async function applyAddArchivedAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS archived_at timestamp;
     ALTER TABLE leads ADD COLUMN IF NOT EXISTS archived_at timestamp;`,
  );
}

export async function applyAddCompaniesEmail(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS email text;
     ALTER TABLE companies ADD COLUMN IF NOT EXISTS email_display_name text;`,
  );
}

// Per-company controls for the automatic "your job is coming up" client
// reminder email. Enabled by default (preserves existing behaviour) with the
// original fixed 2-day lead time as the default.
export async function applyAddCompaniesAutoJobReminderSettings(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS auto_job_reminder_enabled boolean NOT NULL DEFAULT true;
     ALTER TABLE companies ADD COLUMN IF NOT EXISTS auto_job_reminder_lead_days integer NOT NULL DEFAULT 2;`,
  );
}

// Per-company "Where We Stand" dashboard thresholds:
//   awaiting_quote_days  — lead counts as "waiting on a quote" after N days (default 2)
//   overdue_invoice_days — invoice counts as overdue after N days
// The overdue_invoice_days column also drives the unpaid-invoice alert sweep.
// On first migration we backfill every existing company with the env-configured
// value (UNPAID_INVOICE_ALERT_DAYS, default 14) so deployments that previously
// relied on that env var don't silently revert to 14.
export async function applyAddCompaniesThresholdSettings(): Promise<void> {
  // Determine the effective global threshold before adding the column so
  // existing companies are seeded with their already-effective value.
  const rawEnvDays = Number(process.env.UNPAID_INVOICE_ALERT_DAYS);
  const envOverdueDays = Number.isInteger(rawEnvDays) && rawEnvDays > 0 ? rawEnvDays : 14;

  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS awaiting_quote_days integer NOT NULL DEFAULT 2;
     ALTER TABLE companies ADD COLUMN IF NOT EXISTS overdue_invoice_days integer NOT NULL DEFAULT 14;`,
  );
  // Backfill all companies so they start with the previously-effective
  // env-configured threshold. After this, each company's value is managed
  // independently through Settings and the env var is only a fallback for
  // edge cases (e.g. a company row missing from the companies table).
  if (envOverdueDays !== 14) {
    await pool.query(`UPDATE companies SET overdue_invoice_days = $1`, [envOverdueDays]);
  }
}

export async function applyAddCompaniesInsuranceDocs(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS general_liability_doc_path text;
     ALTER TABLE companies ADD COLUMN IF NOT EXISTS general_liability_doc_name text;
     ALTER TABLE companies ADD COLUMN IF NOT EXISTS workers_comp_doc_path text;
     ALTER TABLE companies ADD COLUMN IF NOT EXISTS workers_comp_doc_name text;`,
  );
}

// Per-company Google review link for the post-payment review email. NULL
// means "don't send a review email for this company". Backfills company 1
// (RCC) with the link that was previously hardcoded so its behaviour is
// unchanged.
export async function applyAddCompaniesGoogleReviewLink(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS google_review_link text`,
  );
  await pool.query(
    `UPDATE companies
       SET google_review_link = 'https://g.page/r/CcayVgk_T3OKEBM/review'
     WHERE id = 1 AND google_review_link IS NULL`,
  );
}

export async function applyAddCompaniesLogoUrl(): Promise<void> {
  await pool.query(
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS logo_url text;`,
  );
}

// Adds an optional `idempotency_key` column + partial unique index per
// (company_id, idempotency_key) to the three tables that the create-quote
// flow inserts into. The frontend generates a UUID once per form session
// and replays it on retries; this lets the backend recognise the second
// POST as a duplicate and return the previously-created row instead of
// inserting another one. See task #268.
export async function applyAddIdempotencyKeys(): Promise<void> {
  await pool.query(`
    ALTER TABLE clients ADD COLUMN IF NOT EXISTS idempotency_key text;
    ALTER TABLE estimates ADD COLUMN IF NOT EXISTS idempotency_key text;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS idempotency_key text;

    CREATE UNIQUE INDEX IF NOT EXISTS clients_company_idempotency_key_unique
      ON clients (company_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS estimates_company_idempotency_key_unique
      ON estimates (company_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS leads_company_idempotency_key_unique
      ON leads (company_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
  `);
}

// Creates the `job_deposits` table that backs the Job Folder payment tracker.
// Each row logs a deposit/payment received against a job (amount + date) with
// an optional note; the folder UI shows a running total. Add + delete only.
// Company-scoped and cascades when the parent job is removed.
export async function applyAddJobDepositsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "job_deposits" (
      "id" serial PRIMARY KEY NOT NULL,
      "company_id" integer NOT NULL REFERENCES companies(id),
      "job_id" integer NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      "amount" numeric(12, 2) NOT NULL,
      "received_date" text NOT NULL,
      "note" text,
      "created_at" timestamp NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS "job_deposits_company_job_idx"
      ON "job_deposits" ("company_id", "job_id");
  `);
}

// Adds the RTP (Ready To Proceed) checklist columns to jobs. The lead sits
// at stage="rtp" while the office works these boxes; once satisfied the job
// gets a startDate and the lead advances to "scheduled". `deposit_link` is a
// free-text payment link, `permit_app_submitted` is a manual checkbox, and
// the two *_override columns record an explicit manual divergence from the
// auto-tracked value (NULL = follow the auto value). See task #389.
export async function applyAddJobsRtpChecklistColumns(): Promise<void> {
  await pool.query(`
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS deposit_link text;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS permit_app_submitted boolean NOT NULL DEFAULT false;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS permit_approved_override boolean;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS deposit_paid_override boolean;
  `);
}

// Adds the `scope_details` text column to leads (the AI estimator's input)
// and creates the `lead_estimates` table that stores the Claude-generated
// material list + labor-hours estimate (one row per lead). Also adds
// `planned_hours` to lead_assignments so per-worker hours can seed payroll
// drafts, and a `status` column to payroll_runs so runs can be held as
// editable drafts before publishing. All idempotent for drifted DBs.
export async function applyAddAiEstimateSupport(): Promise<void> {
  await pool.query(`
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS scope_details text;

    ALTER TABLE lead_assignments ADD COLUMN IF NOT EXISTS planned_hours numeric(10, 2);

    ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'published';

    CREATE TABLE IF NOT EXISTS "lead_estimates" (
      "id" serial PRIMARY KEY NOT NULL,
      "company_id" integer NOT NULL REFERENCES companies(id),
      "lead_id" integer NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      "status" text NOT NULL DEFAULT 'needs_input',
      "scope_details" text,
      "questions" jsonb,
      "answers" jsonb,
      "materials" jsonb,
      "materials_budget" numeric(12, 2),
      "labor_hours" numeric(10, 2),
      "labor_breakdown" jsonb,
      "summary" text,
      "model" text,
      "generated_at" timestamp,
      "created_at" timestamp NOT NULL DEFAULT now(),
      "updated_at" timestamp NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS "lead_estimates_lead_unique"
      ON "lead_estimates" ("lead_id");
    CREATE INDEX IF NOT EXISTS "lead_estimates_company_idx"
      ON "lead_estimates" ("company_id");
  `);
}

// One-time repair for the "archive only after BOTH payments" rule change.
// Under the old rule, marking an invoice paid archived its job + scheduled
// lead(s) even if the contractor payout was still pending. Un-archive any
// job/lead whose linked invoice is paid but not contractor-paid-out, so
// those records return to the active views until the payout is toggled on.
// Guarded so a job/lead that ALSO has a fully-settled (paid + paid-out)
// invoice stays archived.
export async function applyUnarchivePendingContractorPayouts(): Promise<void> {
  await pool.query(`
    UPDATE jobs j
    SET archived_at = NULL, updated_at = now()
    WHERE j.archived_at IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM invoices i
        WHERE i.job_id = j.id AND i.company_id = j.company_id
          AND i.status = 'paid' AND i.contractor_paid_out = false
      )
      AND NOT EXISTS (
        SELECT 1 FROM invoices i
        WHERE i.job_id = j.id AND i.company_id = j.company_id
          AND i.status = 'paid' AND i.contractor_paid_out = true
      );

    UPDATE leads l
    SET archived_at = NULL, updated_at = now()
    WHERE l.archived_at IS NOT NULL
      AND l.stage = 'scheduled'
      AND EXISTS (
        SELECT 1 FROM invoices i
        WHERE i.client_id = l.converted_to_client_id AND i.company_id = l.company_id
          AND i.status = 'paid' AND i.contractor_paid_out = false
      )
      AND NOT EXISTS (
        SELECT 1 FROM invoices i
        WHERE i.client_id = l.converted_to_client_id AND i.company_id = l.company_id
          AND i.status = 'paid' AND i.contractor_paid_out = true
      );
  `);
}

// Adds the invoices.review_email_sent_at stamp for the post-payment Google
// review request email. Historic rows: invoices that are already paid were
// settled under the old flow — mark them as sent so deploying this feature
// can never retroactively email old customers when someone touches an
// already-paid invoice.
export async function applyAddInvoicesReviewEmailSentAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS review_email_sent_at timestamp`,
  );
  await pool.query(
    `UPDATE invoices SET review_email_sent_at = now()
     WHERE review_email_sent_at IS NULL AND status = 'paid'`,
  );
}

// Adds the invoices.payment_reminder_sent_at stamp for the automated
// overdue-payment reminder email sent to clients by the unpaid-invoice
// sweep. Historic rows: invoices that are ALREADY stale enough to have an
// internal "unpaid" alert were flagged under the old (no-client-email) flow —
// mark them as sent so deploying this feature never mass-emails every client
// with an old outstanding invoice on the first sweep. Fresh invoices that go
// stale after deploy get the reminder normally.
export async function applyAddInvoicesPaymentReminderSentAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_reminder_sent_at timestamp`,
  );
  await pool.query(
    `UPDATE invoices SET payment_reminder_sent_at = now()
     WHERE payment_reminder_sent_at IS NULL
       AND id IN (
         SELECT related_id FROM notifications
         WHERE type = 'invoice_unpaid_overdue' AND related_type = 'invoice'
       )`,
  );
}

// Per-company toggle for the automated overdue-invoice payment reminder
// email to clients. Defaults ON, matching the auto job reminder.
export async function applyAddCompaniesPaymentReminderEmailEnabled(): Promise<void> {
  await pool.query(
    // Note: the SQL name is reminder_emails_enabled. BOTH earlier names
    // (payment_reminder_email_enabled, then payment_reminder_emails_enabled)
    // were burned by production publishes that renamed the old admin_pin
    // TEXT column onto them, making an in-place type conversion impossible.
    // A fresh column name lets the publish schema sync do a clean add + drop
    // instead. If this name ever gets burned the same way, pick another new
    // name — never accept a rename mapping in the publish conflict UI.
    `ALTER TABLE companies ADD COLUMN IF NOT EXISTS reminder_emails_enabled boolean NOT NULL DEFAULT true`,
  );
}

// RTP urgency timers: track when a lead entered the "rtp" stage. Existing
// rtp leads are backfilled from updated_at (best available approximation of
// when they last changed stage) so the page doesn't instantly flag every
// old lead as brand-new green.
export async function applyAddLeadsRtpEnteredAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS rtp_entered_at timestamp`,
  );
  await pool.query(
    `UPDATE leads SET rtp_entered_at = updated_at
     WHERE rtp_entered_at IS NULL AND stage = 'rtp'`,
  );
}

export async function applyCompaniesMigration(): Promise<void> {
  await pool.query(COMPANIES_SQL);
}

export async function applyRemoveSharedEmployeePin(): Promise<void> {
  await pool.query(REMOVE_SHARED_EMPLOYEE_PIN_SQL);
}

export async function applyEstimateCountersMigration(): Promise<void> {
  await pool.query(ESTIMATE_COUNTERS_SQL);
}

export async function applyInvoiceCountersMigration(): Promise<void> {
  await pool.query(INVOICE_COUNTERS_SQL);
}

// Creates the `lead_assignments` join table that lets a scheduled lead be
// assigned to multiple workers, with exactly one marked as the primary
// (foreman). Backfills one row per existing lead with a non-null
// `assigned_worker_id`, marking that worker as the primary so legacy
// single-worker assignments transparently become single-row assignments
// Adds the invoices.contractor_paid_out flag: tracks whether the contractor
// who worked the job has been paid out, independently of the invoice's
// client-facing paid status.
export async function applyAddInvoicesContractorPaidOut(): Promise<void> {
  await pool.query(
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS contractor_paid_out boolean NOT NULL DEFAULT false`,
  );
}

// with is_primary = true.
export async function applyAddLeadAssignmentsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "lead_assignments" (
      "id" serial PRIMARY KEY NOT NULL,
      "company_id" integer NOT NULL REFERENCES companies(id),
      "lead_id" integer NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      "worker_id" integer NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      "is_primary" boolean NOT NULL DEFAULT false,
      "created_at" timestamp NOT NULL DEFAULT now(),
      "updated_at" timestamp NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS "lead_assignments_lead_worker_unique"
      ON "lead_assignments" ("lead_id", "worker_id");
    CREATE INDEX IF NOT EXISTS "lead_assignments_worker_idx"
      ON "lead_assignments" ("worker_id");
    CREATE INDEX IF NOT EXISTS "lead_assignments_lead_idx"
      ON "lead_assignments" ("lead_id");

    INSERT INTO "lead_assignments" ("company_id", "lead_id", "worker_id", "is_primary")
    SELECT l.company_id, l.id, l.assigned_worker_id, true
    FROM leads l
    WHERE l.assigned_worker_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM lead_assignments la
        WHERE la.lead_id = l.id AND la.worker_id = l.assigned_worker_id
      );
  `);
}

// Race-safety for campaign numbering: existing databases already ran
// add_marketing_tables, so the unique (company_id, campaign_number) index is
// applied via this separate runOnce migration too.
export async function applyAddMarketingCampaignNumberUnique(): Promise<void> {
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS marketing_campaigns_company_number_uidx
      ON marketing_campaigns (company_id, campaign_number);
  `);
}

// Reply tracking: the Outlook reply-poll sweep stamps replied_at on sent
// cold-email items when a message from the prospect's address arrives.
export async function applyAddMarketingItemsRepliedAt(): Promise<void> {
  await pool.query(
    `ALTER TABLE marketing_items ADD COLUMN IF NOT EXISTS replied_at timestamp`,
  );
}

// Campaign-history cap: one-time prune of existing databases down to the 5
// newest campaigns per company (items cascade via the campaign_id FK).
// Ongoing enforcement happens at campaign creation in routes/marketing.ts.
export async function applyPruneMarketingCampaignsCap(): Promise<void> {
  await pool.query(`
    DELETE FROM marketing_campaigns WHERE id IN (
      SELECT id FROM (
        SELECT id, row_number() OVER (
          PARTITION BY company_id ORDER BY campaign_number DESC
        ) AS rn
        FROM marketing_campaigns
      ) ranked
      WHERE ranked.rn > 5
    );
  `);
}

// Friendly provider-error guidance: stable machine code (e.g.
// "outlook_suspended") stored alongside the raw error_message so the
// frontend can translate known provider failures.
export async function applyAddMarketingItemsErrorCode(): Promise<void> {
  await pool.query(
    `ALTER TABLE marketing_items ADD COLUMN IF NOT EXISTS error_code text`,
  );
}

// Marketing tab: campaign runs, per-item approval state, prospect contact
// log (dedupe), encrypted social OAuth tokens, and the
// companies auto-run settings + angle rotation counters.
export async function applyAddMarketingTables(): Promise<void> {
  await pool.query(`
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS marketing_auto_run_enabled boolean NOT NULL DEFAULT false;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS marketing_auto_run_time text NOT NULL DEFAULT '07:00';
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS marketing_last_auto_run_date text;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS marketing_email_angle_idx integer NOT NULL DEFAULT 0;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS marketing_social_angle_idx integer NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS marketing_campaigns (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      campaign_number integer NOT NULL,
      run_date text NOT NULL,
      source text NOT NULL DEFAULT 'manual',
      drive_status text NOT NULL DEFAULT 'pending',
      drive_file_id text,
      drive_link text,
      drive_error text,
      email_angle text,
      social_angle text,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS marketing_campaigns_company_created_idx
      ON marketing_campaigns (company_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS marketing_campaigns_company_number_uidx
      ON marketing_campaigns (company_id, campaign_number);

    CREATE TABLE IF NOT EXISTS marketing_items (
      id serial PRIMARY KEY,
      campaign_id integer NOT NULL REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      kind text NOT NULL,
      platform text,
      prospect_company text,
      prospect_contact text,
      prospect_location text,
      prospect_email text,
      prospect_description text,
      low_confidence boolean NOT NULL DEFAULT false,
      angle text,
      subject text,
      content text NOT NULL,
      hashtags jsonb NOT NULL DEFAULT '[]',
      status text NOT NULL DEFAULT 'pending',
      error_message text,
      error_code text,
      decided_at timestamp,
      published_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS marketing_items_campaign_idx ON marketing_items (campaign_id);
    CREATE INDEX IF NOT EXISTS marketing_items_company_status_idx ON marketing_items (company_id, status);

    CREATE TABLE IF NOT EXISTS marketing_prospects (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      company_name text NOT NULL,
      normalized_name text NOT NULL,
      email text,
      contacted_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS marketing_prospects_company_name_idx
      ON marketing_prospects (company_id, normalized_name);

    CREATE TABLE IF NOT EXISTS marketing_tokens (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      platform text NOT NULL,
      encrypted_token text NOT NULL,
      meta jsonb NOT NULL DEFAULT '{}',
      account_label text,
      expires_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS marketing_tokens_company_platform_idx
      ON marketing_tokens (company_id, platform);
  `);
}

export async function applyAddPasswordResetTokensTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id serial PRIMARY KEY,
      token_hash text NOT NULL UNIQUE,
      account_type text NOT NULL,
      account_id text NOT NULL,
      email text NOT NULL,
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS password_reset_tokens_email_idx
      ON password_reset_tokens (email);
  `);
}

// Admin teammate invites: single-use, expiring, hashed tokens that let an
// existing admin grant a new personal admin login after the one-time company
// setup code has been consumed. Must exist before /auth/invites routes read it.
export async function applyAddAdminInvitesTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_invites (
      id serial PRIMARY KEY,
      company_id integer NOT NULL,
      email text NOT NULL,
      name text,
      token_hash text NOT NULL UNIQUE,
      invited_by_email text,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS admin_invites_company_idx
      ON admin_invites (company_id);
  `);
}

// Durable login rate-limit counters (lib/loginRateLimit.ts): failure
// counts + lockouts persist here so a restart or scale-out never resets
// brute-force protection. Must exist before login routes serve traffic.
export async function applyAddLoginRateLimitsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS login_rate_limits (
      key text PRIMARY KEY,
      failure_count integer NOT NULL DEFAULT 0,
      window_started_at timestamptz NOT NULL DEFAULT now(),
      locked_until timestamptz
    );
  `);
}

// Worker time clock + timesheets (task: worker time tracking). time_entries
// records every clock-in/out shift with unpaid break minutes;
// timesheet_approvals stamps admin approval per (worker, Eastern week).
// payroll_runs gains the timesheet-period pointer used when W2 hours are
// pre-filled from approved timesheets.
// Certified payroll (WH-347) support (task: Davis-Bacon reporting).
// - jobs gain the certified-payroll flag + project identity fields;
// - work_classifications stores the prevailing base wage + fringe rate per
//   (job, classification name);
// - workers gain a default work classification, time_entries an optional
//   per-shift override;
// - companies gain the Statement of Compliance fringe section (4a/4b/4c);
// - certified_payroll_reports stores each generated WH-347 snapshot with a
//   per-job sequential payroll number (number is kept when a week is
//   regenerated — the job+week row is unique).
export async function applyAddCertifiedPayrollTables(): Promise<void> {
  await pool.query(`
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS certified_payroll_enabled boolean NOT NULL DEFAULT false;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cp_project_name text;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cp_contract_number text;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cp_awarding_agency text;
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS default_work_classification text;
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS ssn_last_four text;
    ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS work_classification text;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS cp_fringe_paid_to_funds boolean NOT NULL DEFAULT false;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS cp_fringe_paid_in_cash boolean NOT NULL DEFAULT true;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS cp_fringe_exceptions text;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS cp_fringe_remarks text;
    CREATE TABLE IF NOT EXISTS work_classifications (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id),
      job_id integer NOT NULL REFERENCES jobs(id),
      name text NOT NULL,
      base_wage numeric(10, 2) NOT NULL,
      fringe_rate numeric(10, 2) NOT NULL DEFAULT 0,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS work_classifications_job_name_idx
      ON work_classifications (job_id, name);
    CREATE INDEX IF NOT EXISTS work_classifications_company_job_idx
      ON work_classifications (company_id, job_id);
    CREATE TABLE IF NOT EXISTS certified_payroll_reports (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id),
      job_id integer NOT NULL REFERENCES jobs(id),
      payroll_number integer NOT NULL,
      week_start date NOT NULL,
      week_ending date NOT NULL,
      data jsonb NOT NULL,
      warnings jsonb NOT NULL DEFAULT '[]',
      warnings_acknowledged_at timestamp,
      warnings_acknowledged_by text,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS certified_payroll_reports_job_week_idx
      ON certified_payroll_reports (company_id, job_id, week_start);
    CREATE UNIQUE INDEX IF NOT EXISTS certified_payroll_reports_job_number_idx
      ON certified_payroll_reports (company_id, job_id, payroll_number);
    CREATE INDEX IF NOT EXISTS certified_payroll_reports_company_job_idx
      ON certified_payroll_reports (company_id, job_id);
  `);
}

// Added after add_certified_payroll_tables already ran on existing DBs
// (WH-347 review: the form requires an individual identifying number).
// The same ALTER also lives in applyAddCertifiedPayrollTables for fresh DBs.
export async function applyAddWorkersSsnLastFour(): Promise<void> {
  await pool.query(`
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS ssn_last_four text;
    CREATE UNIQUE INDEX IF NOT EXISTS certified_payroll_reports_job_number_idx
      ON certified_payroll_reports (company_id, job_id, payroll_number);
  `);
}

export async function applyAddCertifiedPayrollWarningAck(): Promise<void> {
  await pool.query(`
    ALTER TABLE certified_payroll_reports ADD COLUMN IF NOT EXISTS warnings_acknowledged_at timestamp;
    ALTER TABLE certified_payroll_reports ADD COLUMN IF NOT EXISTS warnings_acknowledged_by text;
  `);
}
export async function applyAddTimeTrackingTables(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS time_entries (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id),
      worker_id integer NOT NULL REFERENCES workers(id),
      job_id integer NOT NULL REFERENCES jobs(id),
      clock_in_at timestamp NOT NULL,
      clock_out_at timestamp,
      break_minutes integer NOT NULL DEFAULT 0,
      break_started_at timestamp,
      status text NOT NULL DEFAULT 'open',
      flag_reason text,
      edited_by text,
      edit_note text,
      edited_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS time_entries_company_worker_in_idx
      ON time_entries (company_id, worker_id, clock_in_at);
    CREATE INDEX IF NOT EXISTS time_entries_company_in_idx
      ON time_entries (company_id, clock_in_at);
    -- Race-safe "one open entry per worker" guard: a second concurrent
    -- clock-in loses on this partial unique index instead of creating an
    -- overlapping open shift.
    CREATE UNIQUE INDEX IF NOT EXISTS time_entries_one_open_per_worker_idx
      ON time_entries (company_id, worker_id)
      WHERE status = 'open';
    CREATE TABLE IF NOT EXISTS timesheet_approvals (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id),
      worker_id integer NOT NULL REFERENCES workers(id),
      week_start date NOT NULL,
      approved_by text,
      approved_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS timesheet_approvals_company_worker_week_idx
      ON timesheet_approvals (company_id, worker_id, week_start);
    ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS timesheet_period_start date;
    ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS timesheet_period_end date;
  `);
}

// Subscription billing columns on companies. Every company that already
// exists when billing is introduced is marked billing_exempt (the original
// owner's company keeps using the CRM for free); companies created later
// default to not exempt and must start a subscription (14-day trial).
export async function applyAddCompaniesBilling(): Promise<void> {
  await pool.query(`
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS billing_exempt boolean NOT NULL DEFAULT false;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS stripe_customer_id text;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS subscription_status text;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS subscription_trial_ends_at timestamp;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS subscription_current_period_end timestamp;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS subscription_cancel_at_period_end boolean NOT NULL DEFAULT false;
    UPDATE companies SET billing_exempt = true;
    CREATE TABLE IF NOT EXISTS stripe_processed_events (
      stripe_event_id varchar(255) PRIMARY KEY,
      processed_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

// Setup checklist, personalization, connected Stripe accounts and the AI
// project manager. New tables only: no existing table is altered.
export async function applyAddProjectManagerTables(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS company_profiles (
      company_id integer PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      brand_color text,
      services jsonb NOT NULL DEFAULT '[]'::jsonb,
      service_area text,
      business_hours text,
      license_number text,
      intake_headline text,
      thank_you_message text,
      email_signature text,
      deposit_percent integer NOT NULL DEFAULT 25,
      setup_done jsonb NOT NULL DEFAULT '[]'::jsonb,
      setup_dismissed_at timestamp,
      test_email_sent_at timestamp,
      stripe_account_id text UNIQUE,
      stripe_charges_enabled boolean NOT NULL DEFAULT false,
      stripe_payouts_enabled boolean NOT NULL DEFAULT false,
      stripe_details_submitted boolean NOT NULL DEFAULT false,
      pm_enabled boolean NOT NULL DEFAULT false,
      pm_enabled_at timestamp,
      pm_reminder_days integer NOT NULL DEFAULT 3,
      pm_tone text NOT NULL DEFAULT 'friendly',
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS company_logos (
      company_id integer PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      content_type text NOT NULL,
      data_base64 text NOT NULL,
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS pm_projects (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      step text NOT NULL,
      step_since timestamp NOT NULL DEFAULT now(),
      reminders_sent integer NOT NULL DEFAULT 0,
      last_reminder_at timestamp,
      quiet boolean NOT NULL DEFAULT false,
      paused boolean NOT NULL DEFAULT false,
      created_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT pm_projects_company_client_unique UNIQUE (company_id, client_id)
    );
    CREATE TABLE IF NOT EXISTS pm_messages (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      role text NOT NULL,
      content text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS pm_messages_company_client_idx ON pm_messages (company_id, client_id, id);
    CREATE TABLE IF NOT EXISTS pm_questions (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      kind text NOT NULL,
      question text NOT NULL,
      status text NOT NULL DEFAULT 'open',
      answer text,
      overdue_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      answered_at timestamp
    );
    CREATE INDEX IF NOT EXISTS pm_questions_company_status_idx ON pm_questions (company_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS pm_questions_one_open_per_kind
      ON pm_questions (company_id, client_id, kind)
      WHERE status = 'open' AND kind <> 'client_question';
    CREATE TABLE IF NOT EXISTS pm_knowledge (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      topic text NOT NULL,
      content text NOT NULL,
      approved boolean NOT NULL DEFAULT false,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS pm_knowledge_company_idx ON pm_knowledge (company_id);
    CREATE TABLE IF NOT EXISTS pm_emails (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      client_id integer REFERENCES clients(id) ON DELETE CASCADE,
      dedupe_key text NOT NULL UNIQUE,
      kind text NOT NULL,
      subject text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS pm_emails_company_client_idx ON pm_emails (company_id, client_id);
    CREATE TABLE IF NOT EXISTS client_payments (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      client_id integer NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      kind text NOT NULL,
      job_id integer,
      invoice_id integer,
      milestone_index integer,
      amount_cents integer NOT NULL,
      stripe_session_id text NOT NULL UNIQUE,
      status text NOT NULL DEFAULT 'open',
      created_at timestamp NOT NULL DEFAULT now(),
      paid_at timestamp
    );
    CREATE INDEX IF NOT EXISTS client_payments_company_client_idx ON client_payments (company_id, client_id);
  `);
}

// Crew job folder (visits, notes, pictures) and the QuickBooks connection.
export async function applyAddCrewVisitsAndQuickBooks(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crew_visits (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      lead_id integer NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      worker_id integer NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      started_at timestamp NOT NULL DEFAULT now(),
      finished_at timestamp,
      outcome text,
      done_today text,
      needed text
    );
    CREATE INDEX IF NOT EXISTS crew_visits_lead_idx ON crew_visits (company_id, lead_id);
    CREATE UNIQUE INDEX IF NOT EXISTS crew_visits_one_open_idx ON crew_visits (lead_id, worker_id) WHERE finished_at IS NULL;
    CREATE TABLE IF NOT EXISTS crew_notes (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      lead_id integer NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      worker_id integer NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      content text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS crew_notes_lead_idx ON crew_notes (company_id, lead_id);
    CREATE TABLE IF NOT EXISTS job_pictures (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      client_id integer REFERENCES clients(id) ON DELETE CASCADE,
      lead_id integer REFERENCES leads(id) ON DELETE CASCADE,
      visit_id integer REFERENCES crew_visits(id) ON DELETE CASCADE,
      source text NOT NULL,
      phase text,
      data bytea NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS job_pictures_lead_idx ON job_pictures (company_id, lead_id);
    CREATE INDEX IF NOT EXISTS job_pictures_client_idx ON job_pictures (company_id, client_id);
    CREATE INDEX IF NOT EXISTS job_pictures_visit_idx ON job_pictures (visit_id);
    CREATE TABLE IF NOT EXISTS qbo_connections (
      company_id integer PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
      realm_id text,
      qbo_company_name text,
      access_token text,
      refresh_token text,
      access_expires_at timestamp,
      needs_reconnect boolean NOT NULL DEFAULT false,
      sync_from timestamp,
      item_id text,
      last_sync_at timestamp,
      oauth_state text,
      oauth_state_at timestamp
    );
    CREATE TABLE IF NOT EXISTS qbo_links (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      kind text NOT NULL,
      local_id integer NOT NULL,
      qbo_id text,
      content_hash text,
      paid_cents integer NOT NULL DEFAULT 0,
      error text,
      updated_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT qbo_links_company_kind_local_unique UNIQUE (company_id, kind, local_id)
    );
  `);
}
