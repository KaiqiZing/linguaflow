/**
 * Service Worker：
 * - 实时翻译代理（Google / 大模型 API）
 * - YouTube 英文字幕探测、下载、语义合并与后台批量预翻译任务队列
 * - 本地 IndexedDB 字幕缓存读写、导出与清理
 * - 右键菜单 + 快捷键 + 设置读写
 */

import { DEFAULT_SETTINGS, STORAGE_KEY, deepMerge, loadSettings, saveSettings } from '../lib/defaults.js';
import { translateTexts, translateSubtitleBatch, testEngine } from '../lib/translator.js';
import {
  buildTransCacheKey,
  getRawSubtitle,
  saveRawSubtitle,
  getTranslatedSubtitle,
  listVideoTranslations,
  saveTranslatedSubtitle,
  touchSubtitleCache,
  pruneSubtitleCaches,
  listSubtitleCaches,
  deleteSubtitleCache,
  clearAllSubtitleCaches,
  exportSubtitleSrt
} from '../lib/subtitle-cache.js';
import { parseAnySubtitle, normalizeAndMergeCues } from '../lib/subtitle-parser.js';
import { transcribeAudioSlices, dispatchOffscreenSttProgress } from '../lib/transcriber.js';

const MENU_VIDEO = 'lt-toggle-video';

/** 正在运行的预翻译任务：Map<cacheKey, { controller, tabIds: Set<number>, progress: object }> */
const activeTasks = new Map();

/* ------------------------------------------------------------------ */
/* 生命周期                                                             */
/* ------------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(async (details) => {
  const { [STORAGE_KEY]: stored } = await chrome.storage.local.get(STORAGE_KEY);
  if (!stored) {
    await chrome.storage.local.set({ [STORAGE_KEY]: DEFAULT_SETTINGS });
  } else {
    await chrome.storage.local.set({ [STORAGE_KEY]: deepMerge(DEFAULT_SETTINGS, stored) });
  }

  await buildContextMenus();
  await updateBadge();

  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#welcome') });
  }
});

chrome.runtime.onStartup.addListener(async () => {
  await buildContextMenus();
  await updateBadge();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) updateBadge();
});

function isSupportedTabUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (/(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$/.test(u.hostname)) return true;
    if (/(^|\.)(x|twitter)\.com$/.test(u.hostname)) return true;
    if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && (u.searchParams.has('yt_v') || u.searchParams.has('x_v'))) return true;
    return false;
  } catch {
    return false;
  }
}

async function buildContextMenus() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: MENU_VIDEO,
    title: '切换视频字幕翻译（LinguaFlow）',
    contexts: ['video', 'page'],
    documentUrlPatterns: [
      'https://*.youtube.com/*',
      'https://*.youtube-nocookie.com/*',
      'https://*.x.com/*',
      'https://*.twitter.com/*'
    ]
  });
}

async function updateBadge() {
  const settings = await loadSettings();
  if (!settings.enabled) {
    await chrome.action.setBadgeText({ text: 'OFF' });
    await chrome.action.setBadgeBackgroundColor({ color: '#9ca3af' });
    return;
  }
  await chrome.action.setBadgeText({ text: '' });
}

/* ------------------------------------------------------------------ */
/* 工具：确保内容脚本已注入                                             */
/* ------------------------------------------------------------------ */

async function ensureContentScript(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'LT_PING' });
    if (res?.ok) return true;
  } catch {
    /* 未注入，继续注入 */
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: [
        'content/base.js',
        'content/video.js',
        'content/boot.js'
      ]
    });
    return true;
  } catch (e) {
    console.warn('[LinguaFlow] 注入内容脚本失败：', e?.message || e);
    return false;
  }
}

async function sendToTab(tabId, message) {
  await ensureContentScript(tabId);
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
  } catch (e) {
    console.warn('[LinguaFlow] 消息发送失败：', e?.message || e);
    return null;
  }
}

function notifyTabs(tabIds, payload) {
  for (const tabId of tabIds) {
    if (!tabId) continue;
    chrome.tabs.sendMessage(tabId, payload, { frameId: 0 }).catch(() => {
      tabIds.delete(tabId);
    });
  }
}

/* ------------------------------------------------------------------ */
/* YouTube 页面 MAIN world 字幕轨探测、CC 自动激活与下载                 */
/* ------------------------------------------------------------------ */

async function ensureMainHook(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      files: ['content/yt-main-hook.js']
    });
  } catch {
    /* ignore */
  }
}

