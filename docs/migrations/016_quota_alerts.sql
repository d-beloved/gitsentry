-- Quota warnings at 50%, 80% and 100% of the monthly scans. Safe to run more than once.

-- Highest quota warning (50, 80 or 100) already sent, and the period and limit it was sent for.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quota_alert_key   TEXT;
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quota_alert_level INT NOT NULL DEFAULT 0;

-- Returns the level to warn about, or no row. The lock means scans finishing together send one warning.
CREATE OR REPLACE FUNCTION claim_quota_alert(p_org_id UUID, p_limit INT)
RETURNS TABLE(level INT, used INT)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_used  INT;
  v_key   TEXT;
  v_prev  TEXT;
  v_sent  INT;
  v_level INT;
BEGIN
  SELECT o.scan_count_month, o.scan_month || ':' || p_limit, o.quota_alert_key, o.quota_alert_level
    INTO v_used, v_key, v_prev, v_sent
    FROM orgs o
   WHERE o.id = p_org_id
     FOR UPDATE;

  IF NOT FOUND OR p_limit <= 0 THEN
    RETURN;
  END IF;

  v_level := CASE
    WHEN v_used >= p_limit           THEN 100
    WHEN v_used * 100 >= p_limit * 80 THEN 80
    WHEN v_used * 100 >= p_limit * 50 THEN 50
    ELSE 0
  END;

  -- A new period or a changed plan limit starts the levels again.
  IF v_prev IS DISTINCT FROM v_key THEN
    v_sent := 0;
  END IF;

  IF v_level <= v_sent THEN
    RETURN;
  END IF;

  UPDATE orgs SET quota_alert_key = v_key, quota_alert_level = v_level WHERE id = p_org_id;
  RETURN QUERY SELECT v_level, v_used;
END;
$$;

REVOKE ALL ON FUNCTION claim_quota_alert(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_quota_alert(UUID, INT) TO service_role;
