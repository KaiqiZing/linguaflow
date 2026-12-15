/**
 * 翻译核心：在线免费接口（Google gtx）与 OpenAI 兼容大模型接口
 * - 支持实时划词 / 整页短文本翻译（translateTexts）
 * - 支持视频整轨字幕带前后双向语境滑窗、紧凑编号对齐的高速批量预翻译（translateSubtitleBatch）
 * 只在 service worker 中运行，避免页面 CSP / CORS 限制。
 */

const DEFAULT_GOOGLE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const GOOGLE_CHUNK_CHARS = 1800;

/* ------------------------------------------------------------------ */
/* 内存短缓存（加速重复句）                                             */
/* ------------------------------------------------------------------ */

const CACHE_LIMIT = 4000;
const cache = new Map();

function cacheKey(engine, source, target, text) {
  return `${engine}|${source}|${target}|${text}`;
}

function cacheGet(k) {
  if (!cache.has(k)) return undefined;
  const v = cache.get(k);
  cache.delete(k);
  cache.set(k, v);
  return v;
}

function cacheSet(k, v) {
  if (cache.size >= CACHE_LIMIT) {
    const first = cache.keys().next().value;
    cache.delete(first);
  }
  cache.set(k, v);
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalize(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function chunkTexts(texts, maxChars) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const t of texts) {
    const len = t.length + 1;
    if (current.length && size + len > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(t);
    size += len;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

async function fetchWithRetry(url, options = {}, attempt = 0) {
  const res = await fetch(url, options);
  if (res.ok) return res;
  const retryable = res.status === 429 || res.status >= 500;
  if (retryable && attempt < 2 && !options.signal?.aborted) {
    await sleep(450 * (attempt + 1));
    return fetchWithRetry(url, options, attempt + 1);
  }
  return res;
}

/* ------------------------------------------------------------------ */
/* Google 在线翻译                                                      */
/* ------------------------------------------------------------------ */

async function googleOneShot(texts, source, target, endpoint = DEFAULT_GOOGLE_ENDPOINT, signal) {
  const q = texts.join('\n');
  const base = endpoint || DEFAULT_GOOGLE_ENDPOINT;
  const sep = base.includes('?') ? '&' : '?';
  const url =
    `${base}${sep}client=gtx&sl=${encodeURIComponent(source || 'auto')}` +
    `&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(q)}`;

  let res;
  try {
    res = await fetchWithRetry(url, { credentials: 'omit', signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(
      `在线翻译接口连接失败（${e?.message || '网络错误'}）。若当前网络无法访问 Google，请在设置中切换为「大模型翻译」引擎。`
    );
  }
  if (!res.ok) {
    throw new Error(`在线翻译接口返回 HTTP ${res.status}，请稍后重试或切换为大模型引擎`);
  }
  const data = await res.json();
  const segments = Array.isArray(data?.[0]) ? data[0] : [];
  const joined = segments.map((s) => (Array.isArray(s) ? s[0] || '' : '')).join('');
  const detected = typeof data?.[2] === 'string' ? data[2] : '';

  const lines = joined.split('\n');
  if (lines.length === texts.length) return { results: lines, detected };

  // 行数对不上（原文含换行、接口合并等）→ 逐条翻译兜底
  const results = [];
  for (const t of texts) {
    if (signal?.aborted) throw new Error('翻译已取消');
    const one = await googleOneShot([t], source, target, endpoint, signal);
    results.push(one.results[0] ?? t);
  }
  return { results, detected };
}

async function translateWithGoogle(texts, source, target, googleCfg = {}, signal) {
  const clean = texts.map(normalize);
  const endpoint = googleCfg?.endpoint || DEFAULT_GOOGLE_ENDPOINT;
  const out = [];
  let detected = '';
  for (const chunk of chunkTexts(clean, GOOGLE_CHUNK_CHARS)) {
    if (signal?.aborted) throw new Error('翻译已取消');
    const { results, detected: d } = await googleOneShot(chunk, source, target, endpoint, signal);
    if (d) detected = d;
    out.push(...results);
  }
  return { results: out, detected };
}

/* ------------------------------------------------------------------ */
/* 大模型翻译                                                           */
/* ------------------------------------------------------------------ */

const LANG_NAMES = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  ru: 'Русский'
};

const STYLE_RULES = {
  faithful: '忠实直译，保留原文结构与语序。',
  natural: '准确且通顺自然，符合母语表达习惯。',
  subtitle: '影视字幕风格：简练自然、口语流畅，单句紧凑易读。'
};

function buildSystemPrompt(source, target, style, count) {
  const targetName = LANG_NAMES[target] || target;
  const sourceName = source && source !== 'auto' ? LANG_NAMES[source] || source : '原文语言（自动识别）';
  return [
    `你是专业翻译引擎，负责把 ${sourceName} 翻译成${targetName}。`,
    `本次输入共 ${count} 段文本，顺序不可打乱。`,
    '输出必须是一个 JSON 对象：{"translations": ["译文1", "译文2", ...]}，',
    `数组长度必须严格等于 ${count}，与输入逐条一一对应。`,
    '除该 JSON 外不要输出任何内容（不要 Markdown 代码块、不要解释）。',
    '要求：',
    '1. 保留原文中的数字、单位、URL、代码片段、变量名、人名地名品牌名；',
    '2. 某段如果已经是目标语言，原样返回该段；',
    '3. 不要合并、拆分或省略任何一段；',
    `4. 翻译风格：${STYLE_RULES[style] || STYLE_RULES.natural}`
  ].join('\n');
}

/**
 * 紧凑型视频字幕预翻译 Prompt：
 * - 采用极简键值映射 {"0":"译文0","1":"译文1"}，比嵌套对象数组节省约 30% 输出结构 Token，显著降低生成耗时
 * - 利用 title + prev(上文) + next(下文) 双向语境保持跨批次连贯性
 */
function buildSubtitleSystemPrompt(source, target, style, count) {
  const targetName = LANG_NAMES[target] || target;
  const sourceName = source && source !== 'auto' ? LANG_NAMES[source] || source : 'English';
  return [
    `你是专业视频字幕译者，将连续的 ${sourceName} 字幕译为${targetName}。`,
    `只需翻译输入 JSON 中 lines 对象的 ${count} 条字幕（键为 "0" 到 "${count - 1}"）。`,
    'title（视频标题）、prev（紧邻上文）和 next（紧邻下文）仅供理解全片语境、指代与断句连贯，切勿输出。',
    `输出必须是紧凑 JSON 对象：{"0":"译文0","1":"译文1",...,"${count - 1}":"译文${count - 1}"}`,
    '要求：键名与 lines 严格一一对应，不漏译、不合并错位；保留专有名词与数字；',
    `风格：${STYLE_RULES[style || 'subtitle'] || STYLE_RULES.subtitle} 除 JSON 外不输出任何字符。`
  ].join('\n');
}

function stripCodeFence(s) {
  return String(s)
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

function tryParseJsonObjectOrArray(content) {
  const raw = stripCodeFence(content);
  const tryParse = (str) => {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
  };
  let parsed = tryParse(raw);
  if (!parsed) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) parsed = tryParse(raw.slice(start, end + 1));
  }
  if (!parsed) {
    const start = raw.indexOf('[');
    const end = raw.lastIndexOf(']');
    if (start >= 0 && end > start) parsed = tryParse(raw.slice(start, end + 1));
  }
  return { raw, parsed };
}

function parseTranslations(content) {
  const { raw, parsed } = tryParseJsonObjectOrArray(content);

  let arr = null;
  if (Array.isArray(parsed)) arr = parsed;
  else if (parsed && Array.isArray(parsed.translations)) arr = parsed.translations;
  else if (parsed && Array.isArray(parsed.items)) arr = parsed.items.map((x) => x?.t ?? x?.translation ?? x?.text ?? '');
  else if (parsed && Array.isArray(parsed.segments)) arr = parsed.segments.map((s) => (typeof s === 'string' ? s : s?.text || ''));
  else if (parsed && typeof parsed === 'object') {
    const firstArray = Object.values(parsed).find((v) => Array.isArray(v));
    if (firstArray) arr = firstArray;
  }

  if (!arr) {
    const lines = raw.split('\n').map((l) => l.replace(/^\s*[-\d.*)\]]+\s*/, '').trim()).filter(Boolean);
    arr = lines;
  }

  return arr.map((v) => (typeof v === 'string' ? v : v == null ? '' : String(v.t ?? v.text ?? v.translation ?? '')));
}

function parseIndexedSubtitleTranslations(content, count) {
  const { parsed } = tryParseJsonObjectOrArray(content);
  const out = new Array(count).fill('');

  // 1. 优先匹配紧凑键值映射 {"0": "译文0", "1": "译文1"} 或 {"lines": {"0": "..."}}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const mapCandidate =
      parsed.lines && typeof parsed.lines === 'object' && !Array.isArray(parsed.lines)
        ? parsed.lines
        : parsed;

    let hitMap = false;
    for (let i = 0; i < count; i += 1) {
      if (Object.prototype.hasOwnProperty.call(mapCandidate, String(i))) {
        const val = mapCandidate[String(i)];
        out[i] = String(typeof val === 'string' ? val : val?.t ?? val?.text ?? '').trim();
        if (out[i]) hitMap = true;
      }
    }
    if (hitMap) return out;
  }

  // 2. 兼容 {"items": [{"i": 0, "t": "..."}]} 或数组格式
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.translations)
        ? parsed.translations
        : null;

  if (Array.isArray(list)) {
    let usedIndex = false;
    for (const entry of list) {
      if (entry && typeof entry === 'object' && Number.isInteger(Number(entry.i))) {
        const idx = Number(entry.i);
        if (idx >= 0 && idx < count) {
          out[idx] = String(entry.t ?? entry.translation ?? entry.text ?? '').trim();
          usedIndex = true;
        }
      }
    }
    if (usedIndex) return out;

    if (list.length === count) {
      for (let i = 0; i < count; i += 1) {
        const v = list[i];
        out[i] = String(typeof v === 'string' ? v : v?.t ?? v?.translation ?? v?.text ?? '').trim();
      }
      return out;
    }
  }

  const fallback = parseTranslations(content);
  if (fallback.length === count) {
    for (let i = 0; i < count; i += 1) out[i] = (fallback[i] || '').trim();
  }
  return out;
}

