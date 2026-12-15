-- Add supersede-tracking columns to leads table.
-- See task #85: Stop multiple leads for the same client from cluttering the pipeline
ALTER TABLE leads ADD COLUMN IF NOT EXISTS superseded_by_lead_id integer REFERENCES leads(id) ON DELETE SET NULL;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS superseded_at timestamp;
CREATE INDEX IF NOT EXISTS leads_company_active_idx ON leads(company_id, superseded_by_lead_id);
