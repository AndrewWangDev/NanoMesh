// public/local-runner.js
// Dedicated Web Worker for In-Browser Local Model Inference via Transformers.js (WebGPU/Wasm)

let generatorPromise = null;
let currentLoadedEndpoint = null;
let currentLoadedRevision = null;
let currentTask = null;
let currentLoadedDevice = null;

async function getGenerator(modelEndpoint, revision, onProgress, forceDevice = null, task = 'text-generation') {
  if (generatorPromise && currentTask === task && currentLoadedEndpoint === modelEndpoint && currentLoadedRevision === revision && (!forceDevice || currentLoadedDevice === forceDevice)) {
    return await generatorPromise;
  }

  currentTask = task;
  currentLoadedEndpoint = modelEndpoint;
  currentLoadedRevision = revision;
  generatorPromise = (async () => {
    // Load same-origin vendored polyfill & Transformers.js v3.8.1 runtime (M-07a)
    if (typeof globalThis.Float16Array === 'undefined') {
      const { Float16Array } = await import('/vendor/float16/float16.mjs');
      globalThis.Float16Array = Float16Array;
    }
    const { pipeline, env, TextStreamer } = await import('/vendor/transformers/transformers.min.js');

    // Configure Transformers.js environment
    env.allowLocalModels = false;
    env.useBrowserCache = !revision;
    env.useCustomCache = false;
    env.customCache = null;
    if (revision && typeof caches !== 'undefined') {
      try {
        const cache = await caches.open('transformers-cache');
        const prefix = `${env.remoteHost}${modelEndpoint}/resolve/${revision}/`;
        // Ignore the revisionless local-path key checked first by Transformers.js.
        env.customCache = {
          match: key => key.startsWith(prefix) ? cache.match(key) : undefined,
          put: (key, response) => key.startsWith(prefix) ? cache.put(key, response) : undefined
        };
        env.useCustomCache = true;
      } catch (error) {
        console.warn('[LocalRunner] Model cache unavailable:', error);
      }
    }
    const modelOptions = revision ? { revision } : {};
    if (env.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = '/vendor/transformers/';
    }

    let gen = null;
    let usedDevice = 'wasm';

    if (forceDevice === 'wasm') {
      console.log('[LocalRunner] Forcing CPU Wasm pipeline with q4 quantization...');
      usedDevice = 'wasm';
      try {
        if (env.backends?.onnx?.wasm) {
          env.backends.onnx.wasm.numThreads = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
        }
      } catch (threadErr) {}

      gen = await pipeline(task, modelEndpoint, {
        ...modelOptions,
        ...(task === 'text-generation' ? {dtype: 'q4'} : {}),
        device: 'wasm',
        progress_callback: onProgress
      });
      currentLoadedDevice = usedDevice;
      return { gen, TextStreamer, usedDevice, pipeline, env };
    }

    // 1. Probe for WebGPU and shader-f16 support
    let hasWebGPU = false;
    let hasF16 = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.gpu) {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) {
          hasWebGPU = true;
          hasF16 = adapter.features ? adapter.features.has('shader-f16') : false;
        }
      }
    } catch (probeErr) {
      console.warn('[LocalRunner] WebGPU capability probe warning:', probeErr);
    }

    console.log(`[LocalRunner] GPU Capability Probe: WebGPU=${hasWebGPU}, shader-f16=${hasF16}`);

    // 2. Try WebGPU with q4 directly (avoid q4f16 LayerNorm precision corruption on small models like SmolLM2-135M)
    if (hasWebGPU) {
      try {
        console.log('[LocalRunner] Allocating WebGPU pipeline with q4 precision...');
        gen = await pipeline(task, modelEndpoint, {
          ...modelOptions,
          ...(task === 'text-generation' ? {dtype: 'q4'} : {}),
          device: 'webgpu',
          progress_callback: onProgress
        });
        usedDevice = 'webgpu';
      } catch (gpuQ4Err) {
        console.warn('[LocalRunner] WebGPU q4 allocation failed, falling back to Wasm CPU:', gpuQ4Err);
        gen = null;
      }
    }

    // 3. Fallback to CPU Wasm SIMD execution for environments lacking WebGPU support
    if (!gen) {
      console.log('[LocalRunner] Allocating CPU Wasm pipeline with q4 quantization...');
      usedDevice = 'wasm';
      try {
        if (env.backends?.onnx?.wasm) {
          env.backends.onnx.wasm.numThreads = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
        }
      } catch (threadErr) {}

      gen = await pipeline(task, modelEndpoint, {
        ...modelOptions,
        ...(task === 'text-generation' ? {dtype: 'q4'} : {}),
        device: 'wasm',
        progress_callback: onProgress
      });
    }

    currentLoadedDevice = usedDevice;
    return { gen, TextStreamer, usedDevice, pipeline, env };
  })();

  const pending = generatorPromise;
  try {
    return await pending;
  } catch (err) {
    if (generatorPromise === pending) {
      generatorPromise = null;
      currentLoadedEndpoint = null;
      currentLoadedRevision = null;
      currentLoadedDevice = null;
    }
    throw err;
  }
}