function buildChatUrl(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置大模型 API 地址');
  if (/\/chat\/completions$/.test(base)) return base;
  return `${base}/chat/completions`;
}

async function callLlmChat({ cfg, messages, temperature = 0.15, signal }) {
  const baseUrl = String(cfg?.baseUrl || '').trim();
  const apiKey = String(cfg?.apiKey || '').trim();
  if (!baseUrl) throw new Error('未配置大模型 API 地址（设置 → 大模型）');
  if (!apiKey) throw new Error('未配置大模型 API Key（设置 → 大模型）');

  const url = buildChatUrl(baseUrl);
  const model = cfg.model || 'gpt-4o-mini';
  const body = {
    model,
    temperature,
    stream: false,
    messages
  };

  let res;
  try {
    res = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body),
      signal
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(`无法连接大模型接口（${url}）：${e.message}。请检查地址与网络，或在设置页重新授权该域名。`);
  }

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`大模型接口返回 HTTP ${res.status}：${detail || '无响应内容'}`);
  }

  const data = await res.json();
  return data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? '';
}

async function translateWithLlm(texts, source, target, cfg, signal) {
  const maxBatch = Math.max(1, Math.min(40, Number(cfg?.maxBatch) || 12));
  const clean = texts.map(normalize);
  const out = [];

  const batches = [];
  for (let i = 0; i < clean.length; i += maxBatch) batches.push(clean.slice(i, i + maxBatch));
  if (!batches.length) batches.push([]);

  for (const chunk of batches) {
    if (!chunk.length) continue;
    if (signal?.aborted) throw new Error('翻译已取消');

    const content = await callLlmChat({
      cfg,
      signal,
      messages: [
        { role: 'system', content: buildSystemPrompt(source, target, cfg.style, chunk.length) },
        { role: 'user', content: JSON.stringify({ segments: chunk }) }
      ]
    });

    const parsed = parseTranslations(content);
    for (let i = 0; i < chunk.length; i += 1) {
      out.push(parsed[i] && parsed[i].trim() ? parsed[i].trim() : chunk[i]);
    }
  }

  return { results: out, detected: source === 'auto' ? 'unknown' : source };
}

