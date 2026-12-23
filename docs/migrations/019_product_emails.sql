-- News and check-in emails: who said yes or no, the drafts, and one row per person per send.
-- Safe to run more than once. Run before deploying the web code that uses it.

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
