-- Task: per-company insurance document storage
-- Adds four nullable columns so each tenant can attach copies of their
-- general liability and workers' comp insurance for record purposes.
-- Idempotent so it can be re-run against environments that already went
-- through the startup migration (`add_companies_insurance_docs`).

ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "general_liability_doc_path" text;
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "general_liability_doc_name" text;
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "workers_comp_doc_path" text;
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "workers_comp_doc_name" text;
