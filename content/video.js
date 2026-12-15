/**
 * 视频字幕翻译与 YouTube 预翻译缓存回挂
 * - YouTube 模式（优先）：检查本地 IndexedDB 缓存 → 若无缓存则自动下载英文字幕（人工 > ASR）
 *   → 调用大模型 API / Google 翻译提前批量翻译并持久化到本地 → 翻译完成后按时间轴挂回原视频同步播放
 * - 通用站点模式（Bilibili / Netflix / Vimeo / TED 等）：识别 DOM 字幕容器并实时翻译
 * - 译文浮层支持自由拖拽、键盘方向键微调、九宫格预设、视口/视频画面相对定位、字号/透明度/对齐自定义
 */
(() => {
  const LT = globalThis.LT;
  if (!LT) return;
  if (LT.__videoLoaded) return;
  LT.__videoLoaded = true;

  /* ---------------------------------------------------------------- */
  /* 站点适配表                                                        */
  /* ---------------------------------------------------------------- */
  const SITES = [
    {
      id: 'youtube',
      label: 'YouTube',
      test: (h) => /(^|\.)youtube\.com$/.test(h) || /(^|\.)youtube-nocookie\.com$/.test(h),
      container: ['.ytp-caption-window-container', '.caption-window'],
      segments: '.ytp-caption-segment',
      video: 'video.html5-main-video, video'
    },
    {
      id: 'bilibili',
      label: '哔哩哔哩',
      test: (h) => /(^|\.)bilibili\.com$/.test(h) || /(^|\.)b23\.tv$/.test(h),
      container: [
        '.bpx-player-subtitle-panel-text',
        '.bpx-player-subtitle-wrap',
        '.bilibili-player-video-subtitle'
      ],
      segments: '.bpx-player-subtitle-panel-text span, .bilibili-player-video-subtitle span',
      video: 'video'
    },
    {
      id: 'netflix',
      label: 'Netflix',
      test: (h) => /(^|\.)netflix\.com$/.test(h),
      container: ['.player-timedtext-text-container', '.player-timedtext'],
      segments: '.player-timedtext-text-container span',
      video: 'video'
    },
    {
      id: 'primevideo',
      label: 'Prime Video',
      test: (h) => /(^|\.)primevideo\.com$/.test(h) || /(^|\.)amazon\.com$/.test(h),
      container: ['.atvwebplayersdk-captions-text', '[class*="captionsText"]'],
      segments: '',
      video: 'video'
    },
    {
      id: 'disney',
      label: 'Disney+',
      test: (h) => /(^|\.)disneyplus\.com$/.test(h),
      container: ['.dss-subtitle-renderer-cue-window', '[class*="subtitle-renderer"]'],
      segments: '',
      video: 'video'
    },
    {
      id: 'vimeo',
      label: 'Vimeo',
      test: (h) => /(^|\.)vimeo\.com$/.test(h),
      container: ['.vp-captions', '.vp-caption-text', '[class*="caption"]'],
      segments: '',
      video: 'video'
    },
    {
      id: 'ted',
      label: 'TED',
      test: (h) => /(^|\.)ted\.com$/.test(h),
      container: ['[class*="captions"]', '[data-testid*="caption"]'],
      segments: '',
      video: 'video'
    },
    {
      id: 'coursera',
      label: 'Coursera',
      test: (h) => /(^|\.)coursera\.org$/.test(h),
      container: ['[data-testid="caption-line"]', '[class*="caption"]'],
      segments: '',
      video: 'video'
    },
    {
      id: 'udemy',
      label: 'Udemy',
      test: (h) => /(^|\.)udemy\.com$/.test(h),
      container: ['[class*="well--text-cue"]', '[class*="caption-cue"]'],
      segments: '',
      video: 'video'
    },
    {
      id: 'twitter',
      label: 'X',
      test: (h) => /(^|\.)(x|twitter)\.com$/.test(h),
      container: ['[class*="caption"]', '[data-testid*="caption"]'],
      segments: '',
      video: 'video'
    }
  ];

  const GENERIC_SITE = { id: 'generic', label: '通用识别', test: () => false, container: [], segments: '', video: 'video' };

  function extractYoutubeVideoId() {
    try {
      const u = new URL(location.href);
      // 本地测试参数（用于在非 youtube 域名下端到端测试预翻译回挂管线）
      const mockVid = u.searchParams.get('yt_v');
      if (mockVid) return mockVid.trim();

      if (!/(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$/.test(u.hostname)) return '';
      if (u.pathname === '/watch') return (u.searchParams.get('v') || '').trim();
      const m = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{6,})/.exec(u.pathname);
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  function detectSite() {
    const host = location.hostname;
    if (extractYoutubeVideoId()) return SITES[0];
    return SITES.find((s) => s.test(host)) || GENERIC_SITE;
  }

  const site = detectSite();

  /* ---------------------------------------------------------------- */
  /* 状态                                                              */
  /* ---------------------------------------------------------------- */
  const state = {
    started: false,
    timer: null,
    ui: null,
    boundVideo: null,
    // DOM 实时字幕状态
    candidate: '',
    candidateSince: 0,
    shownText: '',
    translating: false,
    reqSeq: 0,
    lastError: '',
    failedText: '',
    hintShown: false,
    nextScanAt: 0,
    sig: '',
    active: false,
    // YouTube 预翻译与时间轴缓存回挂状态
    videoId: '',
    ytPhase: 'idle', // 'idle' | 'checking' | 'downloading' | 'translating' | 'mounted' | 'no-track' | 'error'
    ytBadge: '',
    ytProgressPct: 0,
    ytTranslatedCount: 0,
    ytTotalCount: 0,
    ytFromCache: false,
    ytEngineUsed: '',
    ytTrackInfo: '',
    ytCues: [],
    lastCueIdx: -1,
    pipelineSeq: 0
  };

  const TICK_MS = 200;
  const STABLE_MS = 260;

  /* ---------------------------------------------------------------- */
  /* 原生字幕隐藏控制（避免回挂后双层字幕打架）                           */
  /* ---------------------------------------------------------------- */
  const HIDE_CC_STYLE_ID = 'lt-yt-hide-native-cc';

  function syncNativeCcVisibility() {
    const shouldHide =
      state.started &&
      state.ytPhase === 'mounted' &&
      state.ytCues.length > 0 &&
      LT.settings?.video?.ytHideNativeCC !== false;

    let styleEl = document.getElementById(HIDE_CC_STYLE_ID);
    if (shouldHide) {
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = HIDE_CC_STYLE_ID;
        styleEl.textContent = `.ytp-caption-window-container { opacity: 0 !important; pointer-events: none !important; }`;
        (document.head || document.documentElement).appendChild(styleEl);
      }
    } else if (styleEl) {
      styleEl.remove();
    }
  }

  /* ---------------------------------------------------------------- */
  /* UI                                                                */
  /* ---------------------------------------------------------------- */
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .visually-hidden {
      position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }
    .wrap {
      position: fixed; transform: translate(-50%, -50%);
      min-width: 240px; max-width: 94vw;
      background: rgba(9, 13, 24, .84); color: #fff; border-radius: 12px;
      border: 1px solid rgba(255,255,255,.14);
      box-shadow: 0 16px 44px rgba(0,0,0,.42);
      backdrop-filter: blur(10px) saturate(1.1);
      font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      pointer-events: auto; overflow: hidden;
      transition: opacity .2s ease;
    }
    .wrap.hidden { display: none; }
    .bar {
      display: flex; align-items: center; gap: 5px; padding: 5px 8px 5px 10px;
      background: rgba(255,255,255,.06); cursor: grab;
      touch-action: none; -webkit-user-select: none; user-select: none;
      font-size: 11px; letter-spacing: .02em; color: rgba(255,255,255,.58);
    }
    .bar.dragging, .bar:active { cursor: grabbing; }
    .wrap.locked .bar { cursor: default; }
    .grip-btn {
      border: 0; background: transparent; color: rgba(255,255,255,.78);
      font: inherit; font-weight: 600; padding: 1px 4px; border-radius: 4px;
      cursor: inherit; display: inline-flex; align-items: center; gap: 5px;
    }
    .grip-btn:focus-visible {
      outline: 2px solid #60a5fa; outline-offset: 1px;
    }
    .badge {
      font-size: 10.5px; font-weight: 500; padding: 1px 6px; border-radius: 999px;
      background: rgba(59, 130, 246, .22); color: #93c5fd; border: 1px solid rgba(147, 197, 253, .24);
      white-space: nowrap; max-width: 210px; overflow: hidden; text-overflow: ellipsis;
    }
    .badge:empty { display: none; }
    .badge.ok { background: rgba(16, 185, 129, .2); color: #6ee7b7; border-color: rgba(110, 231, 183, .26); }
    .badge.warn { background: rgba(245, 158, 11, .22); color: #fcd34d; border-color: rgba(252, 211, 77, .28); }
    .grow { flex: 1; }
    .btn {
      border: 0; background: transparent; color: rgba(255,255,255,.65); cursor: pointer;
      font-size: 11px; padding: 2px 5px; border-radius: 5px; line-height: 1.4;
      pointer-events: auto; white-space: nowrap;
    }
    .btn:hover { background: rgba(255,255,255,.14); color: #fff; }
    .btn.on { color: #7dd3fc; }
    .btn.hidden { display: none; }
    .prog-track {
      height: 2.5px; width: 100%; background: rgba(255,255,255,.08); overflow: hidden;
    }
    .prog-track.hidden { display: none; }
    .prog-fill {
      height: 100%; width: 0%; background: linear-gradient(90deg, #3b82f6, #34d399);
      transition: width .25s ease;
    }
    .body {
      padding: 9px 15px 12px; text-align: center;
      -webkit-user-select: text; user-select: text;
    }
    .body.align-left { text-align: left; }
    .orig {
      font-size: 12.5px; line-height: 1.45; color: rgba(255,255,255,.56);
      margin-bottom: 4px; word-break: break-word;
    }
    .orig:empty { display: none; }
    .trans {
      font-size: 20px; line-height: 1.42; font-weight: 500; color: #fff;
      text-shadow: 0 1px 3px rgba(0,0,0,.55); word-break: break-word;
      min-height: 1.1em;
    }
    .trans:empty::after { content: '正在等待字幕…'; font-size: 13px; font-weight: 400; color: rgba(255,255,255,.42); }
    .trans.muted { font-size: 13.5px; font-weight: 400; color: rgba(255,255,255,.78); }
    .trans.loading { opacity: .62; }
    .actions-row {
      margin-top: 8px; display: flex; gap: 8px; justify-content: center; flex-wrap: wrap;
    }
    .actions-row.hidden { display: none; }
    .body.align-left .actions-row { justify-content: flex-start; }
    .act-pill {
      border: 1px solid rgba(147, 197, 253, .35); background: rgba(37, 99, 235, .28);
      color: #dbeafe; font-size: 11.5px; padding: 4px 10px; border-radius: 7px;
      cursor: pointer; font-family: inherit;
    }
    .act-pill:hover { background: rgba(37, 99, 235, .48); color: #fff; }
    .err {
      font-size: 11.5px; color: #fca5a5; margin-top: 6px; line-height: 1.4;
    }
    .err:empty { display: none; }
    .handle-line {
      position: absolute; left: 50%; bottom: 2px; width: 34px; height: 3px;
      border-radius: 2px; background: rgba(255,255,255,.18); transform: translateX(-50%);
      pointer-events: none;
    }
  `;

  function ensureUI() {
    if (state.ui) return state.ui;
    const ui = LT.mkShadow('lt-video-host', CSS);
    ui.layer.innerHTML = `
      <div class="visually-hidden" aria-live="polite" id="lt-live-pos"></div>
      <input type="file" class="visually-hidden" id="lt-sub-file" accept=".srt,.vtt,.xml,.json,.json3,text/plain" />
      <div class="wrap">
        <div class="bar">
          <button type="button" class="grip-btn" aria-label="字幕浮层拖拽手柄，聚焦后可用方向键微调位置">
            <span class="site">${site.label}</span>
          </button>
          <span class="badge"></span>
          <span class="grow"></span>
          <button type="button" class="btn hidden" data-act="retranslate" title="重新预翻译当前视频字幕并更新本地缓存">重译</button>
          <button type="button" class="btn hidden" data-act="import" title="手动导入本地 .srt / .vtt 英文字幕进行预翻译">导入</button>
          <button type="button" class="btn" data-act="align" title="切换文本居中/左对齐">居中</button>
          <button type="button" class="btn" data-act="font-" title="缩小字号">A-</button>
          <button type="button" class="btn" data-act="font+" title="放大字号">A+</button>
          <button type="button" class="btn" data-act="lock" title="锁定/解锁位置">🔓</button>
          <button type="button" class="btn" data-act="close" title="关闭字幕翻译">✕</button>
        </div>
        <div class="prog-track hidden"><div class="prog-fill"></div></div>
        <div class="body">
          <div class="orig"></div>
          <div class="trans"></div>
          <div class="actions-row hidden">
            <button type="button" class="act-pill" data-act="enable-live-cc">开启 CC 实时翻译</button>
            <button type="button" class="act-pill" data-act="import">导入本地字幕 (.srt/.vtt)</button>
            <button type="button" class="act-pill" data-act="retry-yt">重新获取整轨字幕</button>
          </div>
          <div class="err"></div>
        </div>
        <span class="handle-line"></span>
      </div>`;
    state.ui = ui;
    bindUI(ui);
    applyStyle();
    applyPosition();
    updateToolbarMode();
    return ui;
  }

  function q(sel) {
    return state.ui?.layer.querySelector(sel);
  }

  function updateToolbarMode() {
    const isYtMode = !!state.videoId && LT.settings?.video?.ytPretranslate !== false;
    const btnRetrans = q('.bar [data-act="retranslate"]');
    const btnImport = q('.bar [data-act="import"]');
    if (btnRetrans) btnRetrans.classList.toggle('hidden', !isYtMode);
    if (btnImport) btnImport.classList.toggle('hidden', !isYtMode);
  }

  function setBadge(text, tone = '') {
    state.ytBadge = text || '';
    const b = q('.badge');
    if (!b) return;
    b.textContent = state.ytBadge;
    b.className = 'badge' + (tone ? ` ${tone}` : '');
  }

  function setProgress(pct, visible) {
    state.ytProgressPct = pct;
    const track = q('.prog-track');
    const fill = q('.prog-fill');
    if (!track || !fill) return;
    track.classList.toggle('hidden', !visible);
    fill.style.width = `${clamp(Math.round(pct), 0, 100)}%`;
  }

  function toggleEmptyActions(show) {
    const row = q('.actions-row');
    if (row) row.classList.toggle('hidden', !show);
  }

  function applyStyle() {
    const v = LT.settings?.video || {};
    const trans = q('.trans');
    const orig = q('.orig');
    const wrap = q('.wrap');
    const body = q('.body');
    if (!trans || !orig || !wrap || !body) return;
    const fontSize = clamp(Number(v.fontSize) || 20, 12, 48);
    const origFontSize = Math.max(10, Math.round(fontSize * 0.75 * 10) / 10);
    trans.style.fontSize = `${fontSize}px`;
    orig.style.fontSize = `${origFontSize}px`;
    wrap.style.background = `rgba(9, 13, 24, ${Math.min(0.97, Math.max(0.25, Number(v.opacity) || 0.82))})`;
    orig.style.display = v.showOriginal === false ? 'none' : '';
    const alignLeft = v.textAlign === 'left';
    body.classList.toggle('align-left', alignLeft);
    const alignBtn = q('[data-act="align"]');
    if (alignBtn) alignBtn.textContent = alignLeft ? '左齐' : '居中';

    wrap.classList.toggle('locked', !!v.lockPosition);
    const lockBtn = q('[data-act="lock"]');
    if (lockBtn) {
      lockBtn.textContent = v.lockPosition ? '🔒' : '🔓';
      lockBtn.classList.toggle('on', !!v.lockPosition);
    }
    updateToolbarMode();
  }

  /**
   * 根据位置百分比计算锚点：
   * - anchorMode === 'player' 时，以当前视频画面框为参考系计算像素位置（并限制在视口内）
   * - anchorMode === 'viewport'（默认）时，以视口百分比定位
   */
  function anchorFor(x, y, widthPct) {
    const half = widthPct / 2;
    let tx;
    let left;
    if (x < 30) {
      tx = '0%';
      left = Math.min(x, 100 - widthPct - 1);
    } else if (x > 70) {
      tx = '-100%';
      left = Math.max(x, widthPct + 1);
    } else {
      tx = '-50%';
      left = clamp(x, half + 1, 100 - half - 1);
    }

    let ty;
    if (y < 25) ty = '0%';
    else if (y > 72) ty = '-100%';
    else ty = '-50%';

    return { left, top: y, tx, ty, transform: `translate(${tx}, ${ty})` };
  }

  function applyPosition(overrideX, overrideY) {
    const wrap = q('.wrap');
    if (!wrap) return;
    const v = LT.settings?.video || {};
    const pos = v.position || {};
    const x = clamp(Number(overrideX ?? pos.x) || 50, 2, 98);
    const y = clamp(Number(overrideY ?? pos.y) || 84, 2, 98);
    const width = clamp(Number(pos.width) || 62, 24, 96);
    const a = anchorFor(x, y, width);

    if (v.anchorMode === 'player') {
      const video = pickVideo();
      if (video) {
        const r = video.getBoundingClientRect();
        if (r.width > 120 && r.height > 80) {
          const pxWidth = Math.round((r.width * width) / 100);
          const pxLeft = clamp(Math.round(r.left + (r.width * a.left) / 100), 4, window.innerWidth - 4);
          const pxTop = clamp(Math.round(r.top + (r.height * a.top) / 100), 4, window.innerHeight - 4);
          wrap.style.width = `${Math.max(220, pxWidth)}px`;
          wrap.style.left = `${pxLeft}px`;
          wrap.style.top = `${pxTop}px`;
          wrap.style.transform = a.transform;
          return;
        }
      }
    }

    wrap.style.width = `${width}vw`;
    wrap.style.left = `${a.left}%`;
    wrap.style.top = `${a.top}%`;
    wrap.style.transform = a.transform;
  }

  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }

  /* ---------------------------------------------------------------- */
  /* 拖拽、键盘微调与控件                                               */
  /* ---------------------------------------------------------------- */
  const savePosition = LT.debounce((x, y) => {
    LT.setSettings({ video: { position: { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, preset: 'custom' } } });
  }, 450);

  const saveStyle = LT.debounce((patch) => {
    LT.setSettings({ video: patch });
  }, 350);

  function announcePosition(desc) {
    const live = q('#lt-live-pos');
    if (!live) return;
    live.textContent = `字幕浮层已${desc}`;
    setTimeout(() => {
      if (live.textContent === `字幕浮层已${desc}`) live.textContent = '';
    }, 1000);
  }

  function pointerToPercent(clientX, clientY) {
    const v = LT.settings?.video || {};
    if (v.anchorMode === 'player') {
      const video = pickVideo();
      if (video) {
        const r = video.getBoundingClientRect();
        if (r.width > 120 && r.height > 80) {
          return {
            x: clamp(((clientX - r.left) / r.width) * 100, 2, 98),
            y: clamp(((clientY - r.top) / r.height) * 100, 2, 98)
          };
        }
      }
    }
    return {
      x: clamp((clientX / window.innerWidth) * 100, 2, 98),
      y: clamp((clientY / window.innerHeight) * 100, 2, 98)
    };
  }

  function bindUI(ui) {
    const bar = ui.layer.querySelector('.bar');
    const grip = ui.layer.querySelector('.grip-btn');
    const fileInput = ui.layer.querySelector('#lt-sub-file');
    let dragging = false;

    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('.btn')) return;
      if (LT.settings?.video?.lockPosition) return;
      dragging = true;
      bar.classList.add('dragging');
      bar.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });

    bar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const { x, y } = pointerToPercent(e.clientX, e.clientY);
      applyPosition(x, y);
      ui.layer.dataset.px = String(x);
      ui.layer.dataset.py = String(y);
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      bar.classList.remove('dragging');
      const x = Number(ui.layer.dataset.px);
      const y = Number(ui.layer.dataset.py);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        savePosition(x, y);
        announcePosition('移动到新位置');
      }
    };
    bar.addEventListener('pointerup', endDrag);
    bar.addEventListener('pointercancel', endDrag);
    bar.addEventListener('lostpointercapture', endDrag);

    // 键盘无障碍方向键移动浮层
    grip?.addEventListener('keydown', (e) => {
      if (LT.settings?.video?.lockPosition) return;
      const step = e.shiftKey ? 5 : 2;
      const pos = LT.settings?.video?.position || {};
      let x = Number(pos.x) || 50;
      let y = Number(pos.y) || 84;
      let dir = '';
      if (e.key === 'ArrowLeft') {
        x = clamp(x - step, 2, 98);
        dir = '向左移动';
      } else if (e.key === 'ArrowRight') {
        x = clamp(x + step, 2, 98);
        dir = '向右移动';
      } else if (e.key === 'ArrowUp') {
        y = clamp(y - step, 2, 98);
        dir = '向上移动';
      } else if (e.key === 'ArrowDown') {
        y = clamp(y + step, 2, 98);
        dir = '向下移动';
      } else {
        return;
      }
      e.preventDefault();
      if (LT.settings?.video?.position) {
        LT.settings.video.position.x = x;
        LT.settings.video.position.y = y;
      }
      applyPosition(x, y);
      savePosition(x, y);
      announcePosition(dir);
    });

    fileInput?.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      const vid = state.videoId || extractYoutubeVideoId() || `local_${ location.hostname }`;
      try {
        const rawText = await file.text();
        setBadge('正在导入字幕…');
        const res = await chrome.runtime.sendMessage({
          type: 'LT_SUB_IMPORT_RAW',
          videoId: vid,
          title: document.title,
          filename: file.name,
          rawText
        });
        if (!res?.ok) throw new Error(res?.error || '导入失败');
        LT.toast(`已导入 ${res.raw?.cueCount || 0} 条字幕，开始提前翻译…`);
        state.videoId = vid;
        runYoutubePipeline({ forceTranslate: true });
      } catch (err) {
        LT.toast('导入字幕失败：' + (err?.message || err), 'error');
      }
    });

    ui.layer.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const v = LT.settings?.video || {};
      if (act === 'close') {
        LT.setSettings({ video: { enabled: false } });
        LT.toast('已关闭字幕翻译，可在插件面板重新开启');
      } else if (act === 'lock') {
        const nextLock = !v.lockPosition;
        if (LT.settings?.video) LT.settings.video.lockPosition = nextLock;
        applyStyle();
        saveStyle({ lockPosition: nextLock });
        LT.toast(nextLock ? '位置已锁定' : '位置已解锁，可拖动');
      } else if (act === 'font+') {
        const nextSize = Math.min(48, (Number(v.fontSize) || 20) + 2);
        if (LT.settings?.video) LT.settings.video.fontSize = nextSize;
        applyStyle();
        saveStyle({ fontSize: nextSize });
      } else if (act === 'font-') {
        const nextSize = Math.max(12, (Number(v.fontSize) || 20) - 2);
        if (LT.settings?.video) LT.settings.video.fontSize = nextSize;
        applyStyle();
        saveStyle({ fontSize: nextSize });
      } else if (act === 'align') {
        const nextAlign = v.textAlign === 'left' ? 'center' : 'left';
        if (LT.settings?.video) LT.settings.video.textAlign = nextAlign;
        applyStyle();
        saveStyle({ textAlign: nextAlign });
      } else if (act === 'retranslate') {
        if (!state.videoId) state.videoId = extractYoutubeVideoId();
        if (state.videoId) {
          LT.toast('开始重新翻译当前视频字幕并更新本地缓存…');
          runYoutubePipeline({ forceTranslate: true });
        }
      } else if (act === 'import') {
        fileInput?.click();
      } else if (act === 'retry-yt') {
        runYoutubePipeline({ forceTranslate: false });
      } else if (act === 'enable-live-cc') {
        const ccBtn = document.querySelector('.ytp-subtitles-button');
        if (ccBtn && ccBtn.getAttribute('aria-disabled') !== 'true') {
          if (ccBtn.getAttribute('aria-pressed') === 'false') ccBtn.click();
          toggleEmptyActions(false);
          setBadge('CC 实时翻译', '');
          render({ original: '', translated: '已开启播放器 CC，等待画面出现字幕后实时翻译…', muted: true });
          // 1.5 秒后再尝试一次看开启 CC 是否触发了整轨字幕拦截，若有则自动升级为整轨预翻译回挂
          setTimeout(() => {
            if (state.ytPhase === 'no-track') runYoutubePipeline({ forceTranslate: false });
          }, 1500);
        } else {
          LT.toast('当前播放器 CC 按钮不可用，该视频暂无任何自动识别字幕，请导入本地字幕文件', 'error');
        }
      }
    });
  }

  /* ---------------------------------------------------------------- */
  /* YouTube 预翻译缓存与时间轴回挂核心                                 */
  /* ---------------------------------------------------------------- */

  function engineShortLabel(eng) {
    return eng === 'llm' ? '大模型' : 'Google';
  }

  function mountTimelineRecord(record, { fromCache = false } = {}) {
    if (!record?.cues?.length) return;
    state.ytCues = record.cues;
    state.ytPhase = 'mounted';
    state.ytFromCache = fromCache;
    state.ytEngineUsed = record.engine || LT.settings?.engine || 'google';
    state.ytTranslatedCount = record.translatedCount || record.cues.length;
    state.ytTotalCount = record.totalCount || record.cues.length;
    state.lastCueIdx = -2;
    state.lastError = '';

    ensureUI();
    toggleEmptyActions(false);
    setProgress(100, false);
    const cacheTag = fromCache ? '缓存回挂' : '预译完成';
    const asrTag = record.isAsr ? ' · 自动英字' : ' · 英字';
    setBadge(`${cacheTag} · ${engineShortLabel(state.ytEngineUsed)}${asrTag}`, 'ok');

    syncNativeCcVisibility();
    bindVideoTimelineEvents();
    syncTimelineToVideo(true);
  }

  function findCueIndexAt(cues, timeMs) {
    let lo = 0;
    let hi = cues.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].startMs <= timeMs) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candidate >= 0 && timeMs <= cues[candidate].endMs + 120) {
      return candidate;
    }
    return -1;
  }

  function syncTimelineToVideo(forceRender = false) {
    if (!state.started || state.ytPhase !== 'mounted' || !state.ytCues.length) return;
    const video = pickVideo();
    if (!video) return;

    const timeMs = Math.round((Number(video.currentTime) || 0) * 1000);
    const idx = findCueIndexAt(state.ytCues, timeMs);
    if (!forceRender && idx === state.lastCueIdx) return;
    state.lastCueIdx = idx;

    if (idx >= 0) {
      const cue = state.ytCues[idx];
      render({
        original: cue.orig,
        translated: cue.trans || cue.orig,
        muted: false,
        loading: false,
        error: ''
      });
    } else {
      // 当前时刻处于静音/无台词间隙：保持浮层可见或安静提示，避免画面频繁闪跳
      render({
        original: '',
        translated: '♪',
        muted: true,
        loading: false,
        error: ''
      });
    }
  }

  function onVideoTimeEvent() {
    syncTimelineToVideo(false);
  }

  function bindVideoTimelineEvents() {
    const video = pickVideo();
    if (!video || video === state.boundVideo) return;
    unbindVideoTimelineEvents();
    state.boundVideo = video;
    video.addEventListener('timeupdate', onVideoTimeEvent);
    video.addEventListener('seeked', onVideoTimeEvent);
    video.addEventListener('play', onVideoTimeEvent);
    video.addEventListener('loadedmetadata', onVideoTimeEvent);
  }

  function unbindVideoTimelineEvents() {
    if (!state.boundVideo) return;
    state.boundVideo.removeEventListener('timeupdate', onVideoTimeEvent);
    state.boundVideo.removeEventListener('seeked', onVideoTimeEvent);
    state.boundVideo.removeEventListener('play', onVideoTimeEvent);
    state.boundVideo.removeEventListener('loadedmetadata', onVideoTimeEvent);
    state.boundVideo = null;
  }

  async function runYoutubePipeline({ forceTranslate = false } = {}) {
    const vid = extractYoutubeVideoId() || state.videoId;
    if (!vid || !state.started) return;

    const seq = ++state.pipelineSeq;
    state.videoId = vid;
    state.ytCues = [];
    state.lastCueIdx = -1;
    syncNativeCcVisibility();

    ensureUI();
    updateToolbarMode();
    toggleEmptyActions(false);

    const engine = LT.settings?.engine || 'google';
    const targetLang = LT.settings?.targetLang || 'zh-CN';

    // 1. 优先查询本地缓存
    if (!forceTranslate) {
      state.ytPhase = 'checking';
      setBadge('检查本地缓存…');
      setProgress(0, false);
      render({ original: '', translated: '正在检查本地字幕缓存…', muted: true });

      const cacheRes = await chrome.runtime.sendMessage({
        type: 'LT_SUB_GET_CACHE',
        videoId: vid,
        engine,
        targetLang
      });
      if (seq !== state.pipelineSeq || !state.started) return;

      // 精确命中本地已完成译文缓存 → 直接回挂播放
      if (cacheRes?.ok && cacheRes.record?.status === 'done' && cacheRes.record.cues?.length) {
        mountTimelineRecord(cacheRes.record, { fromCache: true });
        return;
      }

      // 若当前选了 LLM 但未配好 API Key，且本地有同语种 Google 缓存，先回挂已有缓存
      const llmIncomplete =
        engine === 'llm' && (!LT.settings?.engines?.llm?.apiKey || !LT.settings?.engines?.llm?.baseUrl);
      if (llmIncomplete && cacheRes?.ok && cacheRes.altRecord?.status === 'done') {
        mountTimelineRecord(cacheRes.altRecord, { fromCache: true });
        return;
      }

      // 后台任务已在运行中 → 展示当前进度，等待推送完成后挂回
      if (cacheRes?.ok && cacheRes.running && cacheRes.progress) {
        const { translatedCount = 0, totalCount = 1 } = cacheRes.progress;
        const pct = Math.round((translatedCount / Math.max(1, totalCount)) * 100);
        state.ytPhase = 'translating';
        state.ytTranslatedCount = translatedCount;
        state.ytTotalCount = totalCount;
        setBadge(`预翻译中 ${pct}%`, 'warn');
        setProgress(pct, true);
        render({
          original: `英文字幕共 ${totalCount} 句`,
          translated: `正在使用${engineShortLabel(engine)}提前翻译字幕（${translatedCount}/${totalCount}）… 翻译完成后自动挂回播放`,
          muted: true
        });
        return;
      }

      // 2. 本地尚无原文字幕缓存 → 优先下载英文字幕（人工 > 自动生成 ASR）
      if (!cacheRes?.hasRaw) {
        state.ytPhase = 'downloading';
        setBadge('下载英文字幕…', 'warn');
        render({
          original: '',
          translated: '正在探测并下载视频英文字幕轨（优先人工字幕，其次自动生成字幕）…',
          muted: true
        });

        const rawRes = await chrome.runtime.sendMessage({
          type: 'LT_SUB_FETCH_RAW',
          videoId: vid
        });
        if (seq !== state.pipelineSeq || !state.started) return;

        if (!rawRes?.ok) {
          state.ytPhase = 'no-track';
          setBadge('无英文字幕轨', 'warn');
          setProgress(0, false);
          toggleEmptyActions(true);
          render({
            original: '',
            translated: rawRes?.error || '该视频未提供可下载的英文字幕轨，您可以手动导入 .srt/.vtt 字幕，或开启播放器 CC 实时翻译。',
            muted: true
          });
          return;
        }
        state.ytTrackInfo = `${rawRes.raw?.trackName || 'English'} (${rawRes.raw?.cueCount || 0} 句)`;
      } else if (cacheRes.rawMeta) {
        state.ytTrackInfo = `${cacheRes.rawMeta.trackName || 'English'} · 本地原文缓存 (${cacheRes.rawMeta.cueCount} 句)`;
      }
    }

    // 3. 启动后台批量提前翻译（大模型 API 或 Google 翻译）
    state.ytPhase = 'translating';
    setBadge(`准备提前翻译…`, 'warn');
    setProgress(3, true);
    render({
      original: state.ytTrackInfo ? `已就绪：${state.ytTrackInfo}` : '',
      translated: `正在调用${engineShortLabel(engine)}提前翻译整轨字幕，完成后自动挂回原视频播放…`,
      muted: true
    });

    const startRes = await chrome.runtime.sendMessage({
      type: 'LT_SUB_START_PRETRANSLATE',
      videoId: vid,
      engine,
      targetLang,
      force: forceTranslate
    });
    if (seq !== state.pipelineSeq || !state.started) return;

    if (!startRes?.ok) {
      state.ytPhase = 'error';
      setBadge('预翻译失败', 'warn');
      setProgress(0, false);
      render({
        original: state.ytTrackInfo,
        translated: '无法启动提前翻译',
        muted: true,
        error: startRes?.error || '请检查翻译引擎配置'
      });
      return;
    }

    if (startRes.status === 'done' && startRes.record) {
      mountTimelineRecord(startRes.record, { fromCache: !!startRes.fromCache });
      return;
    }

    const total = startRes.totalCount || 1;
    const done = startRes.translatedCount || 0;
    const pct = Math.round((done / Math.max(1, total)) * 100);
    state.ytTranslatedCount = done;
    state.ytTotalCount = total;
    setBadge(`预翻译 ${pct}% · ${engineShortLabel(engine)}`, 'warn');
    setProgress(Math.max(4, pct), true);
    render({
      original: state.ytTrackInfo || `英文字幕共 ${total} 句`,
      translated: `正在使用${engineShortLabel(engine)}提前翻译字幕（${done}/${total} · ${pct}%），翻译完成后自动挂回播放…`,
      muted: true
    });
  }

  // 接收后台预翻译实时进度与完成通知
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== 'LT_SUB_PROGRESS') return;
    if (!state.started || !state.videoId || msg.videoId !== state.videoId) return;

    const currentEngine = LT.settings?.engine || 'google';
    const currentTarget = LT.settings?.targetLang || 'zh-CN';
    if (msg.engine !== currentEngine || msg.targetLang !== currentTarget) return;

    if (msg.status === 'error') {
      state.ytPhase = 'error';
      setBadge('翻译中断', 'warn');
      setProgress(0, false);
      render({
        original: `已完成 ${msg.translatedCount || 0}/${msg.totalCount || 0} 句（已缓存到本地，点“重译”可断点续传）`,
        translated: '提前翻译过程中出错',
        muted: true,
        error: msg.error || '网络或接口异常'
      });
      return;
    }

    const total = Math.max(1, Number(msg.totalCount) || 1);
    const done = Number(msg.translatedCount) || 0;
    const pct = Math.round((done / total) * 100);
    state.ytTranslatedCount = done;
    state.ytTotalCount = total;

    if (msg.status === 'done' && msg.record) {
      mountTimelineRecord(msg.record, { fromCache: false });
      LT.toast(`字幕提前翻译完成（共 ${total} 句），已缓存到本地并挂回视频播放`);
    } else {
      state.ytPhase = 'translating';
      setBadge(`预翻译 ${pct}% · ${engineShortLabel(msg.engine)}`, 'warn');
      setProgress(pct, true);
      render({
        original: state.ytTrackInfo || `英文字幕共 ${total} 句`,
        translated: `正在使用${engineShortLabel(msg.engine)}提前翻译字幕（${done}/${total} · ${pct}%），完成后自动挂回播放…`,
        muted: true,
        error: ''
      });
    }
  });

  /* ---------------------------------------------------------------- */
  /* 视频与通用站点 DOM 字幕定位（非 YouTube 或无轨道兜底）               */
  /* ---------------------------------------------------------------- */
  function pickVideo() {
    const videos = Array.from(document.querySelectorAll('video')).filter((v) => {
      const r = v.getBoundingClientRect();
      return r.width > 120 && r.height > 80 && getComputedStyle(v).visibility !== 'hidden';
    });
    if (!videos.length) return null;
    videos.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const playA = !a.paused && !a.ended ? 1 : 0;
      const playB = !b.paused && !b.ended ? 1 : 0;
      if (playA !== playB) return playB - playA;
      return rb.width * rb.height - ra.width * ra.height;
    });
    return videos[0];
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity || 1) > 0.05;
  }

  function hasText(el) {
    return (el.textContent || '').replace(/\s+/g, '').length > 0;
  }

  function findCaptionRoot(video) {
    const vRect = video.getBoundingClientRect();

    for (const sel of site.container) {
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      const usable = Array.from(nodes).filter((n) => hasText(n) && isVisible(n));
      if (usable.length) {
        const scored = usable
          .map((n) => {
            const r = n.getBoundingClientRect();
            const overlap =
              Math.max(0, Math.min(r.bottom, vRect.bottom) - Math.max(r.top, vRect.top)) *
              Math.max(0, Math.min(r.right, vRect.right) - Math.max(r.left, vRect.left));
            const lower = r.top > vRect.top + vRect.height * 0.25;
            return { n, score: overlap * (lower ? 1 : 0.4) };
          })
          .sort((a, b) => b.score - a.score);
        if (scored[0]?.score > 0) return scored[0].n;
      }
    }

    const patterns = [
      '[class*="caption"]', '[id*="caption"]',
      '[class*="subtitle"]', '[id*="subtitle"]',
      '[class*="subtitles"]', '[class*="cue"]',
      '[class*="text-track"]', '[data-testid*="caption"]'
    ];
    let pool = [];
    try {
      pool = Array.from(document.querySelectorAll(patterns.join(',')));
    } catch {
      pool = [];
    }

    const candidates = pool
      .filter((n) => n !== video && !n.contains(video) && hasText(n) && isVisible(n))
      .filter((n) => {
        const r = n.getBoundingClientRect();
        const inside =
          r.left >= vRect.left - 40 &&
          r.right <= vRect.right + 40 &&
          r.top >= vRect.top - 40 &&
          r.bottom <= vRect.bottom + 40;
        const lowerHalf = r.top > vRect.top + vRect.height * 0.35;
        return inside && lowerHalf && r.height < vRect.height * 0.6;
      })
      .map((n) => {
        const r = n.getBoundingClientRect();
        return { n, area: r.width * r.height, len: (n.textContent || '').trim().length };
      })
      .sort((a, b) => a.area - b.area || b.len - a.len);

    return candidates[0]?.n || null;
  }

  function extractText(root) {
    if (!root) return '';

    if (site.segments) {
      let segs = [];
      try {
        segs = Array.from(root.querySelectorAll(site.segments));
      } catch {
        segs = [];
      }
      if (segs.length) {
        const joined = segs
          .map((s) => (s.textContent || '').trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (joined) return joined;
      }
    }

    return (root.innerText || root.textContent || '')
      .replace(/\u200b/g, '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /* ---------------------------------------------------------------- */
  /* 渲染与实时翻译                                                    */
  /* ---------------------------------------------------------------- */
  const CJK = /[\u4e00-\u9fff]/g;

  function looksLikeTarget(text, target) {
    if (!text) return false;
    if (target.startsWith('zh') || target === 'ja') {
      const cjk = (text.match(CJK) || []).length;
      return cjk / text.length > 0.45;
    }
    return false;
  }

  function render({ original, translated, loading, muted, error }) {
    const ui = ensureUI();
    const origEl = ui.layer.querySelector('.orig');
    const transEl = ui.layer.querySelector('.trans');
    const errEl = ui.layer.querySelector('.err');
    const wrap = ui.layer.querySelector('.wrap');
    const showOrig = LT.settings?.video?.showOriginal !== false;

    origEl.textContent = showOrig ? original || '' : '';
    if (translated !== undefined) {
      transEl.textContent = translated || '';
      transEl.classList.toggle('loading', !!loading);
      transEl.classList.toggle('muted', !!muted);
    } else if (loading) {
      transEl.classList.add('loading');
    }
    errEl.textContent = error || '';
    wrap.classList.remove('hidden');
    state.active = true;
  }

  function hideCard() {
    const wrap = q('.wrap');
    if (wrap) wrap.classList.add('hidden');
    state.active = false;
    state.shownText = '';
  }

  async function translateCaption(text) {
    const seq = ++state.reqSeq;
    const target = LT.settings?.targetLang || 'zh-CN';

    if (looksLikeTarget(text, target)) {
      render({ original: '', translated: text });
      state.shownText = text;
      return;
    }

    state.translating = true;
    render({ original: text, translated: state.shownText, loading: true });

    try {
      const [result] = await LT.translate([text]);
      if (seq !== state.reqSeq) return;
      const out = (result || '').trim();
      render({ original: text, translated: out || text });
      state.shownText = out || text;
      state.lastError = '';
      state.failedText = '';
    } catch (e) {
      if (seq !== state.reqSeq) return;
      const msg = e?.message || '翻译失败';
      state.failedText = text;
      render({ original: text, translated: state.shownText, error: msg });
      if (state.lastError !== msg) {
        state.lastError = msg;
        LT.toast('字幕翻译失败：' + msg, 'error');
      }
    } finally {
      state.translating = false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* 主循环                                                            */
  /* ---------------------------------------------------------------- */
  function tick() {
    if (!state.started) return;
    const settings = LT.settings || {};
    const v = settings.video || {};

    if (!settings.enabled || v.enabled === false) {
      hideCard();
      return;
    }

    const video = pickVideo();
    if (!video) return;

    if (v.anchorMode === 'player') applyPosition();

    // YouTube 预翻译缓存回挂模式
    const currentVid = extractYoutubeVideoId();
    if (currentVid && v.ytPretranslate !== false) {
      if (currentVid !== state.videoId || state.ytPhase === 'idle') {
        state.videoId = currentVid;
        runYoutubePipeline({ forceTranslate: false });
        return;
      }

      if (state.ytPhase === 'mounted') {
        bindVideoTimelineEvents();
        syncTimelineToVideo(false);
        return;
      }

      // 正在检查缓存 / 下载字幕 / 预翻译时，保持进度浮层显示，不走 DOM 抢占
      if (state.ytPhase === 'checking' || state.ytPhase === 'downloading' || state.ytPhase === 'translating' || state.ytPhase === 'error') {
        return;
      }
      // 若 state.ytPhase === 'no-track'，若用户在播放器里手动打开了可见 DOM 字幕，允许下方 DOM 实时模式接管；否则保留导入提示卡片
    }

    // 通用 DOM 实时字幕抓取模式
    if (Date.now() < state.nextScanAt) return;

    const root = findCaptionRoot(video);
    if (!root) {
      state.nextScanAt = Date.now() + 1200;
      if (state.ytPhase === 'no-track') return;
      if (state.active) hideCard();
      if (!state.hintShown) {
        state.hintShown = true;
        setTimeout(() => (state.hintShown = false), 20000);
        LT.toast(`已识别 ${site.label}，但未检测到字幕。请在播放器中开启字幕（CC）后自动翻译。`);
      }
      return;
    }

    const text = extractText(root);
    if (!text) {
      if (state.ytPhase !== 'no-track' && state.active) hideCard();
      return;
    }

    toggleEmptyActions(false);
    const now = Date.now();
    if (text !== state.candidate) {
      state.candidate = text;
      state.candidateSince = now;
      state.failedText = '';
      if (text !== state.shownText) render({ original: text, translated: state.shownText || '…', loading: true });
      return;
    }

    if (now - state.candidateSince < STABLE_MS) return;
    if (state.translating) return;
    if (text === state.shownText) return;
    if (text === state.failedText) return;
    if (text.length < 2) return;

    translateCaption(text);
  }

  /* ---------------------------------------------------------------- */
  /* 启停                                                              */
  /* ---------------------------------------------------------------- */
  function start() {
    if (state.started) return;
    state.started = true;
    state.sig = `${LT.settings?.engine || 'google'}|${LT.settings?.targetLang || 'zh-CN'}|${LT.settings?.video?.ytPretranslate !== false}`;
    ensureUI();
    state.timer = setInterval(tick, TICK_MS);
    tick();
    LT.log(`视频字幕翻译已启动：${site.label}`);
  }

  function stop() {
    state.started = false;
    state.pipelineSeq += 1;
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    unbindVideoTimelineEvents();
    state.ytPhase = 'idle';
    state.ytCues = [];
    state.videoId = '';
    syncNativeCcVisibility();
    if (state.ui) {
      state.ui.destroy();
      state.ui = null;
    }
    state.active = false;
    state.candidate = '';
    state.shownText = '';
  }

  function maybeStart() {
    const settings = LT.settings || {};
    const v = settings.video || {};
    if (!settings.enabled || v.enabled === false) {
      stop();
      return;
    }
    if (v.autoDetect === false && !state.forced) {
      if (state.started) stop();
      return;
    }
    if (pickVideo() || extractYoutubeVideoId()) start();
  }

  /* ---------------------------------------------------------------- */
  /* 对外接口                                                          */
  /* ---------------------------------------------------------------- */
  LT.videoStatus = () => ({
    site: site.id,
    siteLabel: site.label,
    hasVideo: !!(pickVideo() || extractYoutubeVideoId()),
    started: state.started,
    active: state.active,
    error: state.lastError,
    videoId: state.videoId || extractYoutubeVideoId(),
    ytPhase: state.ytPhase,
    ytBadge: state.ytBadge,
    ytFromCache: state.ytFromCache,
    ytTranslatedCount: state.ytTranslatedCount,
    ytTotalCount: state.ytTotalCount
  });

  LT.videoToggle = () => {
    const v = LT.settings?.video || {};
    const next = !(v.enabled !== false && state.started);
    state.forced = next;
    LT.setSettings({ video: { enabled: next } }).then(() => {
      if (next) start();
      else stop();
      LT.toast(next ? `已开启 ${site.label} 字幕翻译` : '已关闭字幕翻译');
    });
  };

  LT.videoRetranslate = (force = true) => {
    if (!state.started) start();
    const vid = extractYoutubeVideoId() || state.videoId;
    if (!vid) return { ok: false, error: '当前不是支持预翻译的 YouTube 视频页' };
    state.videoId = vid;
    runYoutubePipeline({ forceTranslate: !!force });
    return { ok: true, videoId: vid };
  };

  LT.onSettingsChange((settings) => {
    applyStyle();
    applyPosition();
    syncNativeCcVisibility();

    const sig = `${settings.engine}|${settings.targetLang}|${settings.video?.ytPretranslate !== false}`;
    const sigChanged = !!(state.sig && sig !== state.sig);
    state.sig = sig;

    if (!settings.enabled || settings.video?.enabled === false) {
      hideCard();
      if (state.started) stop();
      return;
    }

    if (!state.started) {
      maybeStart();
      return;
    }

    if (sigChanged) {
      state.shownText = '';
      state.failedText = '';
      state.candidate = '';
      state.reqSeq += 1;

      const vid = extractYoutubeVideoId();
      if (vid && settings.video?.ytPretranslate !== false) {
        state.videoId = vid;
        runYoutubePipeline({ forceTranslate: false });
      } else {
        state.ytPhase = 'idle';
        state.ytCues = [];
        setBadge('');
        setProgress(0, false);
        syncNativeCcVisibility();
      }
    }
  });

  // 监听 YouTube SPA 站内导航及窗口尺寸变化
  window.addEventListener('resize', () => {
    if (state.started) applyPosition();
  });
  window.addEventListener('yt-navigate-finish', () => {
    state.hintShown = false;
    const vid = extractYoutubeVideoId();
    if (vid && vid !== state.videoId) {
      state.ytPhase = 'idle';
      if (state.started) {
        state.videoId = vid;
        runYoutubePipeline({ forceTranslate: false });
      } else {
        maybeStart();
      }
    } else {
      setTimeout(maybeStart, 80);
    }
  });

  document.addEventListener('loadedmetadata', () => maybeStart(), true);
  window.addEventListener('popstate', () => setTimeout(maybeStart, 100));
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      state.hintShown = false;
      const vid = extractYoutubeVideoId();
      if (vid !== state.videoId) {
        state.ytPhase = 'idle';
      }
      setTimeout(maybeStart, 80);
    }
  }, 500);

  (async () => {
    await LT.ready;
    maybeStart();
  })();
})();
