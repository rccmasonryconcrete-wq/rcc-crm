-- Fix invoice-number race condition (task #107).
--
-- Two pieces:
--   1. A per-company counter table that the application uses to allocate
--      the next invoice_number atomically.
--   2. A unique constraint on (company_id, invoice_number) as the
--      database-level safety net.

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