/**
 * 该函数被序列化注入页面 MAIN world 执行，不能引用外部闭包变量。
 * 三级获取链路：
 *  1) 优先读取 __LT_YT_HOOK__ 已拦截到的播放器真实 /api/timedtext 响应（自带合法 pot 签名）；
 *  2) 尝试直接下载 captionTracks 里的英文轨道（人工英字 > 自动英字 ASR）；
 *  3) 若视频无静态英文字幕轨或直连 baseUrl 因缺少 pot 返回空内容，自动驱动播放器激活 CC 自动字幕
 *     （loadModule('captions') + includeAsr + 模拟触发 CC 请求），拦截带 pot 的完整自动英文字幕！
 */
async function pageExtractAndDownloadEnglishTrack(expectedVideoId, preferManual) {
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const hook = window.__LT_YT_HOOK__;

  const getTrackLabel = (t) =>
    t?.name?.simpleText ||
    (Array.isArray(t?.name?.runs) ? t.name.runs.map((r) => r.text).join('') : '') ||
    t?.languageCode ||
    'English';

  const isAsrTrack = (t) => t?.kind === 'asr' || /^a\./i.test(String(t?.vssId || ''));
  const isEnglishCode = (code) => /^en(-|_|$)/i.test(String(code || ''));

  const pickPlayerResponse = () => {
    if (window.__LT_MOCK_YT_PLAYER_RESPONSE__) {
      const mock = window.__LT_MOCK_YT_PLAYER_RESPONSE__;
      if (!expectedVideoId || !mock?.videoDetails?.videoId || mock.videoDetails.videoId === expectedVideoId) {
        return mock;
      }
    }
    const player = document.getElementById('movie_player');
    if (player && typeof player.getPlayerResponse === 'function') {
      try {
        const pr = player.getPlayerResponse();
        if (pr && (!expectedVideoId || pr?.videoDetails?.videoId === expectedVideoId)) {
          return pr;
        }
      } catch {
        /* ignore */
      }
    }
    const initPr = window.ytInitialPlayerResponse;
    if (initPr && (!expectedVideoId || initPr?.videoDetails?.videoId === expectedVideoId)) {
      return initPr;
    }
    return null;
  };

  let pr = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    pr = pickPlayerResponse();
    if (pr) break;
    await sleepMs(attempt < 3 ? 70 : 220);
  }

  const title = pr?.videoDetails?.title || document.title.replace(/\s*-\s*YouTube$/i, '').trim();

  // 1) 先检查早期拦截器是否已经截获了播放器发出的带 pot 签名的 timedtext 响应
  if (hook && expectedVideoId) {
    const cachedHit = hook.findBestCachedEntry(expectedVideoId);
    if (cachedHit && (cachedHit.type === 'direct' || cachedHit.type === 'strip-tlang')) {
      let rawText = cachedHit.entry.body;
      if (cachedHit.type === 'strip-tlang') {
        const clean = await hook.fetchCleanEnglishFromSignedUrl(cachedHit.entry.url, cachedHit.entry.lang);
        if (clean) rawText = clean;
      }
      if (rawText && rawText.trim().length > 20) {
        return {
          ok: true,
          title,
          trackLang: cachedHit.entry.lang || 'en',
          trackName: cachedHit.entry.kind === 'asr' ? 'English (CC auto-generated)' : 'English (CC)',
          isAsr: cachedHit.entry.kind === 'asr',
          rawText
        };
      }
    }
  }

  // 2) 尝试从 playerResponse.captions 直连下载（适用于不强制校验 pot 的轨道或测试页）
  const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (Array.isArray(tracks) && tracks.length) {
    const enTracks = tracks.filter(
      (t) => isEnglishCode(t.languageCode) || /^a\.en/i.test(String(t.vssId || '')) || /english/i.test(getTrackLabel(t))
    );

    let chosen = null;
    let chosenUrl = '';
    let chosenIsAsr = false;

    if (enTracks.length) {
      enTracks.sort((a, b) => {
        const aAsr = isAsrTrack(a) ? 1 : 0;
        const bAsr = isAsrTrack(b) ? 1 : 0;
        if (preferManual !== false && aAsr !== bAsr) return aAsr - bAsr;
        const aExact = String(a.languageCode).toLowerCase() === 'en' ? 0 : 1;
        const bExact = String(b.languageCode).toLowerCase() === 'en' ? 0 : 1;
        return aExact - bExact;
      });
      chosen = enTracks[0];
      chosenUrl = chosen.baseUrl;
      chosenIsAsr = isAsrTrack(chosen);
    } else {
      const asrOnly = tracks.find((t) => isAsrTrack(t) && t?.baseUrl);
      const translatable = tracks.find((t) => t?.isTranslatable && t?.baseUrl);
      if (asrOnly) {
        chosen = asrOnly;
        chosenUrl = asrOnly.baseUrl;
        chosenIsAsr = true;
      } else if (translatable) {
        chosen = translatable;
        chosenUrl = `${translatable.baseUrl}&tlang=en`;
        chosenIsAsr = true;
      }
    }

    if (chosen && chosenUrl) {
      const addInternal = (u) => `${u}${u.includes('?') ? '&' : '?'}__lt_internal=1`;
      const json3Url = /[?&]fmt=/.test(chosenUrl)
        ? chosenUrl.replace(/([?&]fmt=)[^&]+/, '$1json3')
        : `${chosenUrl}${chosenUrl.includes('?') ? '&' : '?'}fmt=json3`;

      for (const candidateUrl of [addInternal(json3Url), addInternal(chosenUrl)]) {
        try {
          const res = await fetch(candidateUrl, { credentials: 'include' });
          if (res.ok) {
            const text = await res.text();
            if (text && text.trim().length > 20) {
              return {
                ok: true,
                title,
                trackLang: chosen.languageCode || 'en',
                trackName: getTrackLabel(chosen),
                isAsr: chosenIsAsr,
                rawText: text
              };
            }
          }
        } catch {
          /* 直连受阻（例如缺少 pot 返回空），继续走下方播放器 CC 自动激活拦截 */
        }
      }
    }
  }

  // 3) 核心回退：针对“只有英文音轨、无人工字幕、直连无 pot 返回空，但点 YouTube CC 能自动加载”的视频，
  //    主动驱动 #movie_player 静默开启/刷新 CC 自动字幕并拦截带 pot 签名的真实字幕流！
  if (hook && expectedVideoId) {
    const ccCaptured = await hook.triggerPlayerCcAndCapture(expectedVideoId, preferManual);
    if (ccCaptured?.ok && ccCaptured.rawText) {
      return {
        ok: true,
        title,
        trackLang: ccCaptured.trackLang || 'en',
        trackName: ccCaptured.trackName || 'English (CC auto-generated)',
        isAsr: ccCaptured.isAsr !== false,
        rawText: ccCaptured.rawText
      };
    }
    if (ccCaptured && !ccCaptured.ok && ccCaptured.code === 'CC_UNAVAILABLE') {
      return { ok: false, code: 'NO_ENGLISH_TRACK', title, error: ccCaptured.error };
    }
  }

  // 4) HTML5 标准 <track> 兜底
  const trackEls = Array.from(document.querySelectorAll('video track[src]'));
  const enTrackEl =
    trackEls.find((el) => /^en(-|$)/i.test(el.srclang || '') || /english/i.test(el.label || '')) ||
    trackEls[0];
  if (enTrackEl?.src) {
    try {
      const res = await fetch(enTrackEl.src, { credentials: 'include' });
      if (res.ok) {
        const text = await res.text();
        if (text && text.trim()) {
          return {
            ok: true,
            title,
            trackLang: enTrackEl.srclang || 'en',
            trackName: enTrackEl.label || 'English Track',
            isAsr: false,
            rawText: text
          };
        }
      }
    } catch {
      /* ignore */
    }
  }

  return {
    ok: false,
    code: 'NO_ENGLISH_TRACK',
    title,
    error: '该视频未提供任何英文字幕或 YouTube CC 自动识别字幕，可手动导入 .srt/.vtt 字幕'
  };
}

