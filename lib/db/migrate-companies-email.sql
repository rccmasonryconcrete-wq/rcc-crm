-- Task #223: per-company outgoing email identity
-- Adds nullable `email` + `email_display_name` columns to the companies table
-- so each tenant can configure its own Reply-To / From display name.
-- Idempotent so it can be re-run safely against environments that already
-- went through the startup migration (`add_companies_email`).

ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "email" text;
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "email_display_name" text;
