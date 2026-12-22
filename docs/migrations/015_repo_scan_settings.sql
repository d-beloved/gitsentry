-- Migration 015: per-repo scan settings chosen on the dashboard: which severities block a merge,
-- paths to ignore, and PRs to skip by target branch or label. NULL means the defaults. Idempotent.

ALTER TABLE repos ADD COLUMN IF NOT EXISTS scan_settings JSONB;
