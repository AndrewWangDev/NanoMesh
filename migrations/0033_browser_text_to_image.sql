INSERT OR IGNORE INTO models (
  model_id, display_name, provider, endpoint, modalities, in_modalities, out_modalities,
  tags, context_window, cost_per_invocation, cost_per_1k_tokens, status,
  inference_target, browser_runtime, download_size_bytes, api_format, auth_mode
) VALUES (
  'browser-janus-pro-1b', 'Janus-Pro 1B 浏览器文生图', 'ONNX Community',
  'onnx-community/Janus-Pro-1B-ONNX', '["text","image"]', '["text"]', '["image"]',
  '["#image_generation","#visual_art"]', 2048, 0, 0, 'active',
  'browser', 'webgpu', 2412000000, 'workers_ai', 'none'
);
