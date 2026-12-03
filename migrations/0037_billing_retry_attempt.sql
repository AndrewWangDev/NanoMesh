ALTER TABLE pending_billing_settlements ADD COLUMN last_attempt_at TEXT;

CREATE INDEX idx_pending_billing_settlements_next_attempt
  ON pending_billing_settlements(COALESCE(last_attempt_at, created_at), created_at);
