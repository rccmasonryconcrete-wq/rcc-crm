-- Fix RCC estimate-number race condition (task #78).
--
-- Two pieces:
--   1. A per-company counter table that the application uses to allocate
--      the next estimate_number atomically.
--   2. A unique constraint on (company_id, estimate_number) as the
--      database-level safety net.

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
