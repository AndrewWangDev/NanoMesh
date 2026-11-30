CREATE TABLE phase_reservations (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  handshake_id TEXT,
  takeover_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(user_id, run_id, phase, operation_id)
);

-- A failed precondition aborts the whole statement, including any preceding trigger updates.
CREATE TRIGGER reserve_phase AFTER INSERT ON phase_reservations BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM run_billing_settlements WHERE user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase)
    OR EXISTS (SELECT 1 FROM pending_billing_settlements WHERE user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase)
    THEN RAISE(ABORT,'phase_closed') END;
  UPDATE dag_handshakes SET status='CONSUMED' WHERE NEW.handshake_id IS NOT NULL
    AND handshake_id=NEW.handshake_id AND user_id=NEW.user_id AND status='ISSUED' AND datetime(expires_at)>datetime('now');
  SELECT CASE WHEN NEW.handshake_id IS NOT NULL AND changes()<>1 THEN RAISE(ABORT,'handshake_unavailable') END;
  UPDATE dag_run_plans SET exec_owner='CLOUD_FAILOVER',client_commit_nonce_hash=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE NEW.takeover_session_id IS NOT NULL AND session_id=NEW.takeover_session_id AND run_id=NEW.run_id AND user_id=NEW.user_id
      AND exec_owner='BROWSER_TAIL' AND commit_state='PENDING';
  SELECT CASE WHEN NEW.takeover_session_id IS NOT NULL AND changes()<>1 THEN RAISE(ABORT,'ownership_unavailable') END;
  UPDATE users SET credits=credits-NEW.amount WHERE user_id=NEW.user_id AND credits>=NEW.amount;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'insufficient_quota') END;
  DELETE FROM phase_reservations WHERE NEW.amount=0 AND user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase AND operation_id=NEW.operation_id;
END;

CREATE TRIGGER close_phase_reservations AFTER INSERT ON run_billing_settlements BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM phase_reservations WHERE user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase)
    AND NEW.reserved_credits <> (SELECT SUM(amount) FROM phase_reservations WHERE user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase)
    THEN RAISE(ABORT,'reservation_mismatch') END;
  DELETE FROM phase_reservations WHERE user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase;
END;

