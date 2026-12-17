/**
 * 本地字幕持久化缓存（IndexedDB）
 * - raw_subtitles: 按 videoId 缓存下载或导入的原始英文字幕（含时间戳）
 * - translated_subtitles: 按 `${videoId}|${engine}|${targetLang}` 缓存提前翻译后的字幕与进度
 * - 支持内存轻量摘要索引、关键词搜索、多维筛选排序、服务端分页切片（轻松支撑 1000+ ~ 5000+ 部视频零卡顿）
 * - 支持可配置的最大保留视频数（LRU 自动淘汰最久未访问的旧缓存）
 */

const DB_NAME = 'linguaflow_subtitle_db';
const DB_VERSION = 1;
const STORE_RAW = 'raw_subtitles';
const STORE_TRANS = 'translated_subtitles';

let dbPromise = null;
/** 轻量摘要内存缓存（不含庞大的 cues 数组），任何写/删操作立即置空失效 */
let summaryCache = null;

function invalidateSummaryCache() {
  summaryCache = null;
}

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_RAW)) {
        db.createObjectStore(STORE_RAW, { keyPath: 'videoId' });
      }
      if (!db.objectStoreNames.contains(STORE_TRANS)) {
        const store = db.createObjectStore(STORE_TRANS, { keyPath: 'cacheKey' });
        store.createIndex('by_video', 'videoId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('打开字幕缓存数据库失败'));
    };
  });
  return dbPromise;
}

function txReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 操作失败'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
  });
}

function estimateBytes(obj) {
  try {
    return new Blob([JSON.stringify(obj)]).size;
  } catch {
    return JSON.stringify(obj || '').length * 2;
  }
}

export function buildTransCacheKey(videoId, engine, targetLang) {
  return `${videoId}|${engine || 'google'}|${targetLang || 'zh-CN'}`;
}

/* ------------------------------------------------------------------ */
/* 原文字幕读写                                                         */
/* ------------------------------------------------------------------ */

export async function getRawSubtitle(videoId) {
  if (!videoId) return null;
  const db = await openDb();
  const tx = db.transaction(STORE_RAW, 'readonly');
  const res = await txReq(tx.objectStore(STORE_RAW).get(videoId));
  return res || null;
}

export async function saveRawSubtitle(record) {
  if (!record?.videoId || !Array.isArray(record.cues)) {
    throw new Error('无效的原文字幕数据');
  }
  const db = await openDb();
  const now = Date.now();
  const cleanCues = record.cues.map((c, idx) => ({
    id: idx,
    startMs: Number(c.startMs) || 0,
    endMs: Number(c.endMs) || 0,
    text: String(c.text || '').trim()
  }));
  const payload = {
    videoId: String(record.videoId),
    title: String(record.title || ''),
    trackLang: String(record.trackLang || 'en'),
    trackName: String(record.trackName || 'English'),
    isAsr: !!record.isAsr,
    sourceType: record.sourceType || 'youtube',
    cues: cleanCues,
    cueCount: cleanCues.length,
    updatedAt: Number(record.updatedAt) || now,
    lastAccessedAt: now
  };
  payload.sizeBytes = estimateBytes(payload);

  const tx = db.transaction(STORE_RAW, 'readwrite');
  tx.objectStore(STORE_RAW).put(payload);
  await txDone(tx);
  invalidateSummaryCache();
  return payload;
}

/* ------------------------------------------------------------------ */
/* 译文字幕读写与 LRU 访问刷新                                          */
/* ------------------------------------------------------------------ */

export async function getTranslatedSubtitle(videoId, engine, targetLang) {
  if (!videoId) return null;
  const db = await openDb();
  const key = buildTransCacheKey(videoId, engine, targetLang);
  const tx = db.transaction(STORE_TRANS, 'readonly');
  const res = await txReq(tx.objectStore(STORE_TRANS).get(key));
  return res || null;
}

