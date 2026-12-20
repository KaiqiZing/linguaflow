import {
  POSITION_PRESETS,
  LANGUAGES,
  STORAGE_KEY,
  loadSettings,
  saveSettings,
  deepMerge,
  DEFAULT_SETTINGS
} from '../lib/defaults.js';

const CONTENT_FILES = [
  'content/base.js',
  'content/video.js',
  'content/boot.js'
];

const el = {
  master: document.getElementById('master'),
  engineSeg: document.getElementById('engineSeg'),
  engineHint: document.getElementById('engineHint'),
  videoSwitch: document.getElementById('videoSwitch'),
  videoHint: document.getElementById('videoHint'),
  ytActions: document.getElementById('ytActions'),
  ytTag: document.getElementById('ytTag'),
  btnRetranslate: document.getElementById('btnRetranslate'),
  btnExportSrt: document.getElementById('btnExportSrt'),
  grid: document.getElementById('grid'),
  lang: document.getElementById('lang'),
  openOptions: document.getElementById('openOptions')
};

let settings = DEFAULT_SETTINGS;
let tab = null;
let currentVideoId = '';

/* ------------------------------------------------------------------ */
/* 与页面通信                                                          */
/* ------------------------------------------------------------------ */
async function getActiveTab() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t || null;
}

function isSupportedVideoTab(t) {
  if (!t?.url) return false;
  try {
    const u = new URL(t.url);
    if (/(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$/.test(u.hostname)) return true;
    if (/(^|\.)(x|twitter)\.com$/.test(u.hostname)) return true;
    if (
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost') &&
      (u.searchParams.has('yt_v') || u.searchParams.has('x_v'))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getTabPlatformLabel(t) {
  try {
    const u = new URL(t?.url || '');
    if (/(^|\.)(x|twitter)\.com$/.test(u.hostname) || u.searchParams.has('x_v')) return 'X';
  } catch {
    /* ignore */
  }
  return 'YouTube';
}

async function sendToPage(message) {
  if (!tab?.id || !isSupportedVideoTab(tab)) return null;
  try {
    return await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 });
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CONTENT_FILES });
      return await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 });
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  }
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */
function nearestPreset(x, y) {
  let best = 'bottom-center';
  let bestDist = Infinity;
  for (const [key, p] of Object.entries(POSITION_PRESETS)) {
    const d = (p.x - x) ** 2 + (p.y - y) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = key;
    }
  }
  return bestDist < 40 ? best : null;
}

function render() {
  el.master.checked = settings.enabled !== false;
  document.body.classList.toggle('disabled', settings.enabled === false);

  el.engineSeg.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.engine === settings.engine);
  });

  const llm = settings.engines?.llm || {};
  if (settings.engine === 'llm') {
    if (!llm.apiKey) {
      el.engineHint.textContent = '尚未填写 API Key，请到高级设置里配置';
      el.engineHint.className = 'hint warn';
    } else {
      el.engineHint.textContent = `模型：${llm.model || '未指定'} · ${shortHost(llm.baseUrl)}`;
      el.engineHint.className = 'hint';
    }
  } else {
    el.engineHint.textContent = 'Google 翻译在线接口，无需 Key，开箱即用';
    el.engineHint.className = 'hint';
  }

  el.videoSwitch.checked = settings.video?.enabled !== false;

  const pos = settings.video?.position || {};
  const activePreset =
    pos.preset && pos.preset !== 'custom' ? pos.preset : nearestPreset(Number(pos.x) || 50, Number(pos.y) || 84);
  el.grid.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.pos === activePreset);
  });

  el.lang.value = settings.targetLang || 'zh-CN';
}

function shortHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url || '未配置地址';
  }
}

