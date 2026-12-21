-- Migration 013: organization members, the user's active org, and moving a paid
-- subscription between orgs. Idempotent. RLS with no policies: service role only.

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

-- Moves plan, Paddle ids and usage counters from p_from to p_to in one transaction.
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
         subscription_status    = 'inactive'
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
         sweep_month            = v_src.sweep_month
   WHERE id = p_to;
END;
$$;

REVOKE ALL ON FUNCTION move_subscription(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION move_subscription(UUID, UUID) TO service_role;
