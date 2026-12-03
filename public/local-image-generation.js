const JANUS_ENDPOINT = 'onnx-community/Janus-Pro-1B-ONNX';
const JANUS_REVISION = '04efdf2e36cb07a034b0d94f7322356b292f0418';

export async function generateTextImage(endpoint, prompt, onDownload, onProgress, onReady) {
  if (endpoint !== JANUS_ENDPOINT) throw new Error('该浏览器模型尚未接入文生图：' + endpoint);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('文生图提示词不能为空');

  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('浏览器端文生图需要 WebGPU');

  if (typeof globalThis.Float16Array === 'undefined') {
    const { Float16Array } = await import('/vendor/float16/float16.mjs');
    globalThis.Float16Array = Float16Array;
  }
  const { AutoProcessor, BaseStreamer, MultiModalityCausalLM, env } =
    await import('/vendor/transformers/transformers.min.js');
  env.allowLocalModels = false;
  env.useCustomCache = false;
  env.customCache = null;
  env.useBrowserCache = true;
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = '/vendor/transformers/';
  }
  const options = { revision: JANUS_REVISION, progress_callback: onDownload };
  const fp16 = adapter.features.has('shader-f16');
  const processor = await AutoProcessor.from_pretrained(endpoint, options);
  const model = await MultiModalityCausalLM.from_pretrained(endpoint, {
    ...options,
    device: {
      prepare_inputs_embeds: 'wasm',
      language_model: 'webgpu',
      lm_head: 'webgpu',
      gen_head: 'webgpu',
      gen_img_embeds: 'webgpu',
      image_decode: 'webgpu'
    },
    dtype: {
      prepare_inputs_embeds: 'q4',
      language_model: fp16 ? 'q4f16' : 'q4',
      lm_head: fp16 ? 'fp16' : 'fp32',
      gen_head: fp16 ? 'fp16' : 'fp32',
      gen_img_embeds: fp16 ? 'fp16' : 'fp32',
      image_decode: 'fp32'
    }
  });
  try {
    onReady?.();
    const inputs = await processor([{ role: '<|User|>', content: prompt }], {
      chat_template: 'text_to_image'
    });
    const total = processor.num_image_tokens;
    let completed = -1;
    let lastUpdate = 0;
    class ImageProgress extends BaseStreamer {
      put() {
        completed++;
        const now = performance.now();
        if (completed === 0 || completed === total || now - lastUpdate >= 500) {
          onProgress(completed, total);
          lastUpdate = now;
        }
      }
      end() {}
    }
    onProgress(0, total);
    const [image] = await model.generate_images({
      ...inputs,
      min_new_tokens: total,
      max_new_tokens: total,
      do_sample: true,
      streamer: new ImageProgress()
    });
    if (!image) throw new Error('浏览器模型没有生成图片');
    const output = await image.toBlob('image/png');
    if (!output.size || output.type !== 'image/png') throw new Error('浏览器模型没有返回有效 PNG');
    return output;
  } finally {
    await model.dispose();
  }
}