function renderStatus(status) {
  currentVideoId = '';
  el.ytActions.classList.add('hidden');

  if (!isSupportedVideoTab(tab)) {
    el.videoHint.textContent = '当前仅支持 YouTube 与 X (Twitter) 视频翻译';
    return;
  }

  const platformLabel = getTabPlatformLabel(tab);
  if (!status) {
    el.videoHint.textContent = `正在等待 ${platformLabel} 页面就绪…`;
    return;
  }

  const v = status.video;
  const siteLabel = v?.siteLabel || platformLabel;
  const isXVideo = typeof v?.videoId === 'string' && v.videoId.startsWith('x_');

  if (!v || !v.hasVideo) {
    el.videoHint.textContent =
      siteLabel === 'X'
        ? '已进入 X，点开或播放含视频的推文即可自动预译双语字幕'
        : '已进入 YouTube，点开任意视频播放页即可自动预译字幕';
  } else if (v.videoId && (settings.video?.ytPretranslate !== false || isXVideo)) {
    currentVideoId = v.videoId;
    el.ytActions.classList.remove('hidden');
    if (v.ytPhase === 'mounted') {
      el.videoHint.textContent = v.ytFromCache
        ? `${siteLabel} · 已从本地缓存加载并回挂（${v.ytTotalCount || 0} 句）`
        : `${siteLabel} · 预翻译完成并已回挂（${v.ytTotalCount || 0} 句）`;
      el.ytTag.textContent = v.ytBadge || '已回挂播放';
      el.btnExportSrt.disabled = false;
    } else if (v.ytPhase === 'translating') {
      const done = v.ytTranslatedCount || 0;
      const tot = v.ytTotalCount || 0;
      el.videoHint.textContent = `${siteLabel} · 正在提前翻译字幕 (${done}/${tot})…`;
      el.ytTag.textContent = v.ytBadge || '提前翻译中…';
      el.btnExportSrt.disabled = true;
    } else if (v.ytPhase === 'transcribing') {
      el.videoHint.textContent = `${siteLabel} · 无自带字幕，正在提取音轨并进行 AI 语音识别…`;
      el.ytTag.textContent = v.ytBadge || 'AI 语音识别中…';
      el.btnExportSrt.disabled = true;
    } else if (v.ytPhase === 'downloading') {
      el.videoHint.textContent = `${siteLabel} · 正在优先下载英文字幕轨…`;
      el.ytTag.textContent = v.ytBadge || '下载字幕中…';
      el.btnExportSrt.disabled = true;
    } else if (v.ytPhase === 'no-track') {
      el.videoHint.textContent = `${siteLabel} · 未获取到字幕轨，可配置语音识别 API 或导入本地字幕`;
      el.ytTag.textContent = v.ytBadge || '无英文字幕轨';
      el.btnExportSrt.disabled = true;
    } else {
      el.videoHint.textContent = `已识别 ${siteLabel} · ${v.started ? '字幕准备中' : '开启后自动预译'}`;
      el.ytTag.textContent = v.ytBadge || '就绪';
      el.btnExportSrt.disabled = false;
    }
  } else if (v.started) {
    el.videoHint.textContent = `已识别 ${siteLabel} · 字幕实时翻译中`;
  } else {
    el.videoHint.textContent = `已识别 ${siteLabel}，开启后自动翻译字幕`;
  }
}

async function refreshStatus() {
  const status = await sendToPage({ type: 'LT_STATUS' });
  if (!status?.ok) {
    renderStatus(null);
    return;
  }
  renderStatus(status);
}

/* ------------------------------------------------------------------ */
/* 事件                                                                */
/* ------------------------------------------------------------------ */
el.master.addEventListener('change', async () => {
  settings = await saveSettings({ enabled: el.master.checked });
  render();
  sendToPage({ type: 'LT_RELOAD_SETTINGS' });
});

el.engineSeg.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-engine]');
  if (!btn) return;
  settings = await saveSettings({ engine: btn.dataset.engine });
  render();
  await sendToPage({ type: 'LT_RELOAD_SETTINGS' });
  setTimeout(refreshStatus, 400);
});

el.videoSwitch.addEventListener('change', async () => {
  settings = await saveSettings({ video: { enabled: el.videoSwitch.checked } });
  render();
  await sendToPage({ type: 'LT_RELOAD_SETTINGS' });
  setTimeout(refreshStatus, 500);
});

el.btnRetranslate.addEventListener('click', async () => {
  el.btnRetranslate.disabled = true;
  await sendToPage({ type: 'LT_VIDEO_RETRANSLATE', force: true });
  setTimeout(() => {
    el.btnRetranslate.disabled = false;
    refreshStatus();
  }, 600);
});

el.btnExportSrt.addEventListener('click', async () => {
  if (!currentVideoId) return;
  const cacheKey = `${currentVideoId}|${settings.engine || 'google'}|${settings.targetLang || 'zh-CN'}`;
  const res = await chrome.runtime.sendMessage({
    type: 'LT_SUB_EXPORT_SRT',
    cacheKey,
    videoId: currentVideoId,
    bilingual: settings.video?.showOriginal !== false
  });
  if (!res?.ok) {
    el.videoHint.textContent = res?.error || '暂无可导出的缓存字幕';
    return;
  }
  const blob = new Blob([res.content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = res.filename || `${currentVideoId}.srt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
});

el.grid.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-pos]');
  if (!btn) return;
  const preset = POSITION_PRESETS[btn.dataset.pos];
  if (!preset) return;
  settings = await saveSettings({
    video: {
      enabled: true,
      position: { preset: btn.dataset.pos, x: preset.x, y: preset.y }
    }
  });
  render();
  await sendToPage({ type: 'LT_RELOAD_SETTINGS' });
});

el.lang.addEventListener('change', async () => {
  settings = await saveSettings({ targetLang: el.lang.value });
  render();
  await sendToPage({ type: 'LT_RELOAD_SETTINGS' });
  setTimeout(refreshStatus, 400);
});

el.openOptions.addEventListener('click', () => chrome.runtime.openOptionsPage());

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    settings = deepMerge(settings, changes[STORAGE_KEY].newValue || {});
    render();
  }
});

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */
(async () => {
  LANGUAGES.forEach((l) => {
    const opt = document.createElement('option');
    opt.value = l.code;
    opt.textContent = l.label;
    el.lang.appendChild(opt);
  });

  tab = await getActiveTab();
  settings = await loadSettings();
  render();
  await refreshStatus();
  setInterval(refreshStatus, 1800);
})();