export async function touchSubtitleCache(videoId, cacheKey) {
  if (!videoId) return;
  try {
    const db = await openDb();
    const now = Date.now();
    const tx = db.transaction([STORE_RAW, STORE_TRANS], 'readwrite');
    const rawStore = tx.objectStore(STORE_RAW);
    const transStore = tx.objectStore(STORE_TRANS);

    const raw = await txReq(rawStore.get(videoId));
    if (raw) {
      raw.lastAccessedAt = now;
      rawStore.put(raw);
    }
    if (cacheKey) {
      const tr = await txReq(transStore.get(cacheKey));
      if (tr) {
        tr.lastAccessedAt = now;
        transStore.put(tr);
      }
    }
    await txDone(tx);
    if (summaryCache) {
      for (const it of summaryCache.items) {
        if (it.videoId === videoId && (!cacheKey || it.cacheKey === cacheKey)) {
          it.lastAccessedAt = now;
        }
      }
    }
  } catch {
    /* ignore non-critical touch error */
  }
}

export async function listVideoTranslations(videoId) {
  if (!videoId) return [];
  const db = await openDb();
  const tx = db.transaction(STORE_TRANS, 'readonly');
  const idx = tx.objectStore(STORE_TRANS).index('by_video');
  const list = await txReq(idx.getAll(videoId));
  return Array.isArray(list) ? list : [];
}

export async function saveTranslatedSubtitle(record) {
  if (!record?.videoId || !Array.isArray(record.cues)) {
    throw new Error('无效的译文字幕数据');
  }
  const db = await openDb();
  const now = Date.now();
  const engine = record.engine || 'google';
  const targetLang = record.targetLang || 'zh-CN';
  const cacheKey = record.cacheKey || buildTransCacheKey(record.videoId, engine, targetLang);

  let translatedCount = 0;
  const cleanCues = record.cues.map((c, idx) => {
    const trans = c.trans == null ? '' : String(c.trans).trim();
    if (trans) translatedCount += 1;
    return {
      id: idx,
      startMs: Number(c.startMs) || 0,
      endMs: Number(c.endMs) || 0,
      orig: String(c.orig ?? c.text ?? '').trim(),
      trans
    };
  });

  const totalCount = cleanCues.length;
  const status = record.status || (translatedCount >= totalCount && totalCount > 0 ? 'done' : 'partial');

  const payload = {
    cacheKey,
    videoId: String(record.videoId),
    title: String(record.title || ''),
    engine,
    model: String(record.model || (engine === 'google' ? 'google-gtx' : '')),
    targetLang,
    trackLang: String(record.trackLang || 'en'),
    isAsr: !!record.isAsr,
    status,
    translatedCount,
    totalCount,
    cues: cleanCues,
    updatedAt: Number(record.updatedAt) || now,
    lastAccessedAt: now
  };
  payload.sizeBytes = estimateBytes(payload);

  const tx = db.transaction(STORE_TRANS, 'readwrite');
  tx.objectStore(STORE_TRANS).put(payload);
  await txDone(tx);
  invalidateSummaryCache();
  return payload;
}

/* ------------------------------------------------------------------ */
/* 摘要索引构建、搜索筛选分页与 LRU 容量自动淘汰                         */
/* ------------------------------------------------------------------ */