async function fetchAndCacheYoutubeRaw(tabId, videoId, preferManual = true) {
  const existing = await getRawSubtitle(videoId);
  if (existing && existing.cues?.length) {
    return { ok: true, raw: existing, fromCache: true };
  }
  if (!tabId) {
    return { ok: false, code: 'NO_TAB', error: '无法定位当前视频标签页' };
  }

  await ensureMainHook(tabId);

  let execRes;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: pageExtractAndDownloadEnglishTrack,
      args: [videoId, preferManual]
    });
    execRes = results?.[0]?.result;
  } catch (e) {
    return { ok: false, code: 'EXEC_FAILED', error: `读取播放器字幕轨失败：${e?.message || e}` };
  }

  if (!execRes?.ok) {
    return {
      ok: false,
      code: execRes?.code || 'NO_SUBTITLE',
      title: execRes?.title || '',
      error: execRes?.error || '未找到可下载的英文字幕'
    };
  }

  const parsed = parseAnySubtitle(execRes.rawText);
  const merged = normalizeAndMergeCues(parsed, { isAsr: !!execRes.isAsr });
  if (!merged.length) {
    return { ok: false, code: 'EMPTY_SUBTITLE', error: '下载到的英文字幕内容为空或无法解析' };
  }

  const saved = await saveRawSubtitle({
    videoId,
    title: execRes.title,
    trackLang: execRes.trackLang,
    trackName: execRes.trackName,
    isAsr: execRes.isAsr,
    sourceType: 'youtube',
    cues: merged
  });

  return { ok: true, raw: saved, fromCache: false };
}

