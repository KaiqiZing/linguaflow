import {
  DEFAULT_SETTINGS,
  POSITION_PRESETS,
  LANGUAGES,
  STORAGE_KEY,
  loadSettings,
  saveSettings,
  deepMerge
} from '../lib/defaults.js';

const $ = (id) => document.getElementById(id);

const ui = {
  engineGroup: $('engineGroup'),
  targetLang: $('targetLang'),
  sourceLang: $('sourceLang'),
  btnTestGoogle: $('btnTestGoogle'),
  testGoogleResult: $('testGoogleResult'),

  llmBase: $('llmBase'),
  llmKey: $('llmKey'),
  toggleKey: $('toggleKey'),
  llmModel: $('llmModel'),
  llmStyle: $('llmStyle'),
  btnTestLlm: $('btnTestLlm'),
  testLlmResult: $('testLlmResult'),

  sttEnabled: $('sttEnabled'),
  sttProvider: $('sttProvider'),
  sttCustomFields: $('sttCustomFields'),
  sttBase: $('sttBase'),
  sttKey: $('sttKey'),
  toggleSttKey: $('toggleSttKey'),
  sttModel: $('sttModel'),
  btnAuthStt: $('btnAuthStt'),
  authSttResult: $('authSttResult'),

  videoEnabled: $('videoEnabled'),
  videoAuto: $('videoAuto'),
  ytPretranslate: $('ytPretranslate'),
  ytPreferManual: $('ytPreferManual'),
  ytHideNativeCC: $('ytHideNativeCC'),
  ytBatchSize: $('ytBatchSize'),
  ytBatchSizeVal: $('ytBatchSizeVal'),
  ytConcurrency: $('ytConcurrency'),
  ytConcurrencyVal: $('ytConcurrencyVal'),
  videoAnchorMode: $('videoAnchorMode'),
  videoTextAlign: $('videoTextAlign'),
  videoShowOriginal: $('videoShowOriginal'),
  videoFont: $('videoFont'),
  videoFontVal: $('videoFontVal'),
  videoOpacity: $('videoOpacity'),
  videoOpacityVal: $('videoOpacityVal'),
  videoWidth: $('videoWidth'),
  videoWidthVal: $('videoWidthVal'),
  posGrid: $('posGrid'),
  posX: $('posX'),
  posXVal: $('posXVal'),
  posY: $('posY'),
  posYVal: $('posYVal'),
  posReset: $('posReset'),
  videoLock: $('videoLock'),

  cacheSummary: $('cacheSummary'),
  cacheMaxVideos: $('cacheMaxVideos'),
  cacheToolbar: $('cacheToolbar'),
  cacheSearch: $('cacheSearch'),
  cacheFilter: $('cacheFilter'),
  cacheSort: $('cacheSort'),
  cacheList: $('cacheList'),
  cachePager: $('cachePager'),
  cachePageSize: $('cachePageSize'),
  cacheMatchInfo: $('cacheMatchInfo'),
  btnPrevPage: $('btnPrevPage'),
  btnNextPage: $('btnNextPage'),
  cachePageSelect: $('cachePageSelect'),
  btnRefreshCache: $('btnRefreshCache'),
  btnClearCache: $('btnClearCache'),

  btnReset: $('btnReset'),
  toast: $('toast')
};

let settings = DEFAULT_SETTINGS;

/* ------------------------------------------------------------------ */
/* 保存（防抖合并）                                                     */
/* ------------------------------------------------------------------ */
let pending = {};
let saveTimer = null;
let toastTimer = null;

function toast(message, type = 'info') {
  ui.toast.textContent = message;
  ui.toast.className = 'toast show' + (type === 'error' ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (ui.toast.className = 'toast'), 1800);
}

function queue(patch) {
  pending = deepMerge(pending, patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 320);
}

async function flush() {
  if (!pending || !Object.keys(pending).length) return;
  const patch = pending;
  pending = {};
  settings = await saveSettings(patch);
  toast('已保存');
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
  return bestDist <= 30 ? best : null;
}

function renderPosition() {
  const pos = settings.video?.position || {};
  const x = Number(pos.x) || 50;
  const y = Number(pos.y) || 84;
  const active = pos.preset && pos.preset !== 'custom' ? pos.preset : nearestPreset(x, y);

  ui.posX.value = x;
  ui.posY.value = y;
  ui.posXVal.textContent = `${Math.round(x)}%`;
  ui.posYVal.textContent = `${Math.round(y)}%`;

  ui.posGrid.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.pos === active);
  });
}

