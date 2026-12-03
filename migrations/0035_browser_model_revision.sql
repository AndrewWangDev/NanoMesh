ALTER TABLE models ADD COLUMN browser_revision TEXT;

UPDATE models
SET browser_revision = '4622e1d79184ea906d69dc88fca479db019fa32a'
WHERE inference_target = 'browser'
  AND model_id = 'browser-smollm2-135m'
  AND endpoint = 'onnx-community/SmolLM2-135M-Instruct-ONNX-GQA';