async function ensureSummaryIndex() {
  if (summaryCache) return summaryCache;

  const db = await openDb();
  const tx = db.transaction([STORE_RAW, STORE_TRANS], 'readonly');
  const raws = (await txReq(tx.objectStore(STORE_RAW).getAll())) || [];
  const transList = (await txReq(tx.objectStore(STORE_TRANS).getAll())) || [];

  const rawMap = new Map();
  let totalBytes = 0;

  for (const r of raws) {
    const bytes = Number(r.sizeBytes) || 0;
    totalBytes += bytes;
    rawMap.set(r.videoId, {
      videoId: r.videoId,
      title: r.title || r.videoId,
      trackLang: r.trackLang || 'en',
      isAsr: !!r.isAsr,
      cueCount: r.cueCount || r.cues?.length || 0,
      sizeBytes: bytes,
      updatedAt: r.updatedAt || 0,
      lastAccessedAt: r.lastAccessedAt || r.updatedAt || 0
    });
  }

  const items = [];
  const transVideoIds = new Set();

  for (const t of transList) {
    const tBytes = Number(t.sizeBytes) || 0;
    totalBytes += tBytes;
    transVideoIds.add(t.videoId);
    const rawMeta = rawMap.get(t.videoId);
    items.push({
      cacheKey: t.cacheKey,
      videoId: t.videoId,
      title: t.title || rawMeta?.title || t.videoId,
      engine: t.engine,
      model: t.model || '',
      targetLang: t.targetLang || '',
      trackLang: t.trackLang || rawMeta?.trackLang || 'en',
      isAsr: !!(t.isAsr ?? rawMeta?.isAsr),
      status: t.status,
      translatedCount: t.translatedCount || 0,
      totalCount: t.totalCount || 0,
      hasRaw: !!rawMeta,
      sizeBytes: tBytes + (rawMeta?.sizeBytes || 0),
      updatedAt: t.updatedAt || 0,
      lastAccessedAt: Math.max(t.lastAccessedAt || 0, t.updatedAt || 0, rawMeta?.lastAccessedAt || 0)
    });
  }

  for (const r of rawMap.values()) {
    if (transVideoIds.has(r.videoId)) continue;
    items.push({
      cacheKey: `${r.videoId}|raw`,
      videoId: r.videoId,
      title: r.title,
      engine: 'raw',
      model: '',
      targetLang: '',
      trackLang: r.trackLang,
      isAsr: r.isAsr,
      status: 'raw-only',
      translatedCount: 0,
      totalCount: r.cueCount,
      hasRaw: true,
      sizeBytes: r.sizeBytes,
      updatedAt: r.updatedAt,
      lastAccessedAt: r.lastAccessedAt
    });
  }

  // 统计独立缓存视频部数（含既有原文也有多份译文的同一 videoId）
  const uniqueVideoMap = new Map();
  for (const it of items) {
    const prevTs = uniqueVideoMap.get(it.videoId) || 0;
    const ts = Math.max(it.lastAccessedAt || 0, it.updatedAt || 0);
    if (ts > prevTs) uniqueVideoMap.set(it.videoId, ts);
  }

  summaryCache = {
    items,
    videoCount: uniqueVideoMap.size,
    rawCount: raws.length,
    transCount: transList.length,
    totalBytes,
    uniqueVideoMap
  };
  return summaryCache;
}

/**
 * 支持搜索、类型过滤、排序与服务端分页的查询入口：
 * 即使本地有 1000+ 份缓存，前端每次也只接收当前页的轻量切片（默认 10 条），渲染零延迟。
 */