function render() {
  // 引擎
  ui.engineGroup.querySelectorAll('input[name="engine"]').forEach((r) => {
    r.checked = r.value === settings.engine;
  });

  // 语言
  ui.targetLang.value = settings.targetLang || 'zh-CN';
  ui.sourceLang.value = settings.sourceLang || 'auto';

  // 大模型
  const llm = settings.engines?.llm || {};
  ui.llmBase.value = llm.baseUrl || '';
  ui.llmKey.value = llm.apiKey || '';
  ui.llmModel.value = llm.model || '';
  ui.llmStyle.value = llm.style || 'natural';

  // 无字幕视频 AI 语音识别 (STT)
  const stt = settings.stt || {};
  ui.sttEnabled.checked = stt.enabled !== false;
  ui.sttProvider.value = stt.provider || 'auto';
  ui.sttBase.value = stt.baseUrl || 'https://api.groq.com/openai/v1';
  ui.sttKey.value = stt.apiKey || '';
  ui.sttModel.value = stt.model || 'whisper-large-v3-turbo';
  ui.sttCustomFields.hidden = ui.sttProvider.value !== 'custom';

  // 视频与 YouTube 预翻译
  const v = settings.video || {};
  ui.videoEnabled.checked = v.enabled !== false;
  ui.videoAuto.checked = v.autoDetect !== false;
  ui.ytPretranslate.checked = v.ytPretranslate !== false;
  ui.ytPreferManual.checked = v.ytPreferManual !== false;
  ui.ytHideNativeCC.checked = v.ytHideNativeCC !== false;
  ui.ytBatchSize.value = v.ytBatchSize || 25;
  ui.ytBatchSizeVal.textContent = String(v.ytBatchSize || 25);
  ui.ytConcurrency.value = v.ytConcurrency || 3;
  ui.ytConcurrencyVal.textContent = String(v.ytConcurrency || 3);
  ui.videoAnchorMode.value = v.anchorMode || 'viewport';
  ui.videoTextAlign.value = v.textAlign || 'center';
  ui.videoShowOriginal.checked = v.showOriginal !== false;
  ui.videoLock.checked = !!v.lockPosition;
  ui.videoFont.value = v.fontSize || 20;
  ui.videoFontVal.textContent = `${v.fontSize || 20}px`;
  ui.videoOpacity.value = Math.round((Number(v.opacity) || 0.82) * 100);
  ui.videoOpacityVal.textContent = `${Math.round((Number(v.opacity) || 0.82) * 100)}%`;
  ui.videoWidth.value = v.position?.width || 62;
  ui.videoWidthVal.textContent = `${v.position?.width || 62}%`;
  ui.cacheMaxVideos.value = String(Number(v.cacheMaxVideos) || 0);

  renderPosition();
}

/* ------------------------------------------------------------------ */
/* 本地字幕缓存管理（支持 1000+ 大规模搜索、筛选、分页与 LRU 容量上限）  */
/* ------------------------------------------------------------------ */
const cacheViewState = {
  query: '',
  filter: 'all',
  sort: 'recent',
  page: 1,
  pageSize: 10,
  totalPages: 1
};

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPagerOptions(currentPage, totalPages) {
  // 当总页数极多（例如 > 500 页）时，下拉框仍可流畅渲染前 500 页或全量页码
  const opts = [];
  for (let p = 1; p <= totalPages; p += 1) {
    opts.push(`<option value="${p}"${p === currentPage ? ' selected' : ''}>第 ${p} / ${totalPages} 页</option>`);
  }
  ui.cachePageSelect.innerHTML = opts.join('');
}

