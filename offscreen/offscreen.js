/**
 * LinguaFlow 内置免 Key 浏览器本地 Whisper 语音识别引擎 (Chrome MV3 Offscreen Document)
 *
 * 基于 Transformers.js (ONNX Runtime Web SIMD) 在本地运行量化版 Xenova/whisper-tiny.en：
 *  - 无需用户申请或配置任何语音识别 API Key，开箱即用；
 *  - 模型权重 (~39MB) 首次按需从 HuggingFace / HF-Mirror 下载并永久缓存在浏览器 Cache Storage 中；
 *  - 直接消费 x-main-hook 重采样好的 16kHz 16-bit 单声道 PCM WAV，输出带精确时间戳的英文字幕片段。
 */
import { pipeline, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('offscreen/vendor/');
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.proxy = false;

const MODEL_ID = 'Xenova/whisper-tiny.en';
let asrPromise = null;
let selectedHostChecked = false;

async function ensureReachableModelHost() {
  if (selectedHostChecked) return;
  selectedHostChecked = true;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const probe = await fetch(`https://huggingface.co/${MODEL_ID}/resolve/main/config.json`, {
      method: 'HEAD',
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (probe.ok) {
      env.remoteHost = 'https://huggingface.co/';
      return;
    }
  } catch {
    /* huggingface.co 不可直连时自动切换国内高速镜像 hf-mirror.com */
  }
  env.remoteHost = 'https://hf-mirror.com/';
}

function reportProgress(requestId, payload) {
  chrome.runtime
    .sendMessage({
      type: 'LT_OFFSCREEN_STT_PROGRESS',
      requestId,
      ...payload
    })
    .catch(() => {});
}

async function getWhisperPipeline(requestId) {
  if (!asrPromise) {
    asrPromise = (async () => {
      await ensureReachableModelHost();
      const fileProgress = new Map();
      return pipeline('automatic-speech-recognition', MODEL_ID, {
        quantized: true,
        progress_callback: (info) => {
          if (info?.status === 'progress' && info.file) {
            fileProgress.set(info.file, {
              loaded: Number(info.loaded) || 0,
              total: Number(info.total) || 0
            });
            let loadedSum = 0;
            let totalSum = 0;
            for (const v of fileProgress.values()) {
              loadedSum += v.loaded;
              totalSum += v.total;
            }
            const pct = totalSum > 0 ? Math.min(99, Math.round((loadedSum / totalSum) * 100)) : Math.round(info.progress || 0);
            reportProgress(requestId, {
              phase: 'model-loading',
              percent: pct,
              detail: `首次下载内置离线语音识别模型 (${pct}%，完成后永久缓存)…`
            });
          } else if (info?.status === 'ready') {
            reportProgress(requestId, {
              phase: 'transcribing',
              percent: 100,
              detail: '内置 Whisper 模型已就绪，正在识别英文音轨…'
            });
          }
        }
      });
    })().catch((err) => {
      asrPromise = null;
      throw err;
    });
  }
  return asrPromise;
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * 将 16kHz 16-bit 单声道 PCM WAV 快速解包为 Float32Array [-1, 1]；
 * 若非标准 16kHz PCM WAV，则回退使用 WebAudio OfflineAudioContext 解码重采样。
 */
async function decodeSliceToFloat32At16k(slice) {
  const bytes = base64ToUint8(slice.base64);
  if (bytes.byteLength > 44) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const isRiff =
      view.getUint8(0) === 0x52 && // R
      view.getUint8(1) === 0x49 && // I
      view.getUint8(2) === 0x46 && // F
      view.getUint8(3) === 0x46;   // F
    const audioFormat = view.getUint16(20, true);
    const channels = view.getUint16(22, true);
    const sampleRate = view.getUint32(24, true);
    const bitsPerSample = view.getUint16(34, true);

    if (isRiff && audioFormat === 1 && channels === 1 && sampleRate === 16000 && bitsPerSample === 16) {
      // 查找 'data' chunk 起始位置
      let dataOffset = 44;
      let dataBytes = bytes.byteLength - 44;
      for (let pos = 12; pos + 8 <= Math.min(bytes.byteLength, 128); ) {
        const id = String.fromCharCode(
          view.getUint8(pos),
          view.getUint8(pos + 1),
          view.getUint8(pos + 2),
          view.getUint8(pos + 3)
        );
        const chunkSize = view.getUint32(pos + 4, true);
        if (id === 'data') {
          dataOffset = pos + 8;
          dataBytes = Math.min(chunkSize, bytes.byteLength - dataOffset);
          break;
        }
        pos += 8 + chunkSize;
      }
      const sampleCount = Math.floor(dataBytes / 2);
      const out = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i += 1) {
        out[i] = view.getInt16(dataOffset + i * 2, true) / 32768.0;
      }
      return out;
    }
  }

  // 兜底：对原始 mp4 / m4a / 其他采样率音频用 WebAudio 重采样至 16kHz 单声道
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  const OfflineCtx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  const ctx = new AudioCtx();
  try {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const decoded = await ctx.decodeAudioData(ab);
    const targetRate = 16000;
    const frames = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineCtx(1, frames, targetRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  } finally {
    try { await ctx.close(); } catch {}
  }
}

async function handleLocalTranscribe({ requestId, slices }) {
  const asr = await getWhisperPipeline(requestId);
  const allCues = [];

  for (let i = 0; i < slices.length; i += 1) {
    const slice = slices[i];
    reportProgress(requestId, {
      phase: 'transcribing',
      doneSlices: i,
      totalSlices: slices.length,
      detail:
        slices.length > 1
          ? `内置 Whisper 正在识别音轨分段 (${i + 1}/${slices.length})…`
          : '内置 Whisper 正在本地识别视频英文音轨…'
    });

    const pcm16k = await decodeSliceToFloat32At16k(slice);
    const output = await asr(pcm16k, {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: true
    });

    const offsetMs = Number(slice.offsetMs) || 0;
    const sliceDurMs = Number(slice.durationMs) || Math.round((pcm16k.length / 16000) * 1000);
    const chunks = Array.isArray(output?.chunks) ? output.chunks : [];

    if (chunks.length) {
      for (const ch of chunks) {
        const text = String(ch.text || '')
          .replace(/\[(?:BLANK_AUDIO|MUSIC|APPLAUSE|SILENCE)\]/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!text) continue;
        const ts = Array.isArray(ch.timestamp) ? ch.timestamp : [0, null];
        const sMs = offsetMs + Math.max(0, Math.round((Number(ts[0]) || 0) * 1000));
        const rawEnd = ts[1] != null ? Math.round(Number(ts[1]) * 1000) : Math.min(sliceDurMs, (Number(ts[0]) || 0) * 1000 + 3500);
        const eMs = offsetMs + Math.max(Math.round((Number(ts[0]) || 0) * 1000) + 400, rawEnd);
        allCues.push({ startMs: sMs, endMs: eMs, text });
      }
    } else if (typeof output?.text === 'string' && output.text.trim()) {
      allCues.push({
        startMs: offsetMs,
        endMs: offsetMs + Math.max(1500, sliceDurMs),
        text: output.text.trim()
      });
    }
  }

  return allCues;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen' || msg?.type !== 'LT_OFFSCREEN_TRANSCRIBE') {
    return false;
  }
  handleLocalTranscribe(msg)
    .then((cues) => sendResponse({ ok: true, cues }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