/* ------------------------------------------------------------------ */
/* X (Twitter) 视频自带字幕提取 + 无字幕音轨 AI 语音转写               */
/* ------------------------------------------------------------------ */

async function ensureXMainHook(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      files: ['content/x-main-hook.js']
    });
  } catch {
    /* ignore */
  }
}

function pushStageToTab(tabId, payload) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { type: 'LT_SUB_STAGE', ...payload }, { frameId: 0 }).catch(() => {});
}

async function fetchAndCacheXRaw(tabId, videoId, settings) {
  const existing = await getRawSubtitle(videoId);
  if (existing && existing.cues?.length) {
    return { ok: true, raw: existing, fromCache: true };
  }
  if (!tabId) {
    return { ok: false, code: 'NO_TAB', error: '无法定位当前 X 视频标签页' };
  }

  await ensureXMainHook(tabId);

  // 1) 优先提取 X 推文自带的 HLS WebVTT 自动英文字幕（如 @NVIDIAAI 推文）
  let subRes = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: (vid) => window.__LT_X_HOOK__?.extractXSubtitleTrack(vid),
      args: [videoId]
    });
    subRes = results?.[0]?.result;
  } catch (e) {
    return { ok: false, code: 'EXEC_FAILED', error: `读取 X 视频字幕轨失败：${e?.message || e}` };
  }

  if (subRes?.ok && subRes.rawText) {
    const parsed = parseAnySubtitle(subRes.rawText);
    const merged = normalizeAndMergeCues(parsed, { isAsr: true });
    if (merged.length) {
      const saved = await saveRawSubtitle({
        videoId,
        title: subRes.title || videoId,
        trackLang: subRes.trackLang || 'en',
        trackName: subRes.trackName || 'X Auto Subtitles',
        isAsr: true,
        sourceType: 'x-subtitle',
        cues: merged
      });
      return { ok: true, raw: saved, fromCache: false };
    }
  }

  // 2) 若该 X 视频有音轨但无自带字幕（如 @grok 推文），自动提取 16kHz 音频并通过 AI 语音转写生成英文字幕
  if (subRes?.code === 'NEEDS_AUDIO_TRANSCRIBE') {
    pushStageToTab(tabId, {
      videoId,
      stage: 'extracting-audio',
      badge: '提取音轨中…',
      detail: '该 X 视频无自带字幕轨，正在提取音轨以进行 AI 语音识别…'
    });

    let audioRes = null;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: (vid) => window.__LT_X_HOOK__?.extractXAudioSlices(vid),
        args: [videoId]
      });
      audioRes = results?.[0]?.result;
    } catch (e) {
      return { ok: false, code: 'AUDIO_EXTRACT_FAILED', error: `提取 X 视频音轨失败：${e?.message || e}` };
    }

    if (!audioRes?.ok || !audioRes.slices?.length) {
      return { ok: false, code: 'AUDIO_EMPTY', error: audioRes?.error || '未能提取到有效的视频音轨' };
    }

    const totalSlices = audioRes.slices.length;
    pushStageToTab(tabId, {
      videoId,
      stage: 'transcribing',
      badge: totalSlices > 1 ? `AI 听写 1/${totalSlices}…` : 'AI 语音识别中…',
      detail: '正在通过 AI 语音识别从音轨生成带时间戳的英文字幕…'
    });

    let transcribedCues = [];
    try {
      transcribedCues = await transcribeAudioSlices({
        slices: audioRes.slices,
        settings,
        onProgress: (prog) => {
          if (prog?.phase === 'model-loading') {
            pushStageToTab(tabId, {
              videoId,
              stage: 'transcribing',
              badge: `语音模型 ${prog.percent || 0}%…`,
              detail: prog.detail || '首次加载内置离线语音识别模型…'
            });
            return;
          }
          if (prog?.detail) {
            pushStageToTab(tabId, {
              videoId,
              stage: 'transcribing',
              badge: prog.mode === 'local-wasm' ? '内置 Whisper 识别中…' : 'AI 语音识别中…',
              detail: prog.detail
            });
            return;
          }
          const doneSlices = Number(prog?.doneSlices) || 0;
          if (totalSlices > 1 && doneSlices < totalSlices) {
            pushStageToTab(tabId, {
              videoId,
              stage: 'transcribing',
              badge: `AI 听写 ${doneSlices + 1}/${totalSlices}…`,
              detail: `正在识别视频音轨分段（${doneSlices}/${totalSlices}）…`
            });
          }
        }
      });
    } catch (sttErr) {
      return {
        ok: false,
        code: 'STT_FAILED',
        title: audioRes.title || subRes.title || '',
        error: sttErr?.message || String(sttErr)
      };
    }

    const merged = normalizeAndMergeCues(transcribedCues, { isAsr: true });
    if (!merged.length) {
      return { ok: false, code: 'STT_EMPTY', error: 'AI 语音识别未检测到清晰的人声对白' };
    }

    const saved = await saveRawSubtitle({
      videoId,
      title: audioRes.title || subRes.title || videoId,
      trackLang: 'en',
      trackName: 'AI 音轨转写字幕',
      isAsr: true,
      sourceType: 'x-audio-stt',
      cues: merged
    });

    return { ok: true, raw: saved, fromCache: false, fromStt: true };
  }

  return {
    ok: false,
    code: subRes?.code || 'NO_X_SUBTITLE',
    title: subRes?.title || '',
    error: subRes?.error || '未能获取该 X 视频的字幕或音轨，请点击播放视频后重试'
  };
}