export async function listSubtitleCaches(opts = {}) {
  const index = await ensureSummaryIndex();
  const query = String(opts.query || '').trim().toLowerCase();
  const filter = String(opts.filter || 'all');
  const sort = String(opts.sort || 'recent');

  let list = index.items.filter((it) => {
    if (filter === 'llm' && it.engine !== 'llm') return false;
    if (filter === 'google' && it.engine !== 'google') return false;
    if (filter === 'done' && it.status !== 'done') return false;
    if (filter === 'partial' && it.status === 'done') return false;

    if (query) {
      const hay = `${it.title} ${it.videoId} ${it.model} ${it.targetLang}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  list = [...list];
  if (sort === 'oldest') {
    list.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  } else if (sort === 'size-desc') {
    list.sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
  } else if (sort === 'cues-desc') {
    list.sort((a, b) => (b.totalCount || 0) - (a.totalCount || 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
  } else {
    // recent: 按更新时间/访问时间倒序
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  const filteredCount = list.length;
  const hasPaging = opts.page !== undefined || opts.pageSize !== undefined;
  const pageSize = hasPaging ? Math.max(5, Math.min(200, Number(opts.pageSize) || 10)) : Math.max(1, filteredCount);
  const totalPages = Math.max(1, Math.ceil(filteredCount / pageSize));
  const page = hasPaging ? Math.min(totalPages, Math.max(1, Number(opts.page) || 1)) : 1;
  const start = (page - 1) * pageSize;
  const pagedItems = hasPaging ? list.slice(start, start + pageSize) : list;

  return {
    items: pagedItems,
    totalItems: index.items.length,
    filteredCount,
    page,
    pageSize,
    totalPages,
    videoCount: index.videoCount,
    rawCount: index.rawCount,
    transCount: index.transCount,
    totalBytes: index.totalBytes
  };
}

/**
 * 按最大保留视频部数（LRU）自动裁剪超出上限的最旧视频缓存
 * @param {number} maxVideos <= 0 表示不限制
 * @param {string} [protectVideoId] 当前正在播放/写入的视频 ID，豁免淘汰
 */
export async function pruneSubtitleCaches(maxVideos, protectVideoId = '') {
  const limit = Number(maxVideos) || 0;
  if (limit <= 0) return { prunedCount: 0 };

  const index = await ensureSummaryIndex();
  if (index.uniqueVideoMap.size <= limit) return { prunedCount: 0 };

  const rankedVideos = [...index.uniqueVideoMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([vid]) => vid);

  const toRemove = [];
  for (let i = limit; i < rankedVideos.length; i += 1) {
    if (rankedVideos[i] !== protectVideoId) {
      toRemove.push(rankedVideos[i]);
    }
  }
  if (!toRemove.length) return { prunedCount: 0 };

  const db = await openDb();
  const tx = db.transaction([STORE_RAW, STORE_TRANS], 'readwrite');
  const rawStore = tx.objectStore(STORE_RAW);
  const transStore = tx.objectStore(STORE_TRANS);
  const byVideo = transStore.index('by_video');

  for (const vid of toRemove) {
    rawStore.delete(vid);
    const keys = await txReq(byVideo.getAllKeys(vid));
    for (const k of keys || []) transStore.delete(k);
  }
  await txDone(tx);
  invalidateSummaryCache();
  return { prunedCount: toRemove.length };
}

export async function deleteSubtitleCache({ videoId, cacheKey }) {
  const db = await openDb();
  const tx = db.transaction([STORE_RAW, STORE_TRANS], 'readwrite');
  const rawStore = tx.objectStore(STORE_RAW);
  const transStore = tx.objectStore(STORE_TRANS);

  if (cacheKey && !cacheKey.endsWith('|raw') && !videoId) {
    transStore.delete(cacheKey);
  } else if (videoId) {
    rawStore.delete(videoId);
    const keys = await txReq(transStore.index('by_video').getAllKeys(videoId));
    for (const k of keys || []) transStore.delete(k);
  }
  await txDone(tx);
  invalidateSummaryCache();
}

export async function clearAllSubtitleCaches() {
  const db = await openDb();
  const tx = db.transaction([STORE_RAW, STORE_TRANS], 'readwrite');
  tx.objectStore(STORE_RAW).clear();
  tx.objectStore(STORE_TRANS).clear();
  await txDone(tx);
  invalidateSummaryCache();
}

function formatSrtTime(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const h = Math.floor(safe / 3600000);
  const m = Math.floor((safe % 3600000) / 60000);
  const s = Math.floor((safe % 60000) / 1000);
  const milli = safe % 1000;
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(milli, 3)}`;
}

export async function exportSubtitleSrt({ cacheKey, videoId, bilingual = true }) {
  const db = await openDb();
  if (cacheKey && !cacheKey.endsWith('|raw')) {
    const tx = db.transaction(STORE_TRANS, 'readonly');
    const rec = await txReq(tx.objectStore(STORE_TRANS).get(cacheKey));
    if (!rec) throw new Error('未找到对应的译文缓存');
    const lines = rec.cues.map((c, i) => {
      const body = bilingual && c.orig ? `${c.trans || c.orig}\n${c.orig}` : c.trans || c.orig;
      return `${i + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(Math.max(c.endMs, c.startMs + 500))}\n${body}`;
    });
    return {
      filename: `${(rec.title || rec.videoId).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60)}.${rec.targetLang}.srt`,
      content: lines.join('\n\n') + '\n'
    };
  }

  const raw = await getRawSubtitle(videoId || String(cacheKey || '').split('|')[0]);
  if (!raw) throw new Error('未找到对应的原文字幕缓存');
  const lines = raw.cues.map(
    (c, i) => `${i + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(Math.max(c.endMs, c.startMs + 500))}\n${c.text}`
  );
  return {
    filename: `${(raw.title || raw.videoId).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60)}.${raw.trackLang}.srt`,
    content: lines.join('\n\n') + '\n'
  };
}