async function loadCacheList() {
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'LT_SUB_LIST_CACHES',
      query: cacheViewState.query,
      filter: cacheViewState.filter,
      sort: cacheViewState.sort,
      page: cacheViewState.page,
      pageSize: cacheViewState.pageSize
    });
    if (!res?.ok) throw new Error(res?.error || '读取缓存失败');

    const {
      items = [],
      totalItems = 0,
      filteredCount = 0,
      page = 1,
      totalPages = 1,
      rawCount = 0,
      transCount = 0,
      totalBytes = 0
    } = res;

    cacheViewState.page = page;
    cacheViewState.totalPages = totalPages;

    const maxCap = Number(settings.video?.cacheMaxVideos) || 0;
    const capHint = maxCap > 0 ? ` · 上限最近 ${maxCap} 部` : '';
    ui.cacheSummary.textContent = `已缓存英文字幕 ${rawCount} 部 · 译文字幕 ${transCount} 份 · 共占用 ${formatBytes(totalBytes)}${capHint}（播放对应视频时自动从本地缓存回挂）`;

    // 没有任何缓存数据时隐藏搜索筛选栏与分页栏
    const hasAnyCache = totalItems > 0;
    ui.cacheToolbar.classList.toggle('hidden', !hasAnyCache);
    ui.cachePager.classList.toggle('hidden', !hasAnyCache);

    if (!hasAnyCache) {
      ui.cacheList.innerHTML = `<div class="cache-empty">暂无已缓存的视频字幕。打开 YouTube 或 X 英文视频后将自动提取、翻译并缓存到此处。</div>`;
      return;
    }

    ui.cacheMatchInfo.textContent =
      filteredCount === totalItems ? `共 ${totalItems} 条记录` : `筛选匹配 ${filteredCount} / ${totalItems} 条`;
    ui.btnPrevPage.disabled = page <= 1;
    ui.btnNextPage.disabled = page >= totalPages;
    renderPagerOptions(page, totalPages);

    if (!items.length) {
      ui.cacheList.innerHTML = `<div class="cache-empty">没有符合当前搜索或筛选条件的缓存记录。</div>`;
      return;
    }

    ui.cacheList.innerHTML = items
      .map((item) => {
        const engLabel =
          item.engine === 'llm'
            ? `大模型 (${escapeHtml(item.model || 'LLM')})`
            : item.engine === 'google'
              ? 'Google 翻译'
              : '仅英文字幕';
        const statusPill =
          item.status === 'done'
            ? `<span class="pill ok">已完成 ${item.translatedCount}/${item.totalCount}</span>`
            : item.status === 'raw-only'
              ? `<span class="pill">原文 ${item.totalCount} 句</span>`
              : `<span class="pill warn">部分 ${item.translatedCount}/${item.totalCount}</span>`;
        const trackType = item.isAsr ? '自动英字 (ASR)' : '人工英字';
        const timeStr = item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '';
        const xMatch = /^x_(\d{8,})$/.exec(item.videoId);
        const isYtId = !xMatch && /^[A-Za-z0-9_-]{8,15}$/.test(item.videoId);
        const titleHtml = xMatch
          ? `<a href="https://x.com/i/status/${encodeURIComponent(xMatch[1])}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title || item.videoId)}</a>`
          : isYtId
            ? `<a href="https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title || item.videoId)}</a>`
            : escapeHtml(item.title || item.videoId);

        return `
          <div class="cache-item" data-key="${escapeHtml(item.cacheKey)}" data-vid="${escapeHtml(item.videoId)}">
            <div class="cache-main">
              <div class="cache-title" title="${escapeHtml(item.title)}">${titleHtml}</div>
              <div class="cache-meta">
                ${statusPill}
                <span class="pill">${engLabel}</span>
                ${item.targetLang ? `<span>→ ${escapeHtml(item.targetLang)}</span>` : ''}
                <span>· ${trackType}</span>
                <span>· ${formatBytes(item.sizeBytes)}</span>
                <span class="cache-vid">· ID: ${escapeHtml(item.videoId)}</span>
                <span>· ${escapeHtml(timeStr)}</span>
              </div>
            </div>
            <div class="cache-ops">
              <button type="button" class="btn tiny" data-cache-act="export">导出 SRT</button>
              <button type="button" class="btn tiny danger" data-cache-act="delete">删除</button>
            </div>
          </div>`;
      })
      .join('');
  } catch (e) {
    ui.cacheSummary.textContent = '读取本地缓存失败：' + (e?.message || e);
  }
}

let searchTimer = null;
ui.cacheSearch.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    cacheViewState.query = ui.cacheSearch.value.trim();
    cacheViewState.page = 1;
    loadCacheList();
  }, 150);
});

ui.cacheFilter.addEventListener('change', () => {
  cacheViewState.filter = ui.cacheFilter.value;
  cacheViewState.page = 1;
  loadCacheList();
});

ui.cacheSort.addEventListener('change', () => {
  cacheViewState.sort = ui.cacheSort.value;
  cacheViewState.page = 1;
  loadCacheList();
});

ui.cachePageSize.addEventListener('change', () => {
  cacheViewState.pageSize = Number(ui.cachePageSize.value) || 10;
  cacheViewState.page = 1;
  loadCacheList();
});