/* ------------------------------------------------------------------ */
/* 对外入口                                                             */
/* ------------------------------------------------------------------ */

export async function translateTexts({ texts, settings, engine, target, source, signal }) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? ''));
  if (!list.length) return { results: [], detected: '', cached: 0 };

  const useEngine = engine || settings?.engine || 'google';
  const useTarget = target || settings?.targetLang || 'zh-CN';
  const useSource = source || settings?.sourceLang || 'auto';

  const results = new Array(list.length);
  const pending = [];
  const pendingIndex = [];
  let hits = 0;

  list.forEach((text, i) => {
    if (!text.trim()) {
      results[i] = text;
      return;
    }
    const key = cacheKey(useEngine, useSource, useTarget, text);
    const hit = cacheGet(key);
    if (hit !== undefined) {
      results[i] = hit;
      hits += 1;
    } else {
      pending.push(text);
      pendingIndex.push(i);
    }
  });

  if (!pending.length) return { results, detected: '', cached: hits };

  const cfg = settings?.engines || {};
  const { results: fresh, detected } =
    useEngine === 'llm'
      ? await translateWithLlm(pending, useSource, useTarget, cfg.llm || {}, signal)
      : await translateWithGoogle(pending, useSource, useTarget, cfg.google || {}, signal);

  pendingIndex.forEach((idx, k) => {
    const value = fresh[k] ?? pending[k];
    results[idx] = value;
    cacheSet(cacheKey(useEngine, useSource, useTarget, pending[k]), value);
  });

  return { results, detected, cached: hits };
}

