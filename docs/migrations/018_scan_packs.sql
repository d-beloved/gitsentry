-- Scan packs, a monthly scan limit per org, and an end date for given plans. Safe to run more than once.
-- Run before deploying the code that reads these columns.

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

-- Warnings now count pack scans too, so 100 means nothing is left. Also returns the total they count against.
DROP FUNCTION IF EXISTS claim_quota_alert(UUID, INT);
CREATE FUNCTION claim_quota_alert(p_org_id UUID, p_limit INT)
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

-- Same as in 017, except that the monthly limit and packs now move with the subscription.
CREATE OR REPLACE FUNCTION move_subscription(p_from UUID, p_to UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_src orgs%ROWTYPE;
  v_dst orgs%ROWTYPE;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from = p_to THEN
    RAISE EXCEPTION 'move_subscription: source and target must be two different orgs';
  END IF;

  -- Fixed lock order so two opposite moves can't deadlock.
  PERFORM 1 FROM orgs WHERE id IN (p_from, p_to) ORDER BY id FOR UPDATE;

  SELECT * INTO v_src FROM orgs WHERE id = p_from;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'move_subscription: source org % not found', p_from;
  END IF;

  SELECT * INTO v_dst FROM orgs WHERE id = p_to;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'move_subscription: target org % not found', p_to;
  END IF;

  IF v_src.paddle_subscription_id IS NULL
     OR v_src.subscription_status IS NULL
     OR v_src.subscription_status NOT IN ('active', 'trialing', 'past_due', 'paused') THEN
    RAISE EXCEPTION 'move_subscription: source org % has no movable subscription', p_from;
  END IF;

  IF v_dst.paddle_subscription_id IS NOT NULL THEN
    RAISE EXCEPTION 'move_subscription: target org % already has a subscription', p_to;
  END IF;

  -- Clear the source first so a unique index on the Paddle ids can't trip.
  UPDATE orgs
     SET plan                   = 'free',
         paddle_customer_id     = NULL,
         paddle_subscription_id = NULL,
         subscription_status    = 'inactive',
         bonus_scans            = 0,
         bonus_scans_month      = NULL,
         monthly_scan_limit     = NULL,
         plan_ends_at           = NULL,
         pack_scans_month       = 0,
         pack_scans_period      = NULL
   WHERE id = p_from;

  UPDATE orgs
     SET plan                   = v_src.plan,
         paddle_customer_id     = v_src.paddle_customer_id,
         paddle_subscription_id = v_src.paddle_subscription_id,
         subscription_status    = v_src.subscription_status,
         scan_count_month       = v_src.scan_count_month,
         scan_month             = v_src.scan_month,
         sweep_trials_used      = v_src.sweep_trials_used,
         sweep_count_month      = v_src.sweep_count_month,
         sweep_month            = v_src.sweep_month,
         bonus_scans            = v_src.bonus_scans,
         bonus_scans_month      = v_src.bonus_scans_month,
         monthly_scan_limit     = v_src.monthly_scan_limit,
         plan_ends_at           = NULL,
         pack_scans_month       = v_src.pack_scans_month,
         pack_scans_period      = v_src.pack_scans_period
   WHERE id = p_to;

  UPDATE scan_packs SET org_id = p_to WHERE org_id = p_from;
END;
$$;

REVOKE ALL ON FUNCTION move_subscription(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION move_subscription(UUID, UUID) TO service_role;
