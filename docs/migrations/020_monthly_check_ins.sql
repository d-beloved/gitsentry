-- Monthly check-in emails: an on/off switch, and what the daily job may do. Off until switched on.
-- Safe to run more than once. Needs 019. Run before deploying the web code that uses it.

ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS automatic BOOLEAN NOT NULL DEFAULT FALSE;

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
