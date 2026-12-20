/**
 * 无字幕视频 AI 音轨语音转写引擎（Speech-to-Text）
 *
 * 用于「有英文音轨但无任何字幕轨」的视频（如 X 无字幕推文视频）：
 *  1) 支持标准 OpenAI Whisper 兼容接口 POST {baseUrl}/audio/transcriptions
 *     （兼容 OpenAI whisper-1 / gpt-4o-mini-transcribe、Groq whisper-large-v3-turbo、
 *       SiliconFlow SenseVoiceSmall、本地 Faster-Whisper 等，支持 verbose_json / srt / json 自动降级）
 *  2) 支持多模态大模型音频理解 POST {baseUrl}/chat/completions (input_audio)
 *     及 Google Gemini generateContent (inlineData) 自动回退 —— 用户若已配置 Gemini 或多模态大模型，
 *     无需额配 Whisper Key 即可直接从音轨提取带精确时间戳的英文字幕！
 */

import { parseAnySubtitle } from './subtitle-parser.js';

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function stripCodeFence(s) {
  return String(s || '')
    .replace(/^\s*```(?:json|srt|vtt)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

export function resolveSttEndpointConfig(settings) {
  const stt = settings?.stt || {};
  const llm = settings?.engines?.llm || {};

  if (stt.enabled === false) {
    throw new Error('已在设置中关闭「无字幕视频 AI 语音识别」，可在高级设置中开启或手动导入本地字幕');
  }

  if (stt.provider === 'custom') {
    const baseUrl = String(stt.baseUrl || '').trim().replace(/\/+$/, '');
    const apiKey = String(stt.apiKey || '').trim();
    const model = String(stt.model || 'whisper-1').trim();
    if (!baseUrl || !apiKey) {
      throw new Error('该视频无自带字幕轨：你选择了「独立语音识别 API」，请先在高级设置中填写语音识别 API 地址与 Key');
    }
    return { mode: 'custom', baseUrl, apiKey, model };
  }

  // 默认 'auto'：优先复用已配置的大模型 API，若大模型未填 Key 但填了 stt.apiKey 则用 stt
  const llmBase = String(llm.baseUrl || '').trim().replace(/\/+$/, '');
  const llmKey = String(llm.apiKey || '').trim();
  if (llmBase && llmKey) {
    return {
      mode: 'auto-llm',
      baseUrl: llmBase,
      apiKey: llmKey,
      chatModel: String(llm.model || 'gpt-4o-mini').trim(),
      whisperModel: 'whisper-1'
    };
  }

  const sttBase = String(stt.baseUrl || '').trim().replace(/\/+$/, '');
  const sttKey = String(stt.apiKey || '').trim();
  if (sttBase && sttKey) {
    return {
      mode: 'custom',
      baseUrl: sttBase,
      apiKey: sttKey,
      model: String(stt.model || 'whisper-large-v3-turbo').trim()
    };
  }

  throw new Error(
    '该视频只有音轨、无自带字幕。请在「高级设置」中配置大模型 API（如 Gemini / OpenAI）或填写「无字幕视频语音识别 API」（如 Groq 免费 Whisper）以自动提取字幕。'
  );
}

/**
 * 当某些精简 STT 接口仅返回整段纯文本（无分段时间戳）时，按句读与字符比例分配时间轴
 */
function splitPlainTextToTimedCues(text, offsetMs, durationMs) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean
    .split(/(?<=[.?!。？！])\s+|,\s+(?=[A-Z])/g)
    .map((s) => s.trim())
    .filter(Boolean);
  const parts = sentences.length ? sentences : [clean];
  const totalChars = Math.max(1, parts.reduce((sum, p) => sum + p.length, 0));
  const totalDur = Math.max(parts.length * 1500, Number(durationMs) || parts.length * 3000);

  let cursorMs = offsetMs;
  return parts.map((p, idx) => {
    const share = Math.max(600, Math.round((p.length / totalChars) * totalDur));
    const startMs = cursorMs;
    const endMs = idx === parts.length - 1 ? offsetMs + totalDur : startMs + share;
    cursorMs = endMs;
    return { startMs, endMs, text: p };
  });
}

/* ------------------------------------------------------------------ */
/* 协议 1：OpenAI Whisper 兼容 /audio/transcriptions                   */
/* ------------------------------------------------------------------ */
function buildTranscriptionsUrl(baseUrl) {
  if (/\/audio\/transcriptions$/i.test(baseUrl)) return baseUrl;
  const root = baseUrl.replace(/\/chat\/completions$/i, '');
  return `${root}/audio/transcriptions`;
}

async function transcribeViaWhisperApi({ slice, cfg, model, signal }) {
  const url = buildTranscriptionsUrl(cfg.baseUrl);
  const bytes = base64ToUint8Array(slice.base64);
  const blob = new Blob([bytes], { type: slice.mimeType || 'audio/wav' });
  const filename = `audio.${slice.ext || 'wav'}`;

  // 优先请求 verbose_json 获取精确分段时间戳；若兼容服务不支持 verbose_json 则自动降级 json
  for (const fmt of ['verbose_json', 'json']) {
    const form = new FormData();
    form.append('file', blob, filename);
    form.append('model', model || 'whisper-1');
    form.append('response_format', fmt);

    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
      signal
    });

    if (!res.ok) {
      const errText = (await res.text().catch(() => '')).slice(0, 220);
      // 若是 verbose_json 参数不被部分兼容网关支持（400），自动试下一次 json
      if (fmt === 'verbose_json' && res.status === 400 && /response_format|verbose_json/i.test(errText)) {
        continue;
      }
      const err = new Error(`语音识别接口返回 HTTP ${res.status}：${errText || '不支持该端点'}`);
      err.status = res.status;
      throw err;
    }

    const rawText = await res.text();
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      // 部分网关可能直接返回 SRT/VTT 文本
      const parsed = parseAnySubtitle(rawText);
      if (parsed.length) {
        return parsed.map((c) => ({
          startMs: slice.offsetMs + c.startMs,
          endMs: slice.offsetMs + c.endMs,
          text: c.text
        }));
      }
    }

    if (Array.isArray(data?.segments) && data.segments.length) {
      return data.segments
        .map((seg) => ({
          startMs: slice.offsetMs + Math.max(0, Math.round((Number(seg.start) || 0) * 1000)),
          endMs: slice.offsetMs + Math.max(200, Math.round((Number(seg.end) || 0) * 1000)),
          text: String(seg.text || '').trim()
        }))
        .filter((c) => c.text);
    }

    if (typeof data?.text === 'string' && data.text.trim()) {
      return splitPlainTextToTimedCues(data.text, slice.offsetMs, slice.durationMs);
    }

    return [];
  }
  return [];
}

/* ------------------------------------------------------------------ */
/* 协议 2：多模态大模型音频理解（Chat input_audio & Gemini inlineData） */
/* ------------------------------------------------------------------ */
function buildChatUrl(baseUrl) {
  if (/\/chat\/completions$/i.test(baseUrl)) return baseUrl;
  return `${baseUrl}/chat/completions`;
}

const MULTIMODAL_TRANSCRIBE_PROMPT = [
  'Transcribe all spoken speech in this audio clip into English subtitles with accurate timestamps (in seconds, relative to 0.0 at the start of this clip).',
  'Output STRICTLY a JSON object in this format and nothing else:',
  '{"segments":[{"s":0.0,"e":3.2,"t":"First spoken sentence."},{"s":3.3,"e":6.8,"t":"Second spoken sentence."}]}',
  'If there is no speech at all, output {"segments":[]}.'
].join('\n');

function parseMultimodalSegments(content, slice) {
  const clean = stripCodeFence(content);
  let parsed = null;
  try {
    parsed = JSON.parse(clean);
  } catch {
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(clean.slice(start, end + 1)); } catch {}
    }
  }

  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.segments) ? parsed.segments : null;
  if (Array.isArray(arr)) {
    return arr
      .map((it) => {
        const s = Number(it.s ?? it.start) || 0;
        const e = Number(it.e ?? it.end) || s + 2.5;
        return {
          startMs: slice.offsetMs + Math.max(0, Math.round(s * 1000)),
          endMs: slice.offsetMs + Math.max(Math.round(s * 1000) + 300, Math.round(e * 1000)),
          text: String(it.t ?? it.text ?? '').trim()
        };
      })
      .filter((c) => c.text);
  }

  const subParsed = parseAnySubtitle(clean);
  if (subParsed.length) {
    return subParsed.map((c) => ({
      startMs: slice.offsetMs + c.startMs,
      endMs: slice.offsetMs + c.endMs,
      text: c.text
    }));
  }

  return splitPlainTextToTimedCues(clean, slice.offsetMs, slice.durationMs);
}

async function transcribeViaGeminiNative({ slice, apiKey, model, signal }) {
  const cleanModel = String(model || 'gemini-2.5-flash').replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [
      {
        parts: [
          { text: MULTIMODAL_TRANSCRIBE_PROMPT },
          {
            inlineData: {
              mimeType: slice.mimeType || 'audio/wav',
              data: slice.base64
            }
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json'
    }
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`Gemini 音频转写返回 HTTP ${res.status}：${detail}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return parseMultimodalSegments(text, slice);
}

async function transcribeViaMultimodalChat({ slice, cfg, model, signal }) {
  const isGeminiHost = /generativelanguage\.googleapis\.com/i.test(cfg.baseUrl);
  if (isGeminiHost) {
    try {
      return await transcribeViaGeminiNative({ slice, apiKey: cfg.apiKey, model, signal });
    } catch {
      /* 若原生路径受阻则继续尝试 OpenAI 兼容 input_audio */
    }
  }

  const url = buildChatUrl(cfg.baseUrl);
  const format = (slice.ext || 'wav').toLowerCase() === 'mp3' ? 'mp3' : 'wav';
  const body = {
    model: model || 'gpt-4o-audio-preview',
    temperature: 0.1,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: MULTIMODAL_TRANSCRIBE_PROMPT },
          {
            type: 'input_audio',
            input_audio: {
              data: slice.base64,
              format
            }
          }
        ]
      }
    ]
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`
    },
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(
      `当前大模型（${model}）不支持音频输入（HTTP ${res.status}）。请在高级设置「无字幕视频语音识别 (STT)」中配置支持语音识别的接口（如 Groq 免费 Whisper / Gemini / OpenAI）。详情：${detail}`
    );
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content ?? '';
  return parseMultimodalSegments(content, slice);
}

/* ------------------------------------------------------------------ */
/* 对外主入口：多切片音轨顺序/并发转写                                  */
/* ------------------------------------------------------------------ */
export async function transcribeAudioSlices({ slices, settings, onProgress, signal }) {
  if (!Array.isArray(slices) || !slices.length) {
    throw new Error('提取到的音频切片为空');
  }
  const cfg = resolveSttEndpointConfig(settings);
  const allCues = [];

  for (let i = 0; i < slices.length; i += 1) {
    if (signal?.aborted) throw new Error('语音识别已取消');
    const slice = slices[i];
    onProgress?.({ doneSlices: i, totalSlices: slices.length });

    let cues = [];
    if (cfg.mode === 'custom') {
      const isMultimodalModel = /gemini|gpt-4o-audio|omni|qwen.*audio/i.test(cfg.model) && !/whisper|transcribe|sensevoice/i.test(cfg.model);
      cues = isMultimodalModel
        ? await transcribeViaMultimodalChat({ slice, cfg, model: cfg.model, signal })
        : await transcribeViaWhisperApi({ slice, cfg, model: cfg.model, signal });
    } else {
      // auto-llm 模式：若模型名是 Gemini 或多模态 audio 模型，优先走多模态音频理解；否则先试 /audio/transcriptions，404/400 再回退多模态
      const preferMultimodal =
        /generativelanguage\.googleapis\.com/i.test(cfg.baseUrl) ||
        /gemini|audio|omni/i.test(cfg.chatModel);

      if (preferMultimodal) {
        cues = await transcribeViaMultimodalChat({ slice, cfg, model: cfg.chatModel, signal });
      } else {
        try {
          cues = await transcribeViaWhisperApi({ slice, cfg, model: cfg.whisperModel, signal });
        } catch (whisperErr) {
          if (signal?.aborted) throw whisperErr;
          cues = await transcribeViaMultimodalChat({ slice, cfg, model: cfg.chatModel, signal });
        }
      }
    }

    allCues.push(...cues);
    onProgress?.({ doneSlices: i + 1, totalSlices: slices.length });
  }

  return allCues;
}