/**
 * 专门面向视频字幕轨道的单批高速预翻译：
 * - 携带 videoTitle + prevContext(前3句原文) + nextContext(后2句原文) 双向滑窗语境，
 *   无需阻塞等待上一批返回即可并发执行，同时保持全片语义和跨批断句高度连贯
 * - 采用紧凑编号映射 {"0":"...","1":"..."} 减少约 30% 输出 Token，并对缺失项自动补译
 */
export async function translateSubtitleBatch({
  texts,
  prevContext = [],
  nextContext = [],
  videoTitle = '',
  settings,
  engine,
  target,
  source = 'en',
  signal
}) {
  const clean = (Array.isArray(texts) ? texts : []).map(normalize);
  if (!clean.length) return [];

  const useEngine = engine || settings?.engine || 'google';
  const useTarget = target || settings?.targetLang || 'zh-CN';
  const useSource = source || 'en';
  const cfg = settings?.engines || {};

  // 先检查内存缓存，过滤出真正未命中的句子（重复副歌/口头禅直接秒过）
  const finalOut = new Array(clean.length).fill('');
  const uncachedIdx = [];
  const uncachedTexts = [];
  clean.forEach((t, i) => {
    const hit = cacheGet(cacheKey(useEngine, useSource, useTarget, t));
    if (hit !== undefined) {
      finalOut[i] = hit;
    } else {
      uncachedIdx.push(i);
      uncachedTexts.push(t);
    }
  });
  if (!uncachedTexts.length) return finalOut;

  if (useEngine !== 'llm') {
    const { results } = await translateWithGoogle(uncachedTexts, useSource, useTarget, cfg.google || {}, signal);
    uncachedIdx.forEach((origIdx, k) => {
      const val = (results[k] || uncachedTexts[k]).trim();
      finalOut[origIdx] = val;
      if (val) cacheSet(cacheKey('google', useSource, useTarget, uncachedTexts[k]), val);
    });
    return finalOut;
  }

  const llmCfg = cfg.llm || {};
  const style = llmCfg.style || 'subtitle';
  const linesMap = {};
  clean.forEach((s, i) => {
    linesMap[String(i)] = s;
  });

  // 整批一起发给大模型以保证批次内部段落语境完整
  const payload = {
    ...(videoTitle ? { title: String(videoTitle).slice(0, 120) } : {}),
    ...(Array.isArray(prevContext) && prevContext.length ? { prev: prevContext.slice(-3) } : {}),
    lines: linesMap,
    ...(Array.isArray(nextContext) && nextContext.length ? { next: nextContext.slice(0, 2) } : {})
  };

  const content = await callLlmChat({
    cfg: llmCfg,
    temperature: 0.1,
    signal,
    messages: [
      { role: 'system', content: buildSubtitleSystemPrompt(useSource, useTarget, style, clean.length) },
      { role: 'user', content: JSON.stringify(payload) }
    ]
  });

  const aligned = parseIndexedSubtitleTranslations(content, clean.length);

  // 检查是否有个别漏译条目，单独补译，确保每句都有译文且时间轴不串行
  const missingIdx = [];
  const missingTexts = [];
  for (let i = 0; i < clean.length; i += 1) {
    if (!aligned[i]) {
      missingIdx.push(i);
      missingTexts.push(clean[i]);
    }
  }

  if (missingTexts.length && !signal?.aborted) {
    const { results: patched } = await translateWithLlm(missingTexts, useSource, useTarget, llmCfg, signal);
    missingIdx.forEach((origIdx, k) => {
      aligned[origIdx] = (patched[k] || clean[origIdx]).trim();
    });
  }

  aligned.forEach((val, idx) => {
    if (val) cacheSet(cacheKey('llm', useSource, useTarget, clean[idx]), val);
  });

  return aligned.map((r, i) => r || clean[i]);
}

/** 设置页“测试连接”用：返回译文与耗时 */
export async function testEngine(settings, engine, target) {
  const sample = ['Hello, LinguaFlow subtitle translation is ready.'];
  const started = Date.now();
  const { results } = await translateTexts({ texts: sample, settings, engine, target, source: 'en' });
  return { results, ms: Date.now() - started };
}
