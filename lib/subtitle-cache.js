/**
 * 本地字幕持久化缓存（IndexedDB）
 * - raw_subtitles: 按 videoId 缓存下载或导入的原始英文字幕（含时间戳）
 * - translated_subtitles: 按 `${videoId}|${engine}|${targetLang}` 缓存提前翻译后的字幕与进度
 *
 * 运行在扩展上下文（Service Worker / Options），不受单个网页域名或 SW 重启影响。
 */

const DB_NAME = 'linguaflow_subtitle_db';
const DB_VERSION = 1;
const STORE_RAW = 'raw_subtitles';
const STORE_TRANS = 'translated_subtitles';

let dbPromise = null;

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
    updatedAt: Date.now()
  };
  payload.sizeBytes = estimateBytes(payload);

  const tx = db.transaction(STORE_RAW, 'readwrite');
  tx.objectStore(STORE_RAW).put(payload);
  await txDone(tx);
  return payload;
}

/* ------------------------------------------------------------------ */
/* 译文字幕读写                                                         */
/* ------------------------------------------------------------------ */

export async function getTranslatedSubtitle(videoId, engine, targetLang) {
  if (!videoId) return null;
  const db = await openDb();
  const key = buildTransCacheKey(videoId, engine, targetLang);
  const tx = db.transaction(STORE_TRANS, 'readonly');
  const res = await txReq(tx.objectStore(STORE_TRANS).get(key));
  return res || null;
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
    updatedAt: Date.now()
  };
  payload.sizeBytes = estimateBytes(payload);

  const tx = db.transaction(STORE_TRANS, 'readwrite');
  tx.objectStore(STORE_TRANS).put(payload);
  await txDone(tx);
  return payload;
}

/* ------------------------------------------------------------------ */
/* 缓存列表、清理与 SRT 导出                                            */
/* ------------------------------------------------------------------ */

export async function listSubtitleCaches() {
  const db = await openDb();
  const tx = db.transaction([STORE_RAW, STORE_TRANS], 'readonly');
  const raws = (await txReq(tx.objectStore(STORE_RAW).getAll())) || [];
  const transList = (await txReq(tx.objectStore(STORE_TRANS).getAll())) || [];

  const rawMap = new Map(raws.map((r) => [r.videoId, r]));
  const items = [];
  let totalBytes = 0;

  for (const r of raws) totalBytes += Number(r.sizeBytes) || 0;

  for (const t of transList) {
    totalBytes += Number(t.sizeBytes) || 0;
    const raw = rawMap.get(t.videoId);
    items.push({
      cacheKey: t.cacheKey,
      videoId: t.videoId,
      title: t.title || raw?.title || t.videoId,
      engine: t.engine,
      model: t.model,
      targetLang: t.targetLang,
      trackLang: t.trackLang || raw?.trackLang || 'en',
      isAsr: !!(t.isAsr ?? raw?.isAsr),
      status: t.status,
      translatedCount: t.translatedCount,
      totalCount: t.totalCount,
      hasRaw: !!raw,
      sizeBytes: (Number(t.sizeBytes) || 0) + (Number(raw?.sizeBytes) || 0),
      updatedAt: t.updatedAt
    });
  }

  // 仅有原文字幕但尚未翻译的条目也列出
  const transVideoIds = new Set(transList.map((t) => t.videoId));
  for (const r of raws) {
    if (transVideoIds.has(r.videoId)) continue;
    items.push({
      cacheKey: `${r.videoId}|raw`,
      videoId: r.videoId,
      title: r.title || r.videoId,
      engine: 'raw',
      model: '',
      targetLang: '',
      trackLang: r.trackLang || 'en',
      isAsr: !!r.isAsr,
      status: 'raw-only',
      translatedCount: 0,
      totalCount: r.cueCount || r.cues?.length || 0,
      hasRaw: true,
      sizeBytes: Number(r.sizeBytes) || 0,
      updatedAt: r.updatedAt
    });
  }

  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return {
    items,
    rawCount: raws.length,
    transCount: transList.length,
    totalBytes
  };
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
}

export async function clearAllSubtitleCaches() {
  const db = await openDb();
  const tx = db.transaction([STORE_RAW, STORE_TRANS], 'readwrite');
  tx.objectStore(STORE_RAW).clear();
  tx.objectStore(STORE_TRANS).clear();
  await txDone(tx);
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
