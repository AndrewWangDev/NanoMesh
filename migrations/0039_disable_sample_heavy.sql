-- Clear the bundled endpoint on first installation. Preserve populated instances,
-- customized gateways, node credentials and frozen plans.
UPDATE models
SET status = 'disabled', endpoint = ''
WHERE model_id = 'heavy-llama-3.1-8b'
  AND endpoint = 'https://ai.andrewwangdev.com/v1/chat/completions'
  AND inference_target = 'heavy'
  AND auth_mode = 'jwt_ephemeral'
  AND COALESCE(auth_secret, '') = ''
  AND NOT EXISTS (SELECT 1 FROM users)
  AND NOT EXISTS (SELECT 1 FROM dag_run_plans);
