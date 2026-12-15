-- Step 1: Create companies table
CREATE TABLE IF NOT EXISTS "companies" (
  "id" serial PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "admin_pin" text NOT NULL,
  "employee_pin" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

-- Step 1b: Add unique constraints on PINs to prevent collisions
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'companies_admin_pin_unique'
  ) THEN
    ALTER TABLE companies ADD CONSTRAINT companies_admin_pin_unique UNIQUE (admin_pin);
  END IF;
  -- companies_employee_pin_unique was removed in Task #161 along with the
  -- shared employee PIN. The startup migration drops it on existing DBs.
  NULL;
END $$;

-- Step 2: Seed companies. Original seed (with hardcoded PINs) was removed; seeding
-- is now handled at server startup by seedCompanies() in artifacts/api-server/src/index.ts,
-- which reads PINs from a gitignored companies.seed.json file.

-- Step 3: Add company_id columns (nullable first) to all data tables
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

-- Step 4: Backfill all existing rows to company_id = 1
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

-- Step 5: Make company_id NOT NULL and add FK constraints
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

-- Step 6: Drop old unique constraints and create new company-scoped ones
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

-- Step 7: Drop old schedule unique index and create company-scoped one
DROP INDEX IF EXISTS schedule_unique_estimate_date_idx;
CREATE UNIQUE INDEX IF NOT EXISTS schedule_unique_estimate_date_company_idx
  ON schedule (company_id, date) WHERE type = 'estimate_request';

-- Step 8: Admin PIN uniqueness trigger
-- The shared employee PIN was removed in Task #161, so the cross-column
-- check is now just an admin-PIN uniqueness guard layered on top of the
-- companies_admin_pin_unique constraint.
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