ui.cachePageSelect.addEventListener('change', () => {
  cacheViewState.page = Number(ui.cachePageSelect.value) || 1;
  loadCacheList();
});

ui.btnPrevPage.addEventListener('click', () => {
  if (cacheViewState.page > 1) {
    cacheViewState.page -= 1;
    loadCacheList();
  }
});

ui.btnNextPage.addEventListener('click', () => {
  if (cacheViewState.page < cacheViewState.totalPages) {
    cacheViewState.page += 1;
    loadCacheList();
  }
});

ui.cacheMaxVideos.addEventListener('change', async () => {
  const maxVideos = Number(ui.cacheMaxVideos.value) || 0;
  settings.video = { ...(settings.video || {}), cacheMaxVideos: maxVideos };
  await saveSettings({ video: { cacheMaxVideos: maxVideos } });
  if (maxVideos > 0) {
    const pruneRes = await chrome.runtime.sendMessage({ type: 'LT_SUB_PRUNE_CACHES', maxVideos });
    const n = pruneRes?.prunedCount || 0;
    toast(n > 0 ? `已保存上限设置，并自动清理了 ${n} 部最旧视频缓存` : `已设置最多保留最近 ${maxVideos} 部视频`);
  } else {
    toast('已设为不限制缓存保留数量');
  }
  loadCacheList();
});

ui.btnRefreshCache.addEventListener('click', loadCacheList);

ui.btnClearCache.addEventListener('click', async () => {
  if (!confirm('确定要清空所有已下载的英文字幕和本地翻译缓存吗？')) return;
  const res = await chrome.runtime.sendMessage({ type: 'LT_SUB_CLEAR_CACHES' });
  if (res?.ok) {
    toast('已清空全部字幕缓存');
    loadCacheList();
  } else {
    toast(res?.error || '清空失败', 'error');
  }
});

