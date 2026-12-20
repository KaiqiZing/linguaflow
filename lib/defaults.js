/**
 * 全局默认配置 —— 供 service worker / popup / options 共享（ES Module）
 * content script 不直接引用本文件，而是通过 LT_GET_SETTINGS 消息从 SW 获取合并后的配置。
 */

export const DEFAULT_SETTINGS = {
  // 总开关
  enabled: true,

  // 翻译引擎：'google' 在线免费接口 | 'llm' 自定义大模型
  engine: 'google',

  // 目标语言，默认中文
  targetLang: 'zh-CN',
  // 源语言，auto 为自动检测
  sourceLang: 'auto',

  engines: {
    google: {
      endpoint: 'https://translate.googleapis.com/translate_a/single'
    },
    llm: {
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'gpt-4o-mini',
      // faithful 忠实直译 | natural 通顺自然 | subtitle 字幕口语化
      style: 'natural',
      // 单次请求最多送多少段
      maxBatch: 12
    }
  },

  // 无字幕视频音轨 AI 语音识别 (STT)
  stt: {
    enabled: true,
    // 'auto' 自动复用上方大模型 API（支持 Whisper /audio/transcriptions 及 Gemini/GPT-4o 多模态音频理解）
    // 'custom' 使用单独填写的语音识别 API（如 Groq 免费 Whisper / SiliconFlow SenseVoice / OpenAI Whisper）
    provider: 'auto',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: '',
    model: 'whisper-large-v3-turbo'
  },

  // 视频字幕翻译
  video: {
    enabled: true,
    // 自动识别站点（YouTube / Bilibili / Netflix…）
    autoDetect: true,
    showOriginal: true,
    fontSize: 20,
    opacity: 0.82,
    // 文本对齐：'center' 居中 | 'left' 左对齐
    textAlign: 'center',
    // 定位参考系：'viewport' 视口百分比 | 'player' 视频画面相对百分比
    anchorMode: 'viewport',
    // YouTube 字幕优先下载与提前批量翻译
    ytPretranslate: true,
    // 优先人工英文字幕，无人工字幕时自动使用英文自动生成字幕 (ASR)
    ytPreferManual: true,
    // 挂回预翻译字幕时自动隐藏 YouTube 原生字幕层，避免画面重叠
    ytHideNativeCC: true,
    // 预翻译单批条数（单批越大请求次数越少、段落内连贯性越好）
    ytBatchSize: 25,
    // 预翻译并发请求数（结合前后文滑窗并发加速）
    ytConcurrency: 3,
    // 本地缓存最多保留视频部数：0 为不限制，>0 时超出按最近使用时间 (LRU) 自动淘汰最旧视频
    cacheMaxVideos: 0,
    // 译文浮层位置：preset 为九宫格预设，x / y 为百分比（自定义/拖拽后写入）
    position: { preset: 'bottom-center', x: 50, y: 82, width: 62 },
    lockPosition: false
  }
};

/** 九宫格预设：x / y 均为视口百分比 */
export const POSITION_PRESETS = {
  'top-left': { label: '左上', x: 18, y: 14 },
  'top-center': { label: '上中', x: 50, y: 14 },
  'top-right': { label: '右上', x: 82, y: 14 },
  'middle-left': { label: '左中', x: 18, y: 50 },
  center: { label: '居中', x: 50, y: 50 },
  'middle-right': { label: '右中', x: 82, y: 50 },
  'bottom-left': { label: '左下', x: 18, y: 84 },
  'bottom-center': { label: '下中', x: 50, y: 84 },
  'bottom-right': { label: '右下', x: 82, y: 84 }
};

export const LANGUAGES = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'ru', label: 'Русский' }
];

export const STORAGE_KEY = 'lt_settings';

/** 深合并：对象递归覆盖，数组/基础类型直接替换 */
export function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export async function loadSettings() {
  const { [STORAGE_KEY]: stored } = await chrome.storage.local.get(STORAGE_KEY);
  const merged = deepMerge(DEFAULT_SETTINGS, stored || {});
  delete merged.selection;
  delete merged.page;
  return merged;
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = deepMerge(current, patch);
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}
