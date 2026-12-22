-- Migration 014: which changes a completed scan has read, so the same change is not scanned and
-- charged twice, and which files of a large PR are still unread. Idempotent.
-- RLS with no policies: service role only.

CREATE TABLE IF NOT EXISTS scanned_changes (
  repo_id      UUID NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  fingerprint  TEXT NOT NULL,
  scan_id      UUID NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
  file_path    TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (repo_id, fingerprint, scan_id)
);

CREATE INDEX IF NOT EXISTS idx_scanned_changes_scan_id ON scanned_changes(scan_id);

ALTER TABLE scanned_changes ENABLE ROW LEVEL SECURITY;

ALTER TABLE scans ADD COLUMN IF NOT EXISTS unread_paths TEXT[];

-- Pushes answered from an earlier scan are not scans performed, so lifetime totals leave them out.
CREATE OR REPLACE FUNCTION get_org_lifetime_scans(p_org_ids UUID[])
RETURNS TABLE(org_id UUID, total BIGINT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT r.org_id, COUNT(s.id)::BIGINT AS total
    FROM repos r
    LEFT JOIN scans s
      ON s.repo_id = r.id
     AND (s.failure_reason IS NULL OR s.failure_reason NOT IN ('quota_exceeded', 'already_scanned'))
   WHERE r.org_id = ANY(p_org_ids)
   GROUP BY r.org_id;
$$;

REVOKE ALL ON FUNCTION get_org_lifetime_scans(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION get_org_lifetime_scans(UUID[]) TO service_role;
