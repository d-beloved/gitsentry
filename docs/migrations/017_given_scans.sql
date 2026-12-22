-- Extra scans given to an org by an admin, on top of its plan's monthly limit. Safe to run more than once.
-- Run before deploying the code that reads these columns.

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

-- Same as in 013, except that given scans now move with the subscription.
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
         bonus_scans_month      = NULL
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
         bonus_scans_month      = v_src.bonus_scans_month
   WHERE id = p_to;
END;
$$;

REVOKE ALL ON FUNCTION move_subscription(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION move_subscription(UUID, UUID) TO service_role;
