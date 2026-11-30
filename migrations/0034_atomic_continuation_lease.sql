ALTER TABLE phase_reservations ADD COLUMN resume_session_id TEXT;
ALTER TABLE phase_reservations ADD COLUMN resume_lock_expires_at TEXT;

DROP TRIGGER reserve_phase;
CREATE TRIGGER reserve_phase AFTER INSERT ON phase_reservations BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM run_billing_settlements WHERE user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase)
    OR EXISTS (SELECT 1 FROM pending_billing_settlements WHERE user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase)
    THEN RAISE(ABORT,'phase_closed') END;
  UPDATE chat_session_states
    SET active_run_id=NEW.run_id, occupancy_phase='EXECUTING', lock_expires_at=NEW.resume_lock_expires_at,
        updated_at=CURRENT_TIMESTAMP
    WHERE NEW.resume_session_id IS NOT NULL AND user_id=NEW.user_id AND session_id=NEW.resume_session_id
      AND deleted_at IS NULL AND (active_run_id=NEW.run_id OR active_run_id IS NULL)
      AND (occupancy_phase IS NULL OR occupancy_phase='EXECUTING' OR NEW.takeover_session_id=session_id)
      AND EXISTS (SELECT 1 FROM dag_run_plans p
        WHERE p.user_id=NEW.user_id AND p.session_id=NEW.resume_session_id AND p.run_id=NEW.run_id AND p.commit_state='PENDING');
  SELECT CASE WHEN NEW.resume_session_id IS NOT NULL AND changes()<>1 THEN RAISE(ABORT,'continuation_unavailable') END;
  UPDATE dag_handshakes SET status='CONSUMED' WHERE NEW.handshake_id IS NOT NULL
    AND handshake_id=NEW.handshake_id AND user_id=NEW.user_id
    AND (NEW.resume_session_id IS NULL OR session_id=NEW.resume_session_id) AND status='ISSUED' AND datetime(expires_at)>datetime('now');
  SELECT CASE WHEN NEW.handshake_id IS NOT NULL AND changes()<>1 THEN RAISE(ABORT,'handshake_unavailable') END;
  UPDATE dag_run_plans SET exec_owner='CLOUD_FAILOVER',client_commit_nonce_hash=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE NEW.takeover_session_id IS NOT NULL AND session_id=NEW.takeover_session_id AND run_id=NEW.run_id AND user_id=NEW.user_id
      AND exec_owner='BROWSER_TAIL' AND commit_state='PENDING';
  SELECT CASE WHEN NEW.takeover_session_id IS NOT NULL AND changes()<>1 THEN RAISE(ABORT,'ownership_unavailable') END;
  UPDATE users SET credits=credits-NEW.amount WHERE user_id=NEW.user_id AND credits>=NEW.amount;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'insufficient_quota') END;
  DELETE FROM phase_reservations WHERE NEW.amount=0 AND user_id=NEW.user_id AND run_id=NEW.run_id AND phase=NEW.phase AND operation_id=NEW.operation_id;
END;
