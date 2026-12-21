-- Migration 012: keep repos removed from an installation for 30 days before purging, so a
-- re-install (e.g. after moving to a GitHub organization) re-links them. Idempotent.

ALTER TABLE repos ADD COLUMN IF NOT EXISTS purge_after TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_repos_purge_after ON repos(purge_after) WHERE purge_after IS NOT NULL;

-- Already-removed repos get a fresh 30-day notice period, not a retroactive one.
UPDATE repos
   SET purge_after = NOW() + INTERVAL '30 days'
 WHERE removed_at IS NOT NULL
   AND purge_after IS NULL;