ui.cacheList.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-cache-act]');
  if (!btn) return;
  const row = btn.closest('.cache-item');
  if (!row) return;
  const cacheKey = row.dataset.key;
  const videoId = row.dataset.vid;
  const act = btn.dataset.cacheAct;

  if (act === 'delete') {
    const res = await chrome.runtime.sendMessage({
      type: 'LT_SUB_DELETE_CACHE',
      cacheKey,
      videoId: cacheKey?.endsWith('|raw') ? videoId : undefined
    });
    if (res?.ok) {
      toast('已删除该条缓存');
      loadCacheList();
    }
  } else if (act === 'export') {
    const res = await chrome.runtime.sendMessage({
      type: 'LT_SUB_EXPORT_SRT',
      cacheKey,
      videoId,
      bilingual: true
    });
    if (!res?.ok) {
      toast(res?.error || '导出失败', 'error');
      return;
    }
    const blob = new Blob([res.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = res.filename || `${videoId}.srt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
});

/* ------------------------------------------------------------------ */
/* 事件绑定                                                            */
/* ------------------------------------------------------------------ */
ui.engineGroup.addEventListener('change', (e) => {
  const value = e.target.value;
  if (!value) return;
  settings.engine = value;
  queue({ engine: value });
});

ui.targetLang.addEventListener('change', () => queue({ targetLang: ui.targetLang.value }));
ui.sourceLang.addEventListener('change', () => queue({ sourceLang: ui.sourceLang.value }));

ui.llmBase.addEventListener('input', () => queue({ engines: { llm: { baseUrl: ui.llmBase.value.trim() } } }));
ui.llmKey.addEventListener('input', () => queue({ engines: { llm: { apiKey: ui.llmKey.value.trim() } } }));
ui.llmModel.addEventListener('input', () => queue({ engines: { llm: { model: ui.llmModel.value.trim() } } }));
ui.llmStyle.addEventListener('change', () => queue({ engines: { llm: { style: ui.llmStyle.value } } }));

ui.toggleKey.addEventListener('click', () => {
  const showing = ui.llmKey.type === 'text';
  const nextShowing = !showing;
  ui.llmKey.type = nextShowing ? 'text' : 'password';
  ui.toggleKey.textContent = nextShowing ? '隐藏' : '显示';
  ui.toggleKey.setAttribute('aria-pressed', String(nextShowing));
});

ui.sttEnabled.addEventListener('change', () => queue({ stt: { enabled: ui.sttEnabled.checked } }));
ui.sttProvider.addEventListener('change', () => {
  const provider = ui.sttProvider.value;
  ui.sttCustomFields.hidden = provider !== 'custom';
  queue({ stt: { provider } });
});
ui.sttBase.addEventListener('input', () => queue({ stt: { baseUrl: ui.sttBase.value.trim() } }));
ui.sttKey.addEventListener('input', () => queue({ stt: { apiKey: ui.sttKey.value.trim() } }));
ui.sttModel.addEventListener('input', () => queue({ stt: { model: ui.sttModel.value.trim() } }));

ui.toggleSttKey.addEventListener('click', () => {
  const showing = ui.sttKey.type === 'text';
  const nextShowing = !showing;
  ui.sttKey.type = nextShowing ? 'text' : 'password';
  ui.toggleSttKey.textContent = nextShowing ? '隐藏' : '显示';
  ui.toggleSttKey.setAttribute('aria-pressed', String(nextShowing));
});

ui.videoEnabled.addEventListener('change', () => queue({ video: { enabled: ui.videoEnabled.checked } }));
ui.videoAuto.addEventListener('change', () => queue({ video: { autoDetect: ui.videoAuto.checked } }));
ui.ytPretranslate.addEventListener('change', () => queue({ video: { ytPretranslate: ui.ytPretranslate.checked } }));
ui.ytPreferManual.addEventListener('change', () => queue({ video: { ytPreferManual: ui.ytPreferManual.checked } }));
ui.ytHideNativeCC.addEventListener('change', () => queue({ video: { ytHideNativeCC: ui.ytHideNativeCC.checked } }));
ui.ytBatchSize.addEventListener('input', () => {
  const n = Number(ui.ytBatchSize.value);
  ui.ytBatchSizeVal.textContent = String(n);
  queue({ video: { ytBatchSize: n } });
});
ui.ytConcurrency.addEventListener('input', () => {
  const n = Number(ui.ytConcurrency.value);
  ui.ytConcurrencyVal.textContent = String(n);
  queue({ video: { ytConcurrency: n } });
});
ui.videoAnchorMode.addEventListener('change', () => queue({ video: { anchorMode: ui.videoAnchorMode.value } }));
ui.videoTextAlign.addEventListener('change', () => queue({ video: { textAlign: ui.videoTextAlign.value } }));
ui.videoShowOriginal.addEventListener('change', () => queue({ video: { showOriginal: ui.videoShowOriginal.checked } }));
ui.videoLock.addEventListener('change', () => queue({ video: { lockPosition: ui.videoLock.checked } }));

ui.videoFont.addEventListener('input', () => {
  const n = Number(ui.videoFont.value);
  ui.videoFontVal.textContent = `${n}px`;
  queue({ video: { fontSize: n } });
});

ui.videoOpacity.addEventListener('input', () => {
  const n = Number(ui.videoOpacity.value);
  ui.videoOpacityVal.textContent = `${n}%`;
  queue({ video: { opacity: n / 100 } });
});

ui.videoWidth.addEventListener('input', () => {
  const n = Number(ui.videoWidth.value);
  ui.videoWidthVal.textContent = `${n}%`;
  queue({ video: { position: { width: n } } });
});

ui.posGrid.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-pos]');
  if (!btn) return;
  const preset = POSITION_PRESETS[btn.dataset.pos];
  if (!preset) return;
  settings.video = settings.video || {};
  settings.video.position = { ...(settings.video.position || {}), preset: btn.dataset.pos, x: preset.x, y: preset.y };
  renderPosition();
  queue({ video: { enabled: true, position: { preset: btn.dataset.pos, x: preset.x, y: preset.y } } });
});

ui.posX.addEventListener('input', () => {
  const x = Number(ui.posX.value);
  ui.posXVal.textContent = `${x}%`;
  queue({ video: { position: { preset: 'custom', x } } });
  settings.video = settings.video || {};
  settings.video.position = { ...(settings.video.position || {}), preset: 'custom', x };
  renderPosition();
});

ui.posY.addEventListener('input', () => {
  const y = Number(ui.posY.value);
  ui.posYVal.textContent = `${y}%`;
  queue({ video: { position: { preset: 'custom', y } } });
  settings.video = settings.video || {};
  settings.video.position = { ...(settings.video.position || {}), preset: 'custom', y };
  renderPosition();
});

ui.posReset.addEventListener('click', () => {
  const p = POSITION_PRESETS['bottom-center'];
  settings.video = settings.video || {};
  settings.video.position = { ...(settings.video.position || {}), preset: 'bottom-center', x: p.x, y: p.y };
  renderPosition();
  queue({ video: { position: { preset: 'bottom-center', x: p.x, y: p.y } } });
  toast('位置已恢复为下中');
});

ui.btnReset.addEventListener('click', async () => {
  if (!confirm('确定要恢复全部默认设置？已填写的大模型 API 信息也会被清空。')) return;
  await chrome.storage.local.set({ [STORAGE_KEY]: DEFAULT_SETTINGS });
  settings = await loadSettings();
  render();
  toast('已恢复默认设置');
});

/* ------------------------------------------------------------------ */
/* 测试连接                                                            */
/* ------------------------------------------------------------------ */
function setResult(node, text, type = '') {
  node.textContent = text;
  node.className = 'test-result ' + type;
}

ui.btnTestGoogle.addEventListener('click', async () => {
  setResult(ui.testGoogleResult, '正在测试…');
  ui.btnTestGoogle.disabled = true;
  try {
    await flush();
    const res = await chrome.runtime.sendMessage({ type: 'LT_TEST_ENGINE', engine: 'google' });
    if (res?.ok) {
      setResult(ui.testGoogleResult, `连接正常 · ${res.ms}ms · 示例译文：${res.results[0]}`, 'ok');
    } else {
      setResult(ui.testGoogleResult, res?.error || '测试失败', 'err');
    }
  } catch (e) {
    setResult(ui.testGoogleResult, e?.message || '测试失败', 'err');
  } finally {
    ui.btnTestGoogle.disabled = false;
  }
});

function toOriginPattern(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}

ui.btnTestLlm.addEventListener('click', async () => {
  const pattern = toOriginPattern(ui.llmBase.value.trim());
  if (!pattern) {
    setResult(ui.testLlmResult, '请先填写合法的 API 地址，例如 https://api.openai.com/v1', 'err');
    return;
  }

  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: [pattern] });
  } catch (e) {
    setResult(ui.testLlmResult, '授权失败：' + (e?.message || e), 'err');
    return;
  }
  if (!granted) {
    setResult(ui.testLlmResult, `未授权访问 ${pattern}，插件无法调用该接口`, 'err');
    return;
  }

  setResult(ui.testLlmResult, '正在测试…');
  ui.btnTestLlm.disabled = true;
  try {
    await flush();
    const res = await chrome.runtime.sendMessage({ type: 'LT_TEST_ENGINE', engine: 'llm' });
    if (res?.ok) {
      setResult(ui.testLlmResult, `连接成功 · ${res.ms}ms · 译文：${res.results[0]}`, 'ok');
      queue({ engine: 'llm' });
      settings.engine = 'llm';
      render();
    } else {
      setResult(ui.testLlmResult, res?.error || '测试失败', 'err');
    }
  } catch (e) {
    setResult(ui.testLlmResult, e?.message || '测试失败', 'err');
  } finally {
    ui.btnTestLlm.disabled = false;
  }
});

ui.btnAuthStt.addEventListener('click', async () => {
  const pattern = toOriginPattern(ui.sttBase.value.trim());
  if (!pattern) {
    setResult(ui.authSttResult, '请先填写合法的 API 地址，例如 https://api.groq.com/openai/v1', 'err');
    return;
  }
  try {
    await flush();
    const granted = await chrome.permissions.request({ origins: [pattern] });
    if (!granted) {
      setResult(ui.authSttResult, `未授权访问 ${pattern}`, 'err');
      return;
    }
    setResult(ui.authSttResult, `已保存并授权访问 ${pattern}`, 'ok');
  } catch (e) {
    setResult(ui.authSttResult, '授权失败：' + (e?.message || e), 'err');
  }
});

window.addEventListener('beforeunload', () => {
  if (Object.keys(pending).length) {
    chrome.storage.local.get(STORAGE_KEY).then(({ [STORAGE_KEY]: stored }) => {
      chrome.storage.local.set({ [STORAGE_KEY]: deepMerge(stored || DEFAULT_SETTINGS, pending) });
    });
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    settings = deepMerge(settings, changes[STORAGE_KEY].newValue || {});
    const activeTag = document.activeElement?.tagName;
    if (activeTag !== 'INPUT' && activeTag !== 'SELECT') render();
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
    ui.targetLang.appendChild(opt);
  });

  settings = await loadSettings();
  render();
  loadCacheList();

  if (location.hash === '#welcome') {
    toast('欢迎使用 LinguaFlow，默认已启用中文翻译与 YouTube 字幕预译缓存');
  }
})();