function encodeWave(samples, sampleRate) {
  if (!samples?.length || !Number.isInteger(sampleRate) || sampleRate <= 0) throw new Error('本地模型没有产生有效音频');
  const buffer = new ArrayBuffer(44 + 2 * samples.length);
  const view = new DataView(buffer);
  const tag = (offset, name) => [...name].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  tag(0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, buffer.byteLength - 44, true);
  samples.forEach((value, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, value)) * 32767, true));
  return new Blob([buffer], {type: 'audio/wav'});
}

self.onmessage = async (e) => {
  const { type, payload } = e.data || {};

  if (type === 'GENERATE') {
    const { role_id, model_id, endpoint, browser_revision: revision = null, system_prompt, user_prompt } = payload;
    const forceDevice = payload.forceDevice === 'wasm' ? 'wasm' : null;
    const startTime = performance.now();
    let targetEndpoint = endpoint || 'onnx-community/SmolLM2-135M-Instruct-ONNX-GQA';
    if (!revision && (targetEndpoint === 'onnx-community/SmolLM2-135M-Instruct' || targetEndpoint.endsWith('SmolLM2-135M-Instruct'))) {
      targetEndpoint = 'onnx-community/SmolLM2-135M-Instruct-ONNX-GQA';
    }

    try {
      if (revision && !/^[a-f0-9]{40}$/.test(revision)) throw new Error('无效的浏览器模型提交版本');
      const files = new Map();
      let loadedBytes = 0;
      let readyFiles = 0;
      let lastReportTime = 0;
      const onProgress = ({ status, name, file, loaded }) => {
        if (!file || (status !== 'progress' && status !== 'done')) return;
        const key = JSON.stringify([name, file]);
        const entry = files.get(key) || { bytes: 0, ready: false };
        const bytes = Number.isFinite(loaded) ? Math.max(entry.bytes, loaded) : entry.bytes;
        loadedBytes += bytes - entry.bytes;
        entry.bytes = bytes;
        if (status === 'done' && !entry.ready) {
          entry.ready = true;
          readyFiles++;
        }
        files.set(key, entry);
        const now = performance.now();
        if (status === 'done' || now - lastReportTime > 80) {
          self.postMessage({ type: 'DOWNLOAD_PROGRESS', role_id, model_id, loadedBytes, readyFiles });
          lastReportTime = now;
        }
      };
      const onModelReady = () => self.postMessage({ type: 'MODEL_READY', role_id, model_id });

      const media = payload.attachment;
      const outputModality = (payload.outputs || []).find(m => m === 'image' || m === 'audio');
      if (!media && payload.inputs?.some(m => m === 'image' || m === 'audio')) throw new Error('本地感知节点缺少媒体');
      if (outputModality === 'image' && !media) {
        self.postMessage({ type: 'IMAGE_GENERATION_PROGRESS', role_id, model_id, completed: 0, total: 0 });
        const { generateTextImage } = await import('./local-image-generation.js?v=20261203-browser3');
        if (forceDevice) throw new Error('浏览器端文生图需要 WebGPU');
        const previous = generatorPromise;
        generatorPromise = null;
        if (previous) await (await previous).gen.dispose();
        const outputBlob = await generateTextImage(targetEndpoint, user_prompt, onProgress, (completed, total) => {
          self.postMessage({ type: 'IMAGE_GENERATION_PROGRESS', role_id, model_id, completed, total });
        }, onModelReady);
        self.postMessage({
          type: 'GENERATE_COMPLETE', role_id, model_id, output: '生成图像',
          outputBlob, outputModality, device: 'webgpu', duration_ms: Math.round(performance.now() - startTime),
          actual_input_channels: {
            used_prompt: Boolean(String(user_prompt || '').trim()),
            used_media_modality: null
          }
        });
        return;
      }
      if (media || outputModality) {
        const task = outputModality === 'audio' ? 'text-to-speech'
          : outputModality === 'image' ? 'image-to-image'
          : media.modality === 'audio' ? 'automatic-speech-recognition' : 'image-to-text';
        if (outputModality === 'image' && media?.modality !== 'image') throw new Error('此浏览器模型需要原图才能生成图片');
        const input = media?.modality === 'audio' ? media.samples : media ? await createImageBitmap(media.blob) : user_prompt;
        let image;
        try {
          if (media?.modality === 'image') {
            const canvas = new OffscreenCanvas(input.width, input.height);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(input, 0, 0);
            const pixels = ctx.getImageData(0, 0, input.width, input.height);
            const {RawImage} = await import('/vendor/transformers/transformers.min.js');
            image = new RawImage(pixels.data, input.width, input.height, 4).rgb();
          }
          const runner = await getGenerator(targetEndpoint, revision, onProgress, forceDevice, task);
           onModelReady();
          let result;
          try { result = await runner.gen(image || input); }
          catch (err) {
            if (runner.usedDevice !== 'webgpu') throw err;
            // Transformers.js 3.8.1 keeps the rejected inference Promise in this Worker.
            self.postMessage({ type: 'RETRY_IN_WASM' });
            return;
          }
          const value = Array.isArray(result) ? result[0] : result;
          let outputBlob;
          if (outputModality === 'image') {
            const rgba = value.rgba();
            const canvas = new OffscreenCanvas(rgba.width, rgba.height);
            canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height), 0, 0);
            outputBlob = await canvas.convertToBlob({type: 'image/png'});
          } else if (outputModality === 'audio') {
            outputBlob = encodeWave(value.audio, value.sampling_rate);
          }
          const output = outputModality === 'image' ? '生成图像'
            : outputModality === 'audio' ? '生成音频' : value?.generated_text || value?.text;
          if (!output?.trim()) throw new Error('本地感知模型没有产生文本');
          const actualInputChannels = media?.modality === 'audio'
            ? { used_prompt: false, used_media_modality: 'audio' }
            : media?.modality === 'image'
              ? { used_prompt: false, used_media_modality: 'image' }
              : { used_prompt: Boolean(String(user_prompt || '').trim()), used_media_modality: null };
          self.postMessage({type:'TEXT_CHUNK',role_id,model_id,chunk:output,device:runner.usedDevice});
          self.postMessage({type:'GENERATE_COMPLETE',role_id,model_id,output,outputBlob,outputModality,device:runner.usedDevice,duration_ms:Math.round(performance.now()-startTime),actual_input_channels:actualInputChannels});
          return;
        } finally { if (media?.modality === 'image') input.close(); }
      }
      const { gen, TextStreamer, usedDevice } = await getGenerator(targetEndpoint, revision, onProgress, forceDevice);
      onModelReady();

      // Report actual model load/init duration before starting token generation
      self.postMessage({
        type: 'COMPILING_PIPELINE',
        role_id,
        model_id,
        device: usedDevice,
        duration_ms: Math.round(performance.now() - startTime)
      });

      // Sanitize verbose system prompt for lightweight in-browser model while preserving explicit language constraints
      let cleanSystemPrompt = (system_prompt || '').trim();
      if (cleanSystemPrompt.includes('【核心执行守则】') || cleanSystemPrompt.length > 200) {
        let langHint = '';
        if (cleanSystemPrompt.includes('始终使用规范清晰的中文回复')) {
          langHint = ' Always reply in clear, concise Chinese.';
        } else if (cleanSystemPrompt.includes('Always reply in fluent, natural English')) {
          langHint = ' Always reply in fluent, natural English.';
        } else if (cleanSystemPrompt.includes('必须严格使用该语言回复')) {
          langHint = ' Follow the exact output language requested by the user.';
        }
        cleanSystemPrompt = `You are a helpful, direct, and concise AI assistant. Directly fulfill the user request without repeating the prompt or adding conversational fluff.${langHint}`;
      }

      // Prepare conversation messages
      const messages = [
        { role: 'system', content: cleanSystemPrompt || 'You are SmolLM2, a fast and helpful AI assistant.' },
        { role: 'user', content: user_prompt }
      ];

      // Format prompt using tokenizer chat template
      let promptText = '';
      try {
        if (gen.tokenizer && typeof gen.tokenizer.apply_chat_template === 'function') {
          promptText = gen.tokenizer.apply_chat_template(messages, {
            tokenize: false,
            add_generation_prompt: true
          });
        }
      } catch (tmplErr) {
        console.warn('[LocalRunner] apply_chat_template fallback:', tmplErr);
      }

      if (!promptText) {
        promptText = `<|im_start|>system\n${cleanSystemPrompt}\n<|im_end|>\n<|im_start|>user\n${user_prompt}<|im_end|>\n<|im_start|>assistant\n`;
      }

      let fullGeneratedText = '';

      // Stream tokens using a fresh TextStreamer
      const streamer = new TextStreamer(gen.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (chunk) => {
          if (chunk) {
            fullGeneratedText += chunk;
            self.postMessage({
              type: 'TEXT_CHUNK',
              role_id,
              model_id,
              chunk,
              device: usedDevice
            });
          }
        }
      });

      const generationOptions = {
        max_new_tokens: 384,
        do_sample: false,
        repetition_penalty: 1.1
      };

      let output = null;
      try {
        output = await gen(promptText, {
          ...generationOptions,
          streamer
        });
      } catch (genErr) {
        console.warn('[LocalRunner] Primary generation attempt failed:', genErr);

        if (usedDevice === 'webgpu' && !fullGeneratedText) {
          self.postMessage({ type: 'RETRY_IN_WASM' });
          return;
        }
        throw genErr;
      }

      const totalDuration = Math.round(performance.now() - startTime);

      // Clean up any remaining output
      if (!fullGeneratedText && output && output[0]?.generated_text) {
        let text = output[0].generated_text;
        if (typeof text === 'string') {
          if (text.startsWith(promptText)) {
            text = text.slice(promptText.length);
          }
          text = text.replace(/<\|im_end\|>.*$/s, '').trim();
        } else if (Array.isArray(text)) {
          text = text[text.length - 1]?.content || '';
        }
        fullGeneratedText = text;
        self.postMessage({
          type: 'TEXT_CHUNK',
          role_id,
          model_id,
          chunk: text,
          device: usedDevice
        });
      }

      // Remove any trailing ChatML end markers if leaked
      if (fullGeneratedText) {
        fullGeneratedText = fullGeneratedText.replace(/<\|im_end\|>/g, '').trim();
      }

      self.postMessage({
        type: 'GENERATE_COMPLETE',
        role_id,
        model_id,
        output: fullGeneratedText,
        duration_ms: totalDuration,
        device: usedDevice,
        actual_input_channels: {
          used_prompt: Boolean(String(user_prompt || '').trim()),
          used_media_modality: null
        }
      });

    } catch (err) {
      console.error('[LocalRunner] Local in-browser inference error:', err);
      self.postMessage({
        type: 'ERROR',
        role_id,
        model_id,
        error: err.message || 'Local execution failed'
      });
    }
  }
};
