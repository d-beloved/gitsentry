-- Migration 011: idempotency keys, so a redelivered or concurrent webhook can't start (and charge for) a second scan.
-- Idempotent. RLS with no policies: service role only.

CREATE TABLE IF NOT EXISTS webhook_claims (
  key         TEXT PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_webhook_claims_created_at ON webhook_claims(created_at);

ALTER TABLE webhook_claims ENABLE ROW LEVEL SECURITY;
