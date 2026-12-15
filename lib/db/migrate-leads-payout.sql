-- Add payout column to leads so admins can store a worker payout amount
-- explicitly from the scheduled-quote view. See task #258. When null, the
-- worker portal continues to compute payout as 60% of estimated_value.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS payout numeric(12, 2);
