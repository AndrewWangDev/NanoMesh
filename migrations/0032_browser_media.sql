ALTER TABLE session_assets ADD COLUMN browser_run_id TEXT;
ALTER TABLE session_assets ADD COLUMN browser_step INTEGER;
CREATE UNIQUE INDEX one_browser_media_output ON session_assets(user_id,browser_run_id,browser_step) WHERE browser_run_id IS NOT NULL;
