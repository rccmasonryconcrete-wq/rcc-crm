-- Add last_reminder_sent_at column to leads table for the 24h reminder cooldown
-- See task #67: Rate-limit POST /leads/send-reminder
ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_reminder_sent_at timestamp;