async function fetchAndCacheVideoRaw(tabId, videoId, settings) {
  if (String(videoId || '').startsWith('x_')) {
    return fetchAndCacheXRaw(tabId, videoId, settings);
  }
  return fetchAndCacheYoutubeRaw(tabId, videoId, settings?.video?.ytPreferManual !== false);
}

/* ------------------------------------------------------------------ */
/* 后台批量预翻译任务管理                                                */
/* ------------------------------------------------------------------ */

async function startPretranslateTask({ videoId, engine, targetLang, force = false, tabId }) {
  const settings = await loadSettings();
  if (!settings.enabled) throw new Error('插件已全局关闭');

  const useEngine = engine || settings.engine || 'google';
  const useTarget = targetLang || settings.targetLang || 'zh-CN';
  const cacheKey = buildTransCacheKey(videoId, useEngine, useTarget);

  if (useEngine === 'llm') {
    const llm = settings.engines?.llm || {};
    if (!llm.baseUrl || !llm.apiKey) {
      throw new Error('当前选择了大模型引擎，但尚未配置 API 地址或 API Key，请先在设置页填写或切换为在线翻译');
    }
  }

  // 若已有相同任务正在运行，直接订阅并返回当前进度
  if (activeTasks.has(cacheKey)) {
    const task = activeTasks.get(cacheKey);
    if (force) {
      task.controller.abort();
      activeTasks.delete(cacheKey);
    } else {
      if (tabId) task.tabIds.add(tabId);
      return { ok: true, status: 'running', cacheKey, ...task.progress };
    }
  }

  // 检查是否已存在完成的译文缓存
  const cachedTrans = !force ? await getTranslatedSubtitle(videoId, useEngine, useTarget) : null;
  if (cachedTrans && cachedTrans.status === 'done' && cachedTrans.cues?.length) {
    return {
      ok: true,
      status: 'done',
      fromCache: true,
      cacheKey,
      record: cachedTrans
    };
  }

  // 确保已有原文字幕缓存
  let raw = await getRawSubtitle(videoId);
  if (!raw || !raw.cues?.length) {
    const fetched = await fetchAndCacheVideoRaw(tabId, videoId, settings);
    if (!fetched.ok) return fetched;
    raw = fetched.raw;
  }

  // 初始化或复用断点续传队列
  const cues = raw.cues.map((c, idx) => {
    const prevCue =
      !force && cachedTrans && cachedTrans.cues?.length === raw.cues.length ? cachedTrans.cues[idx] : null;
    return {
      id: idx,
      startMs: c.startMs,
      endMs: c.endMs,
      orig: c.text,
      trans: prevCue?.orig === c.text && prevCue?.trans ? prevCue.trans : ''
    };
  });

  const totalCount = cues.length;
  const countTranslated = () => cues.reduce((acc, c) => acc + (c.trans ? 1 : 0), 0);

  const controller = new AbortController();
  const tabIds = new Set(tabId ? [tabId] : []);
  const batchSize =
    useEngine === 'llm'
      ? Math.max(6, Math.min(50, Number(settings.video?.ytBatchSize || settings.engines?.llm?.maxBatch) || 25))
      : 35;
  const concurrency = Math.max(1, Math.min(6, Number(settings.video?.ytConcurrency) || 3));
  const modelName = useEngine === 'llm' ? settings.engines?.llm?.model || 'gpt-4o-mini' : 'google-gtx';

  const taskObj = {
    controller,
    tabIds,
    progress: {
      videoId,
      engine: useEngine,
      targetLang: useTarget,
      translatedCount: countTranslated(),
      totalCount,
      title: raw.title
    }
  };
  activeTasks.set(cacheKey, taskObj);

  // 后台多路并发（带双向原文语境滑窗）跑完整部视频后第一时间推送回挂，同时异步增量落盘
  (async () => {
    let partialSaveInFlight = false;
    let partialSavePending = false;

    const triggerAsyncPartialSave = () => {
      if (partialSaveInFlight) {
        partialSavePending = true;
        return;
      }
      partialSaveInFlight = true;
      saveTranslatedSubtitle({
        cacheKey,
        videoId,
        title: raw.title,
        engine: useEngine,
        model: modelName,
        targetLang: useTarget,
        trackLang: raw.trackLang,
        isAsr: raw.isAsr,
        status: 'partial',
        cues
      })
        .catch(() => {})
        .finally(() => {
          partialSaveInFlight = false;
          if (partialSavePending && !controller.signal.aborted && countTranslated() < totalCount) {
            partialSavePending = false;
            triggerAsyncPartialSave();
          }
        });
    };

    try {
      const pendingIndices = [];
      for (let i = 0; i < cues.length; i += 1) {
        if (!cues[i].trans) pendingIndices.push(i);
      }

      const batches = [];
      for (let offset = 0; offset < pendingIndices.length; offset += batchSize) {
        batches.push(pendingIndices.slice(offset, offset + batchSize));
      }

      if (batches.length) {
        const freshSettings = await loadSettings();
        let cursor = 0;
        let firstError = null;

        const runWorker = async () => {
          while (!controller.signal.aborted && !firstError) {
            const myBatchPos = cursor;
            cursor += 1;
            if (myBatchPos >= batches.length) return;

            const batchIdx = batches[myBatchPos];
            const batchTexts = batchIdx.map((idx) => cues[idx].orig);
            const firstIdx = batchIdx[0];
            const lastIdx = batchIdx[batchIdx.length - 1];

            // 双向原文滑窗语境：前 3 句上文 + 后 2 句下文（无需等待前批网络返回即可拥有完整上下文）
            const prevContext = [];
            for (let p = Math.max(0, firstIdx - 3); p < firstIdx; p += 1) {
              if (cues[p]?.orig) prevContext.push(cues[p].orig);
            }
            const nextContext = [];
            for (let n = lastIdx + 1; n <= Math.min(cues.length - 1, lastIdx + 2); n += 1) {
              if (cues[n]?.orig) nextContext.push(cues[n].orig);
            }

            try {
              const batchResults = await translateSubtitleBatch({
                texts: batchTexts,
                prevContext,
                nextContext,
                videoTitle: raw.title,
                settings: freshSettings,
                engine: useEngine,
                target: useTarget,
                source: 'en',
                signal: controller.signal
              });

              if (controller.signal.aborted) return;

              batchIdx.forEach((cueIndex, k) => {
                cues[cueIndex].trans = (batchResults[k] || cues[cueIndex].orig).trim();
              });

              const translatedCount = countTranslated();
              taskObj.progress.translatedCount = translatedCount;

              if (translatedCount < totalCount) {
                notifyTabs(tabIds, {
                  type: 'LT_SUB_PROGRESS',
                  videoId,
                  cacheKey,
                  engine: useEngine,
                  targetLang: useTarget,
                  status: 'partial',
                  translatedCount,
                  totalCount
                });
                triggerAsyncPartialSave();
              }
            } catch (err) {
              if (!controller.signal.aborted && !firstError) {
                firstError = err;
                controller.abort();
              }
              return;
            }
          }
        };

        const workerCount = Math.min(concurrency, batches.length);
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

        if (firstError) throw firstError;
        if (controller.signal.aborted) return;
      }

      // 全部批次完成：第一时间向页面推送完整字幕回挂播放（0 磁盘等待），随后完成最终落盘！
      const readyRecord = {
        cacheKey,
        videoId,
        title: raw.title,
        engine: useEngine,
        model: modelName,
        targetLang: useTarget,
        trackLang: raw.trackLang,
        isAsr: raw.isAsr,
        status: 'done',
        translatedCount: totalCount,
        totalCount,
        cues,
        updatedAt: Date.now()
      };

      notifyTabs(tabIds, {
        type: 'LT_SUB_PROGRESS',
        videoId,
        cacheKey,
        engine: useEngine,
        targetLang: useTarget,
        status: 'done',
        translatedCount: totalCount,
        totalCount,
        record: readyRecord
      });

      await saveTranslatedSubtitle(readyRecord);
      const latestSettings = await loadSettings();
      const maxVideos = Number(latestSettings.video?.cacheMaxVideos) || 0;
      if (maxVideos > 0) {
        await pruneSubtitleCaches(maxVideos, videoId).catch(() => {});
      }
    } catch (err) {
      if (controller.signal.aborted && !err) return;
      // 出错时也将已完成的部分持久化，方便下次断点续传
      await saveTranslatedSubtitle({
        cacheKey,
        videoId,
        title: raw.title,
        engine: useEngine,
        model: modelName,
        targetLang: useTarget,
        trackLang: raw.trackLang,
        isAsr: raw.isAsr,
        status: 'partial',
        cues
      }).catch(() => {});

      notifyTabs(tabIds, {
        type: 'LT_SUB_PROGRESS',
        videoId,
        cacheKey,
        engine: useEngine,
        targetLang: useTarget,
        status: 'error',
        translatedCount: countTranslated(),
        totalCount,
        error: err?.message || String(err)
      });
    } finally {
      if (activeTasks.get(cacheKey)?.controller === controller) {
        activeTasks.delete(cacheKey);
      }
    }
  })();

  return {
    ok: true,
    status: 'running',
    fromCache: false,
    cacheKey,
    ...taskObj.progress
  };
}

