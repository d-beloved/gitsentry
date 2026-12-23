-- Records which merged changes a written news draft came from, so its claims can be checked.
-- Safe to run more than once. Needs 019. Run before using "Write from recent changes" in admin.

ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS sources JSONB;
