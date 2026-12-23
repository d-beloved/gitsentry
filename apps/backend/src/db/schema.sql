-- Gitsentry.dev schema for Supabase. Idempotent: on an existing install,
-- CREATE TABLE is skipped and the ALTER TABLEs add any missing columns.

-- Core tables

CREATE TABLE IF NOT EXISTS orgs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id     BIGINT UNIQUE NOT NULL,
  login         TEXT NOT NULL,
  avatar_url    TEXT,
  plan          TEXT DEFAULT 'free',  -- 'free' | 'starter' | 'pro'
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS repos (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID REFERENCES orgs(id) ON DELETE CASCADE,
  github_id       BIGINT UNIQUE NOT NULL,
  full_name       TEXT NOT NULL,
  default_branch  TEXT DEFAULT 'main',
  is_active       BOOLEAN DEFAULT TRUE,
  watch_prs       BOOLEAN DEFAULT TRUE,
  watch_pushes    BOOLEAN DEFAULT TRUE,
  watch_main      BOOLEAN DEFAULT TRUE,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scans (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id         UUID REFERENCES repos(id) ON DELETE CASCADE,
  trigger_type    TEXT NOT NULL,        -- 'pull_request' | 'push_main' | 'push_branch'
  trigger_ref     TEXT NOT NULL,
  commit_sha      TEXT NOT NULL,
  author          TEXT,
  files_changed   INT DEFAULT 0,
  lines_added     INT DEFAULT 0,
  findings_count  INT DEFAULT 0,
  critical_count  INT DEFAULT 0,
  high_count      INT DEFAULT 0,
  medium_count    INT DEFAULT 0,
  low_count       INT DEFAULT 0,
  status          TEXT DEFAULT 'pending', -- 'pending' | 'complete' | 'failed' | 'skipped'
  duration_ms     INT,
  gh_comment_id   BIGINT,
  failure_reason  TEXT,                    -- why a scan didn't complete
  credit_refunded BOOLEAN DEFAULT FALSE,   -- true when a claimed quota slot was refunded
  error_detail    TEXT,                    -- raw exception message; admin-only
  started_at      TIMESTAMPTZ,             -- start of the current attempt; re-stamped on retry
  reaped_at       TIMESTAMPTZ,             -- reaper tombstone; blocks later writes
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE scans ADD COLUMN IF NOT EXISTS gh_comment_id BIGINT;

-- Set once a quota slot is claimed so Bull retries never claim (and bill) twice.
ALTER TABLE scans ADD COLUMN IF NOT EXISTS quota_claimed BOOLEAN DEFAULT FALSE;

-- 'skipped' = intentionally not run; 'failed' = pipeline errored. Neither may read as clean.
ALTER TABLE scans ADD COLUMN IF NOT EXISTS failure_reason  TEXT;
ALTER TABLE scans ADD COLUMN IF NOT EXISTS credit_refunded BOOLEAN DEFAULT FALSE;

-- Admin-only, capped ~2000 chars.
ALTER TABLE scans ADD COLUMN IF NOT EXISTS error_detail TEXT;

-- Reaper judges never-picked-up jobs by queue age and died-mid-run jobs by run age.
-- Once reaped_at is set, updateScanStatus refuses to write so a late worker can't resurrect it.
ALTER TABLE scans ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE scans ADD COLUMN IF NOT EXISTS reaped_at  TIMESTAMPTZ;

-- Files of a large PR no scan has read in full yet.
ALTER TABLE scans ADD COLUMN IF NOT EXISTS unread_paths TEXT[];

CREATE INDEX IF NOT EXISTS idx_scans_pending_reaper
  ON scans (created_at)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS findings (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scan_id               UUID REFERENCES scans(id) ON DELETE CASCADE,
  repo_id               UUID REFERENCES repos(id) ON DELETE CASCADE,
  severity              TEXT NOT NULL,
  category              TEXT NOT NULL,
  file_path             TEXT NOT NULL,
  line_number           INT,
  code_snippet          TEXT,
  description           TEXT NOT NULL,
  fix_suggestion        TEXT NOT NULL,
  affected_component    TEXT,
  exploitation_scenario TEXT,
  impact                TEXT,
  evidence              TEXT,
  confidence            TEXT,
  attacker_profile      TEXT,
  is_false_positive     BOOLEAN DEFAULT FALSE,
  is_resolved           BOOLEAN DEFAULT FALSE,
  resolved_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id       BIGINT UNIQUE NOT NULL,
  login           TEXT NOT NULL,
  email           TEXT,
  avatar_url      TEXT,
  org_id          UUID REFERENCES orgs(id),
  role            TEXT DEFAULT 'member',
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alert_configs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repo_id         UUID UNIQUE REFERENCES repos(id) ON DELETE CASCADE,
  slack_webhook   TEXT,
  email           TEXT,
  min_severity    TEXT DEFAULT 'high',
  alert_on_main   BOOLEAN DEFAULT TRUE,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public_stats (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  total_scans     BIGINT DEFAULT 0,
  total_findings  BIGINT DEFAULT 0,
  total_repos     BIGINT DEFAULT 0,
  critical_caught BIGINT DEFAULT 0,
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- Links the installer to the org, so they see its repos from a personal GitHub account.
CREATE TABLE IF NOT EXISTS installations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_install_id   BIGINT UNIQUE NOT NULL,
  org_id              UUID REFERENCES orgs(id) ON DELETE CASCADE,
  installer_github_id BIGINT NOT NULL,   -- github_id of who clicked Install
  created_at          TIMESTAMPTZ DEFAULT NOW()
);

-- Runtime settings from /admin/settings. No secrets (keys stay in env).
-- RLS on with no policies = service role only.
CREATE TABLE IF NOT EXISTS app_settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;

-- Idempotency keys for webhook deliveries and per-commit PR scans. Service role only.
CREATE TABLE IF NOT EXISTS webhook_claims (
  key         TEXT PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_webhook_claims_created_at ON webhook_claims(created_at);
ALTER TABLE webhook_claims ENABLE ROW LEVEL SECURITY;

-- Changes a completed scan has read, so they are not scanned and charged twice. Service role only.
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

-- Organization members and the user's active org. Service role only.
-- move_subscription() lives in docs/migrations/018_scan_packs.sql.
CREATE TABLE IF NOT EXISTS org_members (
  org_id     UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  github_id  BIGINT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  repo_ids   BIGINT[],
  synced_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, github_id)
);
CREATE INDEX IF NOT EXISTS idx_org_members_github_id ON org_members(github_id);
ALTER TABLE org_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ADD COLUMN IF NOT EXISTS active_org_id UUID REFERENCES orgs(id) ON DELETE SET NULL;

-- Migrations for existing deployments (no-ops on a fresh install)

ALTER TABLE findings ADD COLUMN IF NOT EXISTS affected_component    TEXT;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS exploitation_scenario TEXT;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS impact                TEXT;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS evidence              TEXT;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS confidence            TEXT;
ALTER TABLE findings ADD COLUMN IF NOT EXISTS attacker_profile      TEXT;

-- Set only when a newer scan re-read the finding's file and no longer reproduced it;
-- a scan that never looked at the file must not retire it. See markStaleFindings().
ALTER TABLE findings ADD COLUMN IF NOT EXISTS is_stale BOOLEAN DEFAULT FALSE;

-- Points at the finding already on record for the same issue (another PR, or main); that one
-- is listed and alerted, this one only appears on its own PR. See saveFindings().
ALTER TABLE findings ADD COLUMN IF NOT EXISTS duplicate_of UUID REFERENCES findings(id) ON DELETE SET NULL;

-- Per-repo auth/rate-limit context injected into the scan prompt.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS security_context TEXT;

-- Lets the security_context cache expire on a TTL even when no auth file changed.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS security_context_updated_at TIMESTAMPTZ;

-- Monthly sweep quota for paid plans; free plan uses sweep_trials_used (lifetime trial).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS sweep_count_month INT  DEFAULT 0;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS sweep_month       TEXT DEFAULT '';

-- Atomically claims a monthly sweep slot; FALSE when the limit is reached.
CREATE OR REPLACE FUNCTION try_claim_sweep(
  p_org_id  UUID,
  p_month   TEXT,
  p_limit   INT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_count INT;
  v_month TEXT;
BEGIN
  SELECT sweep_count_month, sweep_month
    INTO v_count, v_month
    FROM orgs
   WHERE id = p_org_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- New billing month: reset counter and grant the slot
  IF v_month IS DISTINCT FROM p_month THEN
    UPDATE orgs
       SET sweep_count_month = 1,
           sweep_month       = p_month
     WHERE id = p_org_id;
    RETURN TRUE;
  END IF;

  IF v_count >= p_limit THEN
    RETURN FALSE;
  END IF;

  UPDATE orgs
     SET sweep_count_month = v_count + 1
   WHERE id = p_org_id;

  RETURN TRUE;
END;
$$;

ALTER TABLE repos ADD COLUMN IF NOT EXISTS installation_id BIGINT;

-- Distinguishes "removed from installation" from "never scanned yet".
ALTER TABLE repos ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;
-- Removed repos are kept until purge_after (30 days) so a re-install re-links them by github_id.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS purge_after TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_repos_purge_after ON repos(purge_after) WHERE purge_after IS NOT NULL;
ALTER TABLE repos ADD COLUMN IF NOT EXISTS default_branch   TEXT DEFAULT 'main';
-- What blocks a merge, ignored paths and PR skip rules. NULL = defaults.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS scan_settings JSONB;

-- Extra branches our check is required on: true/false = we created the rule or joined one, 'off' = turned off by the team.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS protected_branches JSONB NOT NULL DEFAULT '{}';

ALTER TABLE orgs ADD COLUMN IF NOT EXISTS paddle_customer_id       TEXT;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS paddle_subscription_id   TEXT;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS subscription_status      TEXT DEFAULT 'inactive';
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS scan_count_month         INT  DEFAULT 0;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS scan_month               TEXT DEFAULT '';  -- 'YYYY-MM'
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS sweep_trials_used        INT  DEFAULT 0;

-- Seed

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public_stats) THEN
    INSERT INTO public_stats (total_scans, total_findings, total_repos, critical_caught)
    VALUES (0, 0, 0, 0);
  END IF;
END $$;

-- Indexes

CREATE INDEX IF NOT EXISTS idx_scans_repo_id         ON scans(repo_id);
CREATE INDEX IF NOT EXISTS idx_scans_created_at      ON scans(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_findings_scan_id      ON findings(scan_id);
CREATE INDEX IF NOT EXISTS idx_findings_repo_id      ON findings(repo_id);
CREATE INDEX IF NOT EXISTS idx_findings_severity     ON findings(severity);
CREATE INDEX IF NOT EXISTS idx_findings_is_resolved  ON findings(is_resolved);
CREATE INDEX IF NOT EXISTS idx_findings_is_stale     ON findings(is_stale);
CREATE INDEX IF NOT EXISTS idx_findings_duplicate_of ON findings(duplicate_of);
CREATE INDEX IF NOT EXISTS idx_findings_repo_file    ON findings(repo_id, file_path);
CREATE INDEX IF NOT EXISTS idx_installations_installer ON installations(installer_github_id);

-- Replaces the plan's monthly limit while the org is on a paid plan. NULL means the plan's own limit.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS monthly_scan_limit INT CHECK (monthly_scan_limit > 0);

-- When a plan given by an admin goes back to Free. NULL means it has no end date.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS plan_ends_at TIMESTAMPTZ;

-- Pack scans used in quota period pack_scans_period.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS pack_scans_month  INT NOT NULL DEFAULT 0;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS pack_scans_period TEXT;

-- One row per purchase. A pack is used after the monthly scans, soonest to expire first.
CREATE TABLE IF NOT EXISTS scan_packs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  transaction_id  TEXT NOT NULL UNIQUE,
  scans_bought    INT NOT NULL CHECK (scans_bought > 0),
  scans_left      INT NOT NULL CHECK (scans_left >= 0 AND scans_left <= scans_bought),
  purchased_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ NOT NULL,
  refunded_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_scan_packs_org ON scan_packs(org_id, expires_at);
ALTER TABLE scan_packs ENABLE ROW LEVEL SECURITY;

-- RPC functions

-- Claims one scan: from the monthly limit first, then from a pack. FALSE when both are used up.
CREATE OR REPLACE FUNCTION try_claim_scan(p_org_id UUID, p_month TEXT, p_limit INT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count INT;
  v_month TEXT;
  v_pack  UUID;
BEGIN
  SELECT o.scan_count_month, o.scan_month INTO v_count, v_month
    FROM orgs o
   WHERE o.id = p_org_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  IF v_month IS DISTINCT FROM p_month THEN
    UPDATE orgs SET scan_count_month = 1, scan_month = p_month WHERE id = p_org_id;
    RETURN TRUE;
  END IF;

  IF v_count < p_limit THEN
    UPDATE orgs SET scan_count_month = v_count + 1 WHERE id = p_org_id;
    RETURN TRUE;
  END IF;

  SELECT p.id INTO v_pack
    FROM scan_packs p
   WHERE p.org_id = p_org_id AND p.scans_left > 0 AND p.refunded_at IS NULL AND p.expires_at > NOW()
   ORDER BY p.expires_at, p.purchased_at, p.id
   LIMIT 1
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  UPDATE scan_packs SET scans_left = scans_left - 1 WHERE id = v_pack;
  UPDATE orgs
     SET pack_scans_month  = CASE WHEN pack_scans_period = p_month THEN pack_scans_month ELSE 0 END + 1,
         pack_scans_period = p_month
   WHERE id = p_org_id;
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION try_claim_scan(UUID, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION try_claim_scan(UUID, TEXT, INT) TO service_role;

-- Atomically refunds one sweep slot; FOR UPDATE prevents lost updates.
CREATE OR REPLACE FUNCTION refund_sweep(p_org_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_count INT;
BEGIN
  SELECT sweep_count_month
    INTO v_count
    FROM orgs
   WHERE id = p_org_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_count > 0 THEN
    UPDATE orgs
       SET sweep_count_month = v_count - 1
     WHERE id = p_org_id;
  END IF;
END;
$$;

-- Gives one scan back. If pack scans were used in that period, it goes back to the pack last drawn from.
CREATE OR REPLACE FUNCTION refund_scan(p_org_id UUID, p_month TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_org orgs%ROWTYPE;
BEGIN
  SELECT * INTO v_org FROM orgs WHERE id = p_org_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_org.pack_scans_period = p_month AND v_org.pack_scans_month > 0 THEN
    UPDATE orgs SET pack_scans_month = pack_scans_month - 1 WHERE id = p_org_id;
    UPDATE scan_packs SET scans_left = scans_left + 1
     WHERE id = (SELECT p.id FROM scan_packs p
                  WHERE p.org_id = p_org_id AND p.scans_left < p.scans_bought
                    AND p.refunded_at IS NULL AND p.expires_at > NOW()
                  ORDER BY p.expires_at DESC, p.purchased_at DESC, p.id DESC
                  LIMIT 1);
    RETURN;
  END IF;

  IF v_org.scan_month = p_month AND v_org.scan_count_month > 0 THEN
    UPDATE orgs SET scan_count_month = scan_count_month - 1 WHERE id = p_org_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION refund_scan(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION refund_scan(UUID, TEXT) TO service_role;

-- Lifetime scan totals per org for the admin dashboard. Excludes rows where nothing was
-- analysed: quota-blocked pushes and pushes answered from an earlier scan.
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

-- Highest quota warning (50, 80 or 100) already sent, and the period and limit it was sent for.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quota_alert_key   TEXT;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quota_alert_level INT NOT NULL DEFAULT 0;

-- Warnings now count pack scans too, so 100 means nothing is left. Also returns the total they count against.
CREATE OR REPLACE FUNCTION claim_quota_alert(p_org_id UUID, p_limit INT)
RETURNS TABLE(level INT, used INT, total INT)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_org   orgs%ROWTYPE;
  v_pack  INT;
  v_used  INT;
  v_total INT;
  v_key   TEXT;
  v_sent  INT;
  v_level INT;
BEGIN
  SELECT * INTO v_org FROM orgs o WHERE o.id = p_org_id FOR UPDATE;
  IF NOT FOUND OR p_limit <= 0 THEN
    RETURN;
  END IF;

  v_pack := CASE WHEN v_org.pack_scans_period = v_org.scan_month THEN v_org.pack_scans_month ELSE 0 END;
  v_used := v_org.scan_count_month + v_pack;
  SELECT p_limit + v_pack + COALESCE(SUM(p.scans_left), 0) INTO v_total
    FROM scan_packs p
   WHERE p.org_id = p_org_id AND p.refunded_at IS NULL AND p.expires_at > NOW();

  v_level := CASE
    WHEN v_used >= v_total            THEN 100
    WHEN v_used * 100 >= v_total * 80 THEN 80
    WHEN v_used * 100 >= v_total * 50 THEN 50
    ELSE 0
  END;

  -- A new period, a changed limit or a new pack starts the levels again.
  v_key  := v_org.scan_month || ':' || v_total;
  v_sent := CASE WHEN v_org.quota_alert_key IS DISTINCT FROM v_key THEN 0 ELSE v_org.quota_alert_level END;
  IF v_level <= v_sent THEN
    RETURN;
  END IF;

  UPDATE orgs SET quota_alert_key = v_key, quota_alert_level = v_level WHERE id = p_org_id;
  RETURN QUERY SELECT v_level, v_used, v_total;
END;
$$;

REVOKE ALL ON FUNCTION claim_quota_alert(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_quota_alert(UUID, INT) TO service_role;

-- News and check-in emails: who said yes or no, the drafts, and one row per person per send.
-- No row means the person has not answered yet. Kept when an account is deleted, so a "no" lasts.
CREATE TABLE IF NOT EXISTS email_preferences (
  github_id   BIGINT PRIMARY KEY,
  news        BOOLEAN NOT NULL,
  source      TEXT NOT NULL,             -- where they answered: 'dashboard' | 'settings' | 'email_link'
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE email_preferences ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS email_campaigns (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject      TEXT NOT NULL,
  body         TEXT NOT NULL,
  audience     TEXT NOT NULL DEFAULT 'all'      CHECK (audience IN ('all', 'free', 'starter', 'pro')),
  consent      TEXT NOT NULL DEFAULT 'opted_in' CHECK (consent IN ('opted_in', 'everyone')),
  status       TEXT NOT NULL DEFAULT 'draft'    CHECK (status IN ('draft', 'sending', 'sent', 'stopped')),
  tested_at    TIMESTAMPTZ,              -- cleared on every edit; a send needs a test of the final text
  recipients   INT NOT NULL DEFAULT 0,
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
);
ALTER TABLE email_campaigns ENABLE ROW LEVEL SECURITY;

-- pending -> sending -> sent. 'unknown' = the provider never confirmed it, so it is not sent again.
CREATE TABLE IF NOT EXISTS email_deliveries (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id   UUID NOT NULL REFERENCES email_campaigns(id),
  github_id     BIGINT NOT NULL,
  login         TEXT NOT NULL,
  email         TEXT,                    -- removed once the row is settled
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'skipped', 'unknown')),
  batch_id      UUID,                    -- also the provider's idempotency key
  attempts      INT NOT NULL DEFAULT 0,
  claimed_at    TIMESTAMPTZ,
  attempted_at  TIMESTAMPTZ,
  sent_at       TIMESTAMPTZ,
  UNIQUE (campaign_id, github_id)
);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_status ON email_deliveries(campaign_id, status, id);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_batch ON email_deliveries(batch_id);
CREATE INDEX IF NOT EXISTS idx_email_deliveries_claimed_at ON email_deliveries(claimed_at);
ALTER TABLE email_deliveries ENABLE ROW LEVEL SECURITY;

-- One row per inbox. A person's plan is the best one among the accounts they can open.
CREATE OR REPLACE FUNCTION email_audience(p_audience TEXT, p_consent TEXT)
RETURNS TABLE (github_id BIGINT, login TEXT, email TEXT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH access AS (
    SELECT u.github_id, u.org_id FROM users u
    UNION
    SELECT m.github_id, m.org_id FROM org_members m WHERE m.role = 'owner' OR cardinality(m.repo_ids) > 0
    UNION
    SELECT i.installer_github_id, i.org_id
      FROM installations i
     WHERE NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = i.org_id AND m.github_id = i.installer_github_id)
  ),
  people AS (
    SELECT u.github_id, u.login, u.created_at, lower(trim(u.email)) AS email, p.news,
           COALESCE((SELECT max(CASE o.plan WHEN 'pro' THEN 2 WHEN 'starter' THEN 1 ELSE 0 END)
                       FROM access a JOIN orgs o ON o.id = a.org_id
                      WHERE a.github_id = u.github_id), 0) AS plan_rank
      FROM users u
      LEFT JOIN email_preferences p ON p.github_id = u.github_id
     WHERE lower(trim(u.email)) ~ '^[a-z0-9._%+''-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$'
       AND lower(trim(u.email)) NOT LIKE '%@users.noreply.github.com'
  ),
  inboxes AS (
    SELECT DISTINCT ON (x.email) x.github_id, x.login, x.email,
           max(x.plan_rank) OVER (PARTITION BY x.email) AS plan_rank,
           bool_or(x.news IS TRUE)  OVER (PARTITION BY x.email) AS said_yes,
           bool_or(x.news IS FALSE) OVER (PARTITION BY x.email) AS said_no
      FROM people x
     ORDER BY x.email, x.created_at, x.github_id
  )
  SELECT i.github_id, i.login, i.email
    FROM inboxes i
   WHERE NOT i.said_no
     AND (p_consent = 'everyone' OR (p_consent = 'opted_in' AND i.said_yes))
     AND (p_audience = 'all' OR i.plan_rank = CASE p_audience WHEN 'free' THEN 0 WHEN 'starter' THEN 1 WHEN 'pro' THEN 2 END);
$$;

CREATE OR REPLACE FUNCTION email_audience_counts()
RETURNS TABLE (audience TEXT, opted_in INT, everyone INT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT a.name,
         (SELECT count(*)::INT FROM email_audience(a.name, 'opted_in')),
         (SELECT count(*)::INT FROM email_audience(a.name, 'everyone'))
    FROM unnest(ARRAY['all', 'free', 'starter', 'pro']) AS a(name);
$$;

CREATE OR REPLACE FUNCTION email_delivery_counts()
RETURNS TABLE (campaign_id UUID, status TEXT, total INT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT d.campaign_id, d.status, count(*)::INT FROM email_deliveries d GROUP BY d.campaign_id, d.status;
$$;

-- Fixes the recipient list and opens the send, once. p_expected is the count the admin confirmed.
CREATE OR REPLACE FUNCTION start_email_campaign(p_campaign UUID, p_expected INT)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_campaign email_campaigns%ROWTYPE;
  v_total    INT;
BEGIN
  SELECT * INTO v_campaign FROM email_campaigns c WHERE c.id = p_campaign FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'start_email_campaign: not found';
  END IF;
  IF v_campaign.status <> 'draft' THEN
    RAISE EXCEPTION 'start_email_campaign: already started';
  END IF;
  IF v_campaign.tested_at IS NULL THEN
    RAISE EXCEPTION 'start_email_campaign: not tested';
  END IF;

  INSERT INTO email_deliveries (campaign_id, github_id, login, email)
  SELECT p_campaign, a.github_id, a.login, a.email FROM email_audience(v_campaign.audience, v_campaign.consent) a;
  GET DIAGNOSTICS v_total = ROW_COUNT;

  IF v_total = 0 THEN
    RAISE EXCEPTION 'start_email_campaign: nobody to send to';
  END IF;
  IF v_total IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'start_email_campaign: count changed to %', v_total;
  END IF;

  UPDATE email_campaigns SET status = 'sending', recipients = v_total, started_at = NOW() WHERE id = p_campaign;
  RETURN v_total;
END;
$$;

CREATE OR REPLACE FUNCTION close_email_campaign(p_campaign UUID)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE email_campaigns c
     SET status = 'sent', finished_at = NOW()
   WHERE c.id = p_campaign
     AND c.status = 'sending'
     AND NOT EXISTS (SELECT 1 FROM email_deliveries d WHERE d.campaign_id = c.id AND d.status IN ('pending', 'sending'));
$$;

-- The next batch to hand to the provider. An unconfirmed batch comes back unchanged under the same
-- batch_id, so the provider can recognise it. After 23 hours it no longer would, so it is given up.
CREATE OR REPLACE FUNCTION claim_email_batch(p_campaign UUID, p_size INT, p_daily_limit INT)
RETURNS TABLE (batch_id UUID, github_id BIGINT, login TEXT, email TEXT)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch UUID;
  v_room  INT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('claim_email_batch'));
  PERFORM 1 FROM email_campaigns c WHERE c.id = p_campaign AND c.status = 'sending' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE email_deliveries d
     SET status = 'unknown', email = NULL
   WHERE d.campaign_id = p_campaign AND d.status = 'sending' AND d.claimed_at < NOW() - INTERVAL '23 hours';

  SELECT d.batch_id INTO v_batch
    FROM email_deliveries d
   WHERE d.campaign_id = p_campaign AND d.status = 'sending' AND d.attempted_at < NOW() - INTERVAL '2 minutes'
   ORDER BY d.claimed_at
   LIMIT 1;

  IF v_batch IS NOT NULL THEN
    UPDATE email_deliveries d
       SET attempts = d.attempts + 1, attempted_at = NOW()
     WHERE d.batch_id = v_batch AND d.status = 'sending';
  ELSE
    -- Anyone who said no, or left, since the send began.
    UPDATE email_deliveries d
       SET status = 'skipped', email = NULL
     WHERE d.campaign_id = p_campaign
       AND d.status = 'pending'
       AND (NOT EXISTS (SELECT 1 FROM users u WHERE u.github_id = d.github_id)
            OR EXISTS (SELECT 1
                         FROM email_preferences p
                         LEFT JOIN users u ON u.github_id = p.github_id
                        WHERE NOT p.news AND (p.github_id = d.github_id OR lower(trim(u.email)) = d.email)));

    SELECT p_daily_limit - count(*) INTO v_room
      FROM email_deliveries d
     WHERE d.claimed_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

    v_batch := gen_random_uuid();
    UPDATE email_deliveries d
       SET status = 'sending', batch_id = v_batch, attempts = 1, claimed_at = NOW(), attempted_at = NOW()
     WHERE d.id IN (SELECT n.id
                      FROM email_deliveries n
                     WHERE n.campaign_id = p_campaign AND n.status = 'pending'
                     ORDER BY n.id
                     LIMIT GREATEST(0, LEAST(p_size, 100, v_room)));
  END IF;

  PERFORM close_email_campaign(p_campaign);
  RETURN QUERY
    SELECT d.batch_id, d.github_id, d.login, d.email
      FROM email_deliveries d
     WHERE d.batch_id = v_batch AND d.status = 'sending'
     ORDER BY d.id;
END;
$$;

-- Records what the provider said. 'not_sent' only counts on a first try: an earlier try of the same
-- batch may have gone out, so a retried batch waits for a clear answer instead.
CREATE OR REPLACE FUNCTION finish_email_batch(p_batch UUID, p_result TEXT)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_campaign UUID;
BEGIN
  SELECT d.campaign_id INTO v_campaign FROM email_deliveries d WHERE d.batch_id = p_batch LIMIT 1;
  IF p_result = 'sent' THEN
    UPDATE email_deliveries d SET status = 'sent', sent_at = NOW(), email = NULL
     WHERE d.batch_id = p_batch AND d.status = 'sending';
  ELSIF p_result = 'unknown' THEN
    UPDATE email_deliveries d SET status = 'unknown', email = NULL
     WHERE d.batch_id = p_batch AND d.status = 'sending';
  ELSIF p_result = 'not_sent' THEN
    -- A campaign stopped in the meantime must not get its rows back in the queue.
    UPDATE email_deliveries d
       SET status = CASE WHEN c.status = 'sending' THEN 'pending' ELSE 'skipped' END,
           email = CASE WHEN c.status = 'sending' THEN d.email END,
           batch_id = NULL, attempts = 0, claimed_at = NULL, attempted_at = NULL
      FROM email_campaigns c
     WHERE c.id = d.campaign_id AND d.batch_id = p_batch AND d.status = 'sending' AND d.attempts = 1;
  ELSE
    RAISE EXCEPTION 'finish_email_batch: unknown result %', p_result;
  END IF;
  PERFORM close_email_campaign(v_campaign);
END;
$$;

-- Ends a send early. A batch the provider is handling right now still gets its result recorded.
CREATE OR REPLACE FUNCTION stop_email_campaign(p_campaign UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE email_campaigns c SET status = 'stopped', finished_at = NOW() WHERE c.id = p_campaign AND c.status = 'sending';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE email_deliveries d SET status = 'skipped', email = NULL
   WHERE d.campaign_id = p_campaign AND d.status = 'pending';
  UPDATE email_deliveries d SET status = 'unknown', email = NULL
   WHERE d.campaign_id = p_campaign AND d.status = 'sending' AND d.attempted_at < NOW() - INTERVAL '2 minutes';
END;
$$;

REVOKE ALL ON FUNCTION email_audience(TEXT, TEXT)            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION email_audience_counts()               FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION email_delivery_counts()               FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION start_email_campaign(UUID, INT)       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION close_email_campaign(UUID)            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION claim_email_batch(UUID, INT, INT)     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION finish_email_batch(UUID, TEXT)        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION stop_email_campaign(UUID)             FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION email_audience(TEXT, TEXT)         TO service_role;
GRANT EXECUTE ON FUNCTION email_audience_counts()            TO service_role;
GRANT EXECUTE ON FUNCTION email_delivery_counts()            TO service_role;
GRANT EXECUTE ON FUNCTION start_email_campaign(UUID, INT)    TO service_role;
GRANT EXECUTE ON FUNCTION close_email_campaign(UUID)         TO service_role;
GRANT EXECUTE ON FUNCTION claim_email_batch(UUID, INT, INT)  TO service_role;
GRANT EXECUTE ON FUNCTION finish_email_batch(UUID, TEXT)     TO service_role;
GRANT EXECUTE ON FUNCTION stop_email_campaign(UUID)          TO service_role;

-- Extra scans given to an org by an admin, on top of its plan's monthly limit.
-- They count only while bonus_scans_month is the org's current quota period, so they end when it resets.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS bonus_scans       INT NOT NULL DEFAULT 0;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS bonus_scans_month TEXT;

-- One row per grant, for the record. A negative amount takes scans back.
CREATE TABLE IF NOT EXISTS scan_grants (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  amount      INT NOT NULL CHECK (amount <> 0),
  period      TEXT NOT NULL,
  reason      TEXT NOT NULL,
  granted_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_scan_grants_created_at ON scan_grants(created_at DESC);
ALTER TABLE scan_grants ENABLE ROW LEVEL SECURITY;

-- Adds to what was already given this period and records it, together. Returns the period's new total.
CREATE OR REPLACE FUNCTION grant_scans(p_org_id UUID, p_amount INT, p_period TEXT, p_reason TEXT, p_granted_by TEXT)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_total INT;
BEGIN
  SELECT CASE WHEN o.bonus_scans_month = p_period THEN o.bonus_scans ELSE 0 END + p_amount
    INTO v_total
    FROM orgs o
   WHERE o.id = p_org_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'grant_scans: org % not found', p_org_id;
  END IF;
  IF v_total < 0 THEN
    RAISE EXCEPTION 'grant_scans: cannot take back more than was given';
  END IF;

  UPDATE orgs SET bonus_scans = v_total, bonus_scans_month = p_period WHERE id = p_org_id;
  INSERT INTO scan_grants (org_id, amount, period, reason, granted_by)
  VALUES (p_org_id, p_amount, p_period, p_reason, p_granted_by);
  RETURN v_total;
END;
$$;

REVOKE ALL ON FUNCTION grant_scans(UUID, INT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION grant_scans(UUID, INT, TEXT, TEXT, TEXT) TO service_role;

-- Adds a bought pack, valid for 12 months. FALSE when this payment was already added.
CREATE OR REPLACE FUNCTION credit_scan_pack(p_org_id UUID, p_transaction_id TEXT, p_scans INT, p_purchased_at TIMESTAMPTZ)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO scan_packs (org_id, transaction_id, scans_bought, scans_left, purchased_at, expires_at)
  VALUES (p_org_id, p_transaction_id, p_scans, p_scans, p_purchased_at, p_purchased_at + INTERVAL '12 months')
  ON CONFLICT (transaction_id) DO NOTHING;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION credit_scan_pack(UUID, TEXT, INT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION credit_scan_pack(UUID, TEXT, INT, TIMESTAMPTZ) TO service_role;

-- Ends a refunded pack. Returns the unused scans removed, or NULL when the payment wasn't an open pack.
CREATE OR REPLACE FUNCTION refund_scan_pack(p_transaction_id TEXT)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id   UUID;
  v_left INT;
BEGIN
  SELECT p.id, p.scans_left INTO v_id, v_left
    FROM scan_packs p
   WHERE p.transaction_id = p_transaction_id AND p.refunded_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  UPDATE scan_packs SET scans_left = 0, refunded_at = NOW() WHERE id = v_id;
  RETURN v_left;
END;
$$;

REVOKE ALL ON FUNCTION refund_scan_pack(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION refund_scan_pack(TEXT) TO service_role;

-- Monthly check-in emails: an on/off switch, and what the daily job may do. Off until switched on.
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS automatic BOOLEAN NOT NULL DEFAULT FALSE;
-- The merged changes a written draft came from, so its claims can be checked.
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS sources JSONB;

-- One row. last_month stays set when a draft is deleted, so deleting one skips that month.
CREATE TABLE IF NOT EXISTS email_schedule (
  id          BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  last_month  DATE,
  last_key    TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE email_schedule ENABLE ROW LEVEL SECURITY;
INSERT INTO email_schedule (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

-- Creates this month's draft for everyone who hasn't said no, at most once a month. NULL when it isn't due.
CREATE OR REPLACE FUNCTION prepare_check_in(p_key TEXT, p_subject TEXT, p_body TEXT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_today DATE := (NOW() AT TIME ZONE 'UTC')::DATE;
  v_month DATE := date_trunc('month', NOW() AT TIME ZONE 'UTC')::DATE;
  v_id    UUID;
BEGIN
  PERFORM 1 FROM email_schedule s
    WHERE s.enabled AND (s.last_month IS NULL OR s.last_month < v_month) FOR UPDATE;
  IF NOT FOUND OR v_today < v_month + 4 THEN
    RETURN NULL;
  END IF;
  -- Leave two weeks after any other news, and never queue two check-ins.
  IF EXISTS (SELECT 1 FROM email_campaigns c
              WHERE c.started_at > NOW() - INTERVAL '14 days'
                 OR (c.automatic AND c.status IN ('draft', 'sending'))) THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM email_audience('all', 'everyone')) THEN
    RETURN NULL;
  END IF;

  INSERT INTO email_campaigns (subject, body, audience, consent, created_by, automatic)
  VALUES (p_subject, p_body, 'all', 'everyone', 'monthly check-in', TRUE)
  RETURNING id INTO v_id;
  UPDATE email_schedule SET last_month = v_month, last_key = p_key, updated_at = NOW() WHERE id;
  RETURN v_id;
END;
$$;

-- Opens the send two daily runs after the admin got the copy. An edit clears tested_at, so the wait restarts.
CREATE OR REPLACE FUNCTION start_check_in()
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_campaign email_campaigns%ROWTYPE;
  v_total    INT;
BEGIN
  PERFORM 1 FROM email_schedule s WHERE s.enabled FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM email_campaigns c WHERE c.started_at > NOW() - INTERVAL '14 days') THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_campaign FROM email_campaigns c
   WHERE c.automatic AND c.status = 'draft' AND c.tested_at < NOW() - INTERVAL '40 hours'
   ORDER BY c.created_at LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT count(*)::INT INTO v_total FROM email_audience(v_campaign.audience, v_campaign.consent);
  IF v_total = 0 THEN
    RETURN NULL;
  END IF;
  PERFORM start_email_campaign(v_campaign.id, v_total);
  RETURN v_campaign.id;
END;
$$;

REVOKE ALL ON FUNCTION prepare_check_in(TEXT, TEXT, TEXT)    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION start_check_in()                      FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION prepare_check_in(TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION start_check_in()                   TO service_role;