/* ------------------------------------------------------------------ */
/* 右键菜单 / 快捷键                                                     */
/* ------------------------------------------------------------------ */

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id || !isSupportedTabUrl(tab.url)) return;
  if (info.menuItemId === MENU_VIDEO) {
    await sendToTab(tab.id, { type: 'LT_VIDEO_TOGGLE' });
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !isSupportedTabUrl(tab.url)) return;
  if (command === 'toggle-video-subtitle') {
    await sendToTab(tab.id, { type: 'LT_VIDEO_TOGGLE' });
  }
});

/* ------------------------------------------------------------------ */
/* 消息路由                                                             */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen') return false;
  if (message?.type === 'LT_OFFSCREEN_STT_PROGRESS') {
    dispatchOffscreenSttProgress(message);
    return false;
  }

  (async () => {
    try {
      const tabId = message?.tabId || sender?.tab?.id || null;

      switch (message?.type) {
        case 'LT_GET_SETTINGS': {
          sendResponse({ ok: true, settings: await loadSettings() });
          break;
        }

        case 'LT_SET_SETTINGS': {
          const next = await saveSettings(message.patch || {});
          await updateBadge();
          sendResponse({ ok: true, settings: next });
          break;
        }

        case 'LT_TRANSLATE': {
          const settings = await loadSettings();
          if (!settings.enabled) {
            sendResponse({ ok: false, error: '插件已全局关闭' });
            break;
          }
          const { results, detected } = await translateTexts({
            texts: message.texts,
            settings,
            engine: message.engine,
            target: message.target,
            source: message.source
          });
          sendResponse({ ok: true, results, detected });
          break;
        }

        case 'LT_TEST_ENGINE': {
          const settings = await loadSettings();
          const merged = message.settings ? deepMerge(settings, message.settings) : settings;
          const out = await testEngine(merged, message.engine || merged.engine, merged.targetLang);
          sendResponse({ ok: true, ...out });
          break;
        }

        case 'LT_OPEN_OPTIONS': {
          chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;
        }

        /* ---------------- 字幕缓存查询与预翻译 ---------------- */

        case 'LT_SUB_GET_CACHE': {
          const settings = await loadSettings();
          const videoId = String(message.videoId || '').trim();
          const engine = message.engine || settings.engine || 'google';
          const targetLang = message.targetLang || settings.targetLang || 'zh-CN';
          const cacheKey = buildTransCacheKey(videoId, engine, targetLang);

          const [raw, exactTrans, allTrans] = await Promise.all([
            getRawSubtitle(videoId),
            getTranslatedSubtitle(videoId, engine, targetLang),
            listVideoTranslations(videoId)
          ]);

          // 若精确引擎未命中，但本地已有同目标语言另一引擎的完成缓存，也一并标记供前端直接选用或重译
          const altDone =
            !exactTrans || exactTrans.status !== 'done'
              ? allTrans.find((t) => t.targetLang === targetLang && t.status === 'done') || null
              : null;

          const runningTask = activeTasks.get(cacheKey);
          if (runningTask && tabId) runningTask.tabIds.add(tabId);
          if (raw || exactTrans) {
            touchSubtitleCache(videoId, exactTrans?.cacheKey || '').catch(() => {});
          }

          sendResponse({
            ok: true,
            videoId,
            cacheKey,
            hasRaw: !!raw,
            rawMeta: raw
              ? {
                  title: raw.title,
                  trackLang: raw.trackLang,
                  trackName: raw.trackName,
                  isAsr: raw.isAsr,
                  cueCount: raw.cueCount
                }
              : null,
            record: exactTrans || null,
            altRecord: altDone,
            running: !!runningTask,
            progress: runningTask ? runningTask.progress : null
          });
          break;
        }

        case 'LT_SUB_FETCH_RAW': {
          const settings = await loadSettings();
          const videoId = String(message.videoId || '').trim();
          if (!videoId) {
            sendResponse({ ok: false, error: '缺少 videoId' });
            break;
          }
          const res = await fetchAndCacheVideoRaw(tabId, videoId, settings);
          sendResponse(res);
          break;
        }

        case 'LT_SUB_IMPORT_RAW': {
          const videoId = String(message.videoId || '').trim();
          const rawText = String(message.rawText || '');
          if (!videoId || !rawText.trim()) {
            sendResponse({ ok: false, error: '字幕文件内容为空' });
            break;
          }
          const parsed = parseAnySubtitle(rawText);
          const merged = normalizeAndMergeCues(parsed, { isAsr: false });
          if (!merged.length) {
            sendResponse({ ok: false, error: '未能从文件中解析出有效的时间轴字幕（支持 .srt / .vtt / .xml / .json3）' });
            break;
          }
          const saved = await saveRawSubtitle({
            videoId,
            title: message.title || videoId,
            trackLang: 'en',
            trackName: message.filename || '导入字幕',
            isAsr: false,
            sourceType: 'imported',
            cues: merged
          });
          sendResponse({ ok: true, raw: saved });
          break;
        }

        case 'LT_SUB_START_PRETRANSLATE': {
          const videoId = String(message.videoId || '').trim();
          if (!videoId) {
            sendResponse({ ok: false, error: '缺少 videoId' });
            break;
          }
          const res = await startPretranslateTask({
            videoId,
            engine: message.engine,
            targetLang: message.targetLang,
            force: !!message.force,
            tabId
          });
          sendResponse(res);
          break;
        }

        case 'LT_SUB_CANCEL_PRETRANSLATE': {
          const settings = await loadSettings();
          const videoId = String(message.videoId || '').trim();
          const cacheKey =
            message.cacheKey ||
            buildTransCacheKey(
              videoId,
              message.engine || settings.engine,
              message.targetLang || settings.targetLang
            );
          const task = activeTasks.get(cacheKey);
          if (task) {
            task.controller.abort();
            activeTasks.delete(cacheKey);
          }
          sendResponse({ ok: true, cancelled: !!task });
          break;
        }

        case 'LT_SUB_LIST_CACHES': {
          const summary = await listSubtitleCaches({
            query: message.query,
            filter: message.filter,
            sort: message.sort,
            page: message.page,
            pageSize: message.pageSize
          });
          sendResponse({ ok: true, ...summary });
          break;
        }

        case 'LT_SUB_PRUNE_CACHES': {
          const settings = await loadSettings();
          const maxVideos =
            message.maxVideos !== undefined
              ? Number(message.maxVideos) || 0
              : Number(settings.video?.cacheMaxVideos) || 0;
          const out = await pruneSubtitleCaches(maxVideos);
          sendResponse({ ok: true, ...out });
          break;
        }

        case 'LT_SUB_DELETE_CACHE': {
          await deleteSubtitleCache({ videoId: message.videoId, cacheKey: message.cacheKey });
          sendResponse({ ok: true });
          break;
        }

        case 'LT_SUB_CLEAR_CACHES': {
          for (const task of activeTasks.values()) task.controller.abort();
          activeTasks.clear();
          await clearAllSubtitleCaches();
          sendResponse({ ok: true });
          break;
        }

        case 'LT_SUB_EXPORT_SRT': {
          const out = await exportSubtitleSrt({
            cacheKey: message.cacheKey,
            videoId: message.videoId,
            bilingual: message.bilingual !== false
          });
          sendResponse({ ok: true, ...out });
          break;
        }

        default:
          sendResponse({ ok: false, error: `未知消息类型：${message?.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
