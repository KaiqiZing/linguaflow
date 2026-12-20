/**
 * YouTube 与 X (Twitter) 视频字幕预译、音轨转写与双语回挂控制器
 *
 * 支持平台：
 *  1) YouTube 视频播放页（watch / shorts / embed / live）
 *  2) X (x.com / twitter.com) 含视频推文页与时间线播放视频：
 *     - 自带自动英文字幕的视频（HLS WebVTT）：直接提取字幕 → 并发预翻译 → 本地缓存 → 时间轴回挂
 *     - 有音轨但无字幕的视频：自动提取 16kHz 音频 → AI 语音识别生成英文字幕 → 并发预翻译 → 本地缓存 → 时间轴回挂
 *     - 字幕字号、内边距与浮层宽度随 X 视频播放器实际尺寸（小卡片 / 竖屏 / 灯箱放大 / 全屏）实时动态自适应
 *  其他非支持视频网站零注入、不自动跳出翻译字幕浮层。
 */
(() => {
  const LT = globalThis.LT;
  if (!LT) return;
  if (LT.__videoLoaded) return;
  LT.__videoLoaded = true;

  /* ---------------------------------------------------------------- */
  /* 平台识别与当前激活视频定位                                         */
  /* ---------------------------------------------------------------- */
  const YT_SITE = {
    id: 'youtube',
    label: 'YouTube',
    container: ['.ytp-caption-window-container', '.caption-window'],
    segments: '.ytp-caption-segment'
  };

  const X_SITE = {
    id: 'x',
    label: 'X',
    container: [],
    segments: ''
  };

  function isYoutubeHost() {
    return /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$/.test(location.hostname);
  }

  function isXHost() {
    return /(^|\.)(x|twitter)\.com$/.test(location.hostname);
  }

  function isLocalTestHost() {
    return location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  }

  function detectPlatformSite() {
    try {
      const u = new URL(location.href);
      if (isLocalTestHost()) {
        if (u.searchParams.has('x_v')) return X_SITE;
        if (u.searchParams.has('yt_v')) return YT_SITE;
      }
    } catch { /* ignore */ }
    if (isXHost()) return X_SITE;
    return YT_SITE;
  }

  function extractYoutubeVideoId() {
    try {
      const u = new URL(location.href);
      const mockVid = u.searchParams.get('yt_v');
      if (mockVid && isLocalTestHost()) return mockVid.trim();

      if (!isYoutubeHost()) return '';
      if (u.pathname === '/watch') return (u.searchParams.get('v') || '').trim();
      const m = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{6,})/.exec(u.pathname);
      return m ? m[1] : '';
    } catch {
      return '';
    }
  }

  function extractMediaIdFromAttr(str) {
    const s = String(str || '');
    const m = /(?:ext_tw_video|amplify_video|tweet_video|ext_tw_video_thumb|amplify_video_thumb)\/(\d{6,})/.exec(s);
    if (m) return m[1];
    const pk = /pbs\.twimg\.com\/media\/([A-Za-z0-9_-]{6,})/.exec(s);
    return pk ? pk[1] : '';
  }

  function extractXVideoIdForElement(videoEl) {
    try {
      const u = new URL(location.href);
      const mockX = u.searchParams.get('x_v');
      if (mockX && isLocalTestHost()) {
        const clean = mockX.trim();
        return clean.startsWith('x_') ? clean : `x_${clean}`;
      }
    } catch { /* ignore */ }

    if (!isXHost() || !videoEl) return '';

    // 1. 优先从包裹该 <video> 的推文卡片 (<article>) 中提取精确的 /status/<tweetId>
    const article = videoEl.closest('article, [data-testid="tweet"]');
    if (article) {
      const links = Array.from(article.querySelectorAll('a[href*="/status/"]'));
      for (const a of links) {
        const m = /\/status\/(\d{8,})/.exec(a.getAttribute('href') || '');
        if (m) return `x_${m[1]}`;
      }
    }

    // 2. 若在推文详情页或媒体灯箱页，从地址栏提取 /status/<tweetId>
    const urlMatch = /\/status\/(\d{8,})/.exec(location.pathname);
    if (urlMatch) return `x_${urlMatch[1]}`;

    // 3. 从 <video poster="..."> 或 src 中提取唯一 mediaId / posterKey
    const mid =
      extractMediaIdFromAttr(videoEl.getAttribute('poster')) ||
      extractMediaIdFromAttr(videoEl.currentSrc || videoEl.src);
    if (mid) return `x_${mid}`;

    return '';
  }

  let lastInteractedVideo = null;
  document.addEventListener(
    'pointerdown',
    (e) => {
      const container = e.target?.closest?.('[data-testid="videoPlayer"], [role="group"], article');
      const v = container?.querySelector?.('video') || (e.target?.tagName === 'VIDEO' ? e.target : null);
      if (v) lastInteractedVideo = v;
    },
    true
  );

  function viewportOverlapRatio(rect) {
    if (rect.width < 10 || rect.height < 10) return 0;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const ix = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const iy = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    return (ix * iy) / (rect.width * rect.height);
  }

  function pickVideo() {
    const site = detectPlatformSite();
    const videos = Array.from(document.querySelectorAll('video')).filter((v) => {
      const r = v.getBoundingClientRect();
      const minW = site.id === 'x' ? 140 : 120;
      const minH = site.id === 'x' ? 100 : 80;
      if (r.width < minW || r.height < minH) return false;
      if (getComputedStyle(v).visibility === 'hidden') return false;
      // 在 X 信息流中，忽略已滚出可视区域超过 75% 的视频
      if (site.id === 'x' && !document.fullscreenElement && viewportOverlapRatio(r) < 0.25) {
        return false;
      }
      return true;
    });
    if (!videos.length) return null;

    const urlStatusMatch = /\/status\/(\d{8,})/.exec(location.pathname);
    const urlTweetId = urlStatusMatch ? `x_${urlStatusMatch[1]}` : '';

    videos.sort((a, b) => {
      const playUnmutedA = !a.paused && !a.ended && !a.muted ? 1 : 0;
      const playUnmutedB = !b.paused && !b.ended && !b.muted ? 1 : 0;
      if (playUnmutedA !== playUnmutedB) return playUnmutedB - playUnmutedA;

      const playA = !a.paused && !a.ended ? 1 : 0;
      const playB = !b.paused && !b.ended ? 1 : 0;
      if (playA !== playB) return playB - playA;

      if (lastInteractedVideo && (a === lastInteractedVideo || b === lastInteractedVideo)) {
        return a === lastInteractedVideo ? -1 : 1;
      }

      if (site.id === 'x' && urlTweetId) {
        const matchA = extractXVideoIdForElement(a) === urlTweetId ? 1 : 0;
        const matchB = extractXVideoIdForElement(b) === urlTweetId ? 1 : 0;
        if (matchA !== matchB) return matchB - matchA;
      }

      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    return videos[0];
  }

  function resolveActiveTarget() {
    const site = detectPlatformSite();
    if (site.id === 'x') {
      const video = pickVideo();
      const videoId = video ? extractXVideoIdForElement(video) : '';
      return { site, video, videoId, supported: !!videoId };
    }
    const videoId = extractYoutubeVideoId();
    return { site, video: videoId ? pickVideo() : null, videoId, supported: !!videoId };
  }

  /* ---------------------------------------------------------------- */
  /* 状态                                                              */
  /* ---------------------------------------------------------------- */
  const state = {
    started: false,
    timer: null,
    ui: null,
    boundVideo: null,
    resizeObserver: null,
    // DOM 实时字幕状态（YouTube 直播兜底）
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
    // 预翻译与时间轴缓存回挂状态
    siteId: 'youtube',
    siteLabel: 'YouTube',
    videoId: '',
    ytPhase: 'idle', // 'idle' | 'checking' | 'downloading' | 'transcribing' | 'translating' | 'mounted' | 'no-track' | 'error'
    ytBadge: '',
    ytProgressPct: 0,
    ytTranslatedCount: 0,
    ytTotalCount: 0,
    ytFromCache: false,
    ytEngineUsed: '',
    ytTrackInfo: '',
    ytCues: [],
    lastCueIdx: -1,
    pipelineSeq: 0,
    lastVideoSizeKey: ''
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
        // 同时隐藏 YouTube 原生 CC 容器与 X 播放器自带 WebVTT ::cue 渲染层
        styleEl.textContent = `
          .ytp-caption-window-container { opacity: 0 !important; pointer-events: none !important; }
          video::cue { opacity: 0 !important; color: transparent !important; background: transparent !important; text-shadow: none !important; }
        `;
        (document.head || document.documentElement).appendChild(styleEl);
      }
    } else if (styleEl) {
      styleEl.remove();
    }
  }

  /* ---------------------------------------------------------------- */
  /* UI 与播放器尺寸动态自适应                                          */
  /* ---------------------------------------------------------------- */
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .visually-hidden {
      position: absolute; clip-path: inset(50%); overflow: hidden;
      width: 1px; height: 1px; margin: -1px; padding: 0; border: 0; white-space: nowrap;
    }
    .wrap {
      position: fixed; transform: translate(-50%, -50%);
      container-type: inline-size;
      min-width: 180px; max-width: 94vw;
      background: rgba(9, 13, 24, .84); color: #fff; border-radius: 12px;
      border: 1px solid rgba(255,255,255,.14);
      box-shadow: 0 14px 38px rgba(0,0,0,.42);
      backdrop-filter: blur(10px) saturate(1.1);
      font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      pointer-events: auto; overflow: hidden;
      transition: opacity .18s ease;
    }
    .wrap.compact {
      border-radius: 9px;
      box-shadow: 0 8px 24px rgba(0,0,0,.38);
    }
    .wrap.hidden { display: none; }
    .bar {
      display: flex; align-items: center; gap: 5px; padding: 5px 8px 5px 10px;
      background: rgba(255,255,255,.06); cursor: grab;
      touch-action: none; -webkit-user-select: none; user-select: none;
      font-size: 11px; letter-spacing: .02em; color: rgba(255,255,255,.58);
    }
    .wrap.compact .bar {
      padding: 2.5px 6px 2.5px 8px; gap: 3px; font-size: 10px;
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
    .wrap.compact .badge { font-size: 9.5px; padding: 0.5px 5px; max-width: 155px; }
    .badge:empty { display: none; }
    .badge.ok { background: rgba(16, 185, 129, .2); color: #6ee7b7; border-color: rgba(110, 231, 183, .26); }
    .badge.warn { background: rgba(245, 158, 11, .22); color: #fcd34d; border-color: rgba(252, 211, 77, .28); }
    .grow { flex: 1; }
    .btn {
      border: 0; background: transparent; color: rgba(255,255,255,.65); cursor: pointer;
      font-size: 11px; padding: 2px 5px; border-radius: 5px; line-height: 1.4;
      pointer-events: auto; white-space: nowrap;
    }
    .wrap.compact .btn { font-size: 10px; padding: 1px 4px; }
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
      padding: clamp(5px, 1.4vw, 11px) clamp(9px, 2.2vw, 16px) clamp(6px, 1.6vw, 12px);
      text-align: center;
      -webkit-user-select: text; user-select: text;
    }
    @supports (padding: 1cqi) {
      .body {
        padding: clamp(5px, 1.8cqi, 11px) clamp(9px, 2.5cqi, 16px) clamp(6px, 2cqi, 12px);
      }
    }
    .wrap.compact .body {
      padding: 5px 10px 7px;
    }
    .body.align-left { text-align: left; }
    .orig {
      font-size: 14px; line-height: 1.42; color: rgba(255,255,255,.58);
      margin-bottom: 4px; word-break: break-word;
    }
    .wrap.compact .orig { margin-bottom: 2px; line-height: 1.35; }
    .orig:empty { display: none; }
    .trans {
      font-size: 20px; line-height: 1.42; font-weight: 500; color: #fff;
      text-shadow: 0 1px 3px rgba(0,0,0,.55); word-break: break-word;
      min-height: 1.1em;
    }
    .wrap.compact .trans { line-height: 1.36; }
    .trans:empty::after { content: '正在等待字幕…'; font-size: 13px; font-weight: 400; color: rgba(255,255,255,.42); }
    .trans.muted { font-weight: 400; color: rgba(255,255,255,.8); }
    .trans.loading { opacity: .62; }
    .actions-row {
      margin-top: 8px; display: flex; gap: 6px; justify-content: center; flex-wrap: wrap;
    }
    .actions-row.hidden { display: none; }
    .body.align-left .actions-row { justify-content: flex-start; }
    .act-pill {
      border: 1px solid rgba(147, 197, 253, .35); background: rgba(37, 99, 235, .28);
      color: #dbeafe; font-size: 11px; padding: 3.5px 9px; border-radius: 7px;
      cursor: pointer; font-family: inherit;
    }
    .act-pill:hover { background: rgba(37, 99, 235, .48); color: #fff; }
    .err {
      font-size: 11.5px; color: #fca5a5; margin-top: 5px; line-height: 1.4;
    }
    .err:empty { display: none; }
    .handle-line {
      position: absolute; left: 50%; bottom: 2px; width: 30px; height: 2.5px;
      border-radius: 2px; background: rgba(255,255,255,.18); transform: translateX(-50%);
      pointer-events: none;
    }
  `;

  function ensureUI() {
    const currentSite = detectPlatformSite();
    state.siteId = currentSite.id;
    state.siteLabel = currentSite.label;

    if (state.ui) {
      const siteEl = state.ui.layer.querySelector('.site');
      if (siteEl && siteEl.textContent !== state.siteLabel) {
        siteEl.textContent = state.siteLabel;
      }
      return state.ui;
    }
    const ui = LT.mkShadow('lt-video-host', CSS);
    ui.layer.innerHTML = `
      <div class="visually-hidden" aria-live="polite" id="lt-live-pos"></div>
      <input type="file" class="visually-hidden" id="lt-sub-file" accept=".srt,.vtt,.xml,.json,.json3,text/plain" />
      <div class="wrap">
        <div class="bar">
          <button type="button" class="grip-btn" aria-label="字幕浮层拖拽手柄，聚焦后可用方向键微调位置">
            <span class="site">${state.siteLabel}</span>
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
            <button type="button" class="act-pill" data-act="open-options">配置语音识别 / API</button>
            <button type="button" class="act-pill" data-act="enable-live-cc">开启 CC 实时翻译</button>
            <button type="button" class="act-pill" data-act="import">导入本地字幕 (.srt/.vtt)</button>
            <button type="button" class="act-pill" data-act="retry-yt">重试提取</button>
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
    const isPreMode = !!state.videoId && LT.settings?.video?.ytPretranslate !== false;
    const btnRetrans = q('.bar [data-act="retranslate"]');
    const btnImport = q('.bar [data-act="import"]');
    const btnLiveCc = q('.actions-row [data-act="enable-live-cc"]');
    if (btnRetrans) btnRetrans.classList.toggle('hidden', !isPreMode);
    if (btnImport) btnImport.classList.toggle('hidden', !isPreMode);
    if (btnLiveCc) btnLiveCc.classList.toggle('hidden', state.siteId === 'x');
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

  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }

  /**
   * 计算平台自适应字号与紧凑度：
   * - YouTube 保持用户设定基准字号（默认 20px / 原文 15px）
   * - X (Twitter) 视频尺寸跨度极大（320px 竖屏小卡片 -> 560px 时间线横屏 -> 920px 灯箱 -> 1920px 全屏），
   *   按当前激活 <video> 的实际有效画幅线性平滑缩放，同时保留用户 A+/A- 的偏好倍率！
   */
  function computeAdaptiveTypography(baseFontSize) {
    const site = detectPlatformSite();
    if (site.id !== 'x') {
      const transPx = clamp(baseFontSize, 12, 48);
      const origPx = Math.max(10, Math.round(transPx * 0.75 * 10) / 10);
      return { transPx, origPx, compact: false };
    }

    const video = state.boundVideo || pickVideo();
    if (!video) {
      const transPx = clamp(Math.round(baseFontSize * 0.76 * 10) / 10, 11, 46);
      return { transPx, origPx: Math.max(9.5, Math.round(transPx * 0.75 * 10) / 10), compact: true };
    }

    const r = video.getBoundingClientRect();
    // 兼顾 16:9 横屏与 9:16 竖屏高视频：有效画幅取 width 与 height*1.75 的较小值
    const effectiveSpan = Math.min(r.width, Math.max(220, r.height * 1.75));
    // 300px -> 0.58x, 560px -> 0.76x, 920px -> 1.00x, >=1300px -> 1.12x
    const scale = clamp(0.58 + ((effectiveSpan - 300) / (920 - 300)) * 0.42, 0.56, 1.12);
    const transPx = clamp(Math.round(baseFontSize * scale * 10) / 10, 11, 48);
    const origPx = clamp(Math.round(transPx * 0.75 * 10) / 10, 9.5, 36);
    const compact = r.width < 720 || r.height < 400;

    return { transPx, origPx, compact };
  }

  function applyStyle() {
    const v = LT.settings?.video || {};
    const trans = q('.trans');
    const orig = q('.orig');
    const wrap = q('.wrap');
    const body = q('.body');
    if (!trans || !orig || !wrap || !body) return;

    const baseFont = clamp(Number(v.fontSize) || 20, 12, 48);
    const { transPx, origPx, compact } = computeAdaptiveTypography(baseFont);

    trans.style.fontSize = `${transPx}px`;
    orig.style.fontSize = `${origPx}px`;

    wrap.classList.toggle('compact', compact);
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

  function usePlayerRelativeBox() {
    const site = detectPlatformSite();
    // 在 X 非全屏卡片上默认自动贴合当前激活 <video> 画面框，避免浮层溢出卡片宽度或脱离滚动位置
    if (site.id === 'x' && !document.fullscreenElement) return true;
    return LT.settings?.video?.anchorMode === 'player';
  }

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
    const site = detectPlatformSite();
    const v = LT.settings?.video || {};
    const pos = v.position || {};
    const x = clamp(Number(overrideX ?? pos.x) || 50, 2, 98);
    const y = clamp(Number(overrideY ?? pos.y) || 84, 2, 98);
    const width = clamp(Number(pos.width) || 62, 24, 96);

    if (usePlayerRelativeBox()) {
      const video = state.boundVideo || pickVideo();
      if (video) {
        const r = video.getBoundingClientRect();
        if (r.width > 120 && r.height > 80) {
          // X 卡片较小，将视口占比映射为当前播放器画面内的合适占比（如 62% 视口 -> ~88% 视频框宽度）
          const effWidthPct = site.id === 'x' ? clamp(Math.round(width * 1.38), 54, 92) : width;
          const a = anchorFor(x, y, effWidthPct);
          const maxBoxW = Math.max(180, r.width - 14);
          const pxWidth = Math.min(maxBoxW, Math.max(180, Math.round((r.width * effWidthPct) / 100)));
          const pxLeft = clamp(Math.round(r.left + (r.width * a.left) / 100), 4, window.innerWidth - 4);
          const pxTop = clamp(Math.round(r.top + (r.height * a.top) / 100), 4, window.innerHeight - 4);
          wrap.style.width = `${pxWidth}px`;
          wrap.style.left = `${pxLeft}px`;
          wrap.style.top = `${pxTop}px`;
          wrap.style.transform = a.transform;
          return;
        }
      }
    }

    const a = anchorFor(x, y, width);
    wrap.style.width = `${width}vw`;
    wrap.style.left = `${a.left}%`;
    wrap.style.top = `${a.top}%`;
    wrap.style.transform = a.transform;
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
    if (usePlayerRelativeBox()) {
      const video = state.boundVideo || pickVideo();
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
      const target = resolveActiveTarget();
      const vid = state.videoId || target.videoId || `local_${location.hostname}`;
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
        runPretranslatePipeline({ forceTranslate: true });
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
        const target = resolveActiveTarget();
        if (!state.videoId) state.videoId = target.videoId;
        if (state.videoId) {
          LT.toast('开始重新翻译当前视频字幕并更新本地缓存…');
          runPretranslatePipeline({ forceTranslate: true });
        }
      } else if (act === 'import') {
        fileInput?.click();
      } else if (act === 'retry-yt') {
        runPretranslatePipeline({ forceTranslate: false });
      } else if (act === 'open-options') {
        chrome.runtime.sendMessage({ type: 'LT_OPEN_OPTIONS' });
      } else if (act === 'enable-live-cc') {
        const ccBtn = document.querySelector('.ytp-subtitles-button');
        if (ccBtn && ccBtn.getAttribute('aria-disabled') !== 'true') {
          if (ccBtn.getAttribute('aria-pressed') === 'false') ccBtn.click();
          toggleEmptyActions(false);
          setBadge('CC 实时翻译', '');
          render({ original: '', translated: '已开启播放器 CC，等待画面出现字幕后实时翻译…', muted: true });
          setTimeout(() => {
            if (state.ytPhase === 'no-track') runPretranslatePipeline({ forceTranslate: false });
          }, 1500);
        } else {
          LT.toast('当前播放器 CC 按钮不可用，请导入本地字幕文件', 'error');
        }
      }
    });
  }

  /* ---------------------------------------------------------------- */
  /* 预翻译缓存与时间轴回挂核心（YouTube & X 共用）                     */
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
    const srcTag = state.siteId === 'x' ? '' : record.isAsr ? ' · 自动英字' : ' · 英字';
    setBadge(`${cacheTag} · ${engineShortLabel(state.ytEngineUsed)}${srcTag}`, 'ok');

    syncNativeCcVisibility();
    bindVideoTimelineEvents();
    applyStyle();
    applyPosition();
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
    const video = state.boundVideo || pickVideo();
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

  function observeVideoResize(video) {
    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }
    if (!video || typeof ResizeObserver !== 'function') return;
    state.resizeObserver = new ResizeObserver(() => {
      if (!state.started) return;
      applyStyle();
      applyPosition();
    });
    state.resizeObserver.observe(video);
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
    observeVideoResize(video);
    applyStyle();
    applyPosition();
  }

  function unbindVideoTimelineEvents() {
    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }
    if (!state.boundVideo) return;
    state.boundVideo.removeEventListener('timeupdate', onVideoTimeEvent);
    state.boundVideo.removeEventListener('seeked', onVideoTimeEvent);
    state.boundVideo.removeEventListener('play', onVideoTimeEvent);
    state.boundVideo.removeEventListener('loadedmetadata', onVideoTimeEvent);
    state.boundVideo = null;
  }

  async function runPretranslatePipeline({ forceTranslate = false } = {}) {
    const target = resolveActiveTarget();
    const vid = target.videoId || state.videoId;
    if (!vid || !state.started) return;

    const seq = ++state.pipelineSeq;
    state.videoId = vid;
    state.siteId = target.site.id;
    state.siteLabel = target.site.label;
    state.ytCues = [];
    state.lastCueIdx = -1;
    syncNativeCcVisibility();

    ensureUI();
    bindVideoTimelineEvents();
    updateToolbarMode();
    toggleEmptyActions(false);

    const engine = LT.settings?.engine || 'google';
    const targetLang = LT.settings?.targetLang || 'zh-CN';
    const isX = vid.startsWith('x_');

    // 1. 优先查询本地 IndexedDB 缓存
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

      if (cacheRes?.ok && cacheRes.record?.status === 'done' && cacheRes.record.cues?.length) {
        mountTimelineRecord(cacheRes.record, { fromCache: true });
        return;
      }

      const llmIncomplete =
        engine === 'llm' && (!LT.settings?.engines?.llm?.apiKey || !LT.settings?.engines?.llm?.baseUrl);
      if (llmIncomplete && cacheRes?.ok && cacheRes.altRecord?.status === 'done') {
        mountTimelineRecord(cacheRes.altRecord, { fromCache: true });
        return;
      }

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
          translated: `正在使用${engineShortLabel(engine)}提前翻译字幕（${translatedCount}/${totalCount}）…`,
          muted: true
        });
        return;
      }

      // 2. 本地无原文字幕缓存 → 提取自带英文字幕（或对无字幕 X 视频自动提取音轨进行 AI 语音识别）
      if (!cacheRes?.hasRaw) {
        state.ytPhase = 'downloading';
        setBadge(isX ? '提取字幕/音轨…' : '下载英文字幕…', 'warn');
        render({
          original: '',
          translated: isX
            ? '正在检测 X 视频英文字幕轨（若无字幕将自动提取音轨进行 AI 语音识别）…'
            : '正在探测并下载视频英文字幕轨（优先人工字幕，其次自动生成字幕）…',
          muted: true
        });

        const rawRes = await chrome.runtime.sendMessage({
          type: 'LT_SUB_FETCH_RAW',
          videoId: vid
        });
        if (seq !== state.pipelineSeq || !state.started) return;

        if (!rawRes?.ok) {
          state.ytPhase = 'no-track';
          setBadge(rawRes?.code === 'STT_FAILED' ? '需配置语音识别' : '无可用字幕', 'warn');
          setProgress(0, false);
          toggleEmptyActions(true);
          render({
            original: '',
            translated:
              rawRes?.error ||
              '未能获取英文字幕，您可以配置语音识别 API 或手动导入本地 .srt/.vtt 字幕。',
            muted: true
          });
          return;
        }
        state.ytTrackInfo = `${rawRes.raw?.trackName || 'English'} (${rawRes.raw?.cueCount || 0} 句)`;
      } else if (cacheRes.rawMeta) {
        state.ytTrackInfo = `${cacheRes.rawMeta.trackName || 'English'} · 本地原文缓存 (${cacheRes.rawMeta.cueCount} 句)`;
      }
    }

    // 3. 启动后台多路并发提前翻译
    state.ytPhase = 'translating';
    setBadge('准备提前翻译…', 'warn');
    setProgress(5, true);
    render({
      original: state.ytTrackInfo ? `已就绪：${state.ytTrackInfo}` : '',
      translated: `正在调用${engineShortLabel(engine)}提前翻译整轨字幕，完成后自动挂回视频播放…`,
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
      toggleEmptyActions(true);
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
    setProgress(Math.max(5, pct), true);
    render({
      original: state.ytTrackInfo || `英文字幕共 ${total} 句`,
      translated: `正在使用${engineShortLabel(engine)}提前翻译字幕（${done}/${total} · ${pct}%），完成后自动挂回播放…`,
      muted: true
    });
  }

  // 接收后台音轨识别阶段通知与预翻译实时进度
  chrome.runtime.onMessage.addListener((msg) => {
    if (!state.started || !state.videoId) return;

    if (msg?.type === 'LT_SUB_STAGE' && msg.videoId === state.videoId) {
      state.ytPhase = msg.stage === 'transcribing' ? 'transcribing' : 'downloading';
      setBadge(msg.badge || '处理音轨…', 'warn');
      setProgress(15, true);
      render({
        original: '',
        translated: msg.detail || '正在提取音轨并进行 AI 语音识别…',
        muted: true,
        error: ''
      });
      return;
    }

    if (msg?.type !== 'LT_SUB_PROGRESS' || msg.videoId !== state.videoId) return;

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
  /* YouTube 直播 DOM 字幕实时兜底                                      */
  /* ---------------------------------------------------------------- */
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
    const site = detectPlatformSite();
    if (!site.container.length) return null;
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
    return null;
  }

  function extractText(root) {
    if (!root) return '';
    const site = detectPlatformSite();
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
    const target = resolveActiveTarget();
    if (!target.supported) {
      stop();
      return;
    }

    const settings = LT.settings || {};
    const v = settings.video || {};
    if (!settings.enabled || v.enabled === false) {
      hideCard();
      return;
    }

    const video = target.video || pickVideo();
    if (!video) {
      if (state.active) hideCard();
      return;
    }

    // 监测播放器尺寸变化（如 X 小卡片切换放大灯箱 / 窗口缩放），自动重算自适应双语字号与位置
    const r = video.getBoundingClientRect();
    const sizeKey = `${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.left)},${Math.round(r.top)}`;
    if (sizeKey !== state.lastVideoSizeKey) {
      state.lastVideoSizeKey = sizeKey;
      applyStyle();
      applyPosition();
    } else if (usePlayerRelativeBox()) {
      applyPosition();
    }

    const currentVid = target.videoId;
    if (currentVid && (v.ytPretranslate !== false || target.site.id === 'x')) {
      if (currentVid !== state.videoId || state.ytPhase === 'idle') {
        state.videoId = currentVid;
        runPretranslatePipeline({ forceTranslate: false });
        return;
      }

      if (state.ytPhase === 'mounted') {
        bindVideoTimelineEvents();
        syncTimelineToVideo(false);
        return;
      }

      if (
        state.ytPhase === 'checking' ||
        state.ytPhase === 'downloading' ||
        state.ytPhase === 'transcribing' ||
        state.ytPhase === 'translating' ||
        state.ytPhase === 'error'
      ) {
        return;
      }
    }

    // YouTube 直播或关闭预翻译时的 DOM CC 实时字幕兜底
    if (Date.now() < state.nextScanAt) return;

    const root = findCaptionRoot(video);
    if (!root) {
      state.nextScanAt = Date.now() + 1200;
      if (state.ytPhase === 'no-track') return;
      if (state.active) hideCard();
      if (!state.hintShown && target.site.id === 'youtube') {
        state.hintShown = true;
        setTimeout(() => (state.hintShown = false), 20000);
        LT.toast(`已识别 ${target.site.label}，请在播放器中开启字幕（CC）后自动翻译。`);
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
    const target = resolveActiveTarget();
    if (!target.supported) return;
    state.started = true;
    state.siteId = target.site.id;
    state.siteLabel = target.site.label;
    state.sig = `${LT.settings?.engine || 'google'}|${LT.settings?.targetLang || 'zh-CN'}|${LT.settings?.video?.ytPretranslate !== false}`;
    ensureUI();
    state.timer = setInterval(tick, TICK_MS);
    tick();
    LT.log(`${state.siteLabel} 字幕翻译已启动`);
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
    state.lastVideoSizeKey = '';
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
    const target = resolveActiveTarget();
    if (!target.supported) {
      if (state.started) stop();
      return;
    }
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
    if (!state.started) {
      start();
    } else if (target.videoId && target.videoId !== state.videoId) {
      state.videoId = target.videoId;
      runPretranslatePipeline({ forceTranslate: false });
    }
  }

  /* ---------------------------------------------------------------- */
  /* 对外接口                                                          */
  /* ---------------------------------------------------------------- */
  LT.videoStatus = () => {
    const target = resolveActiveTarget();
    return {
      site: target.site.id,
      siteLabel: target.site.label,
      supportedSite: isYoutubeHost() || isXHost() || target.supported,
      hasVideo: target.supported,
      started: state.started,
      active: state.active,
      error: state.lastError,
      videoId: state.videoId || target.videoId,
      ytPhase: state.ytPhase,
      ytBadge: state.ytBadge,
      ytFromCache: state.ytFromCache,
      ytTranslatedCount: state.ytTranslatedCount,
      ytTotalCount: state.ytTotalCount
    };
  };

  LT.videoToggle = () => {
    const target = resolveActiveTarget();
    if (!target.supported) {
      LT.toast('当前仅支持在 YouTube 或 X (Twitter) 视频播放时开启字幕翻译');
      return;
    }
    const v = LT.settings?.video || {};
    const next = !(v.enabled !== false && state.started);
    state.forced = next;
    LT.setSettings({ video: { enabled: next } }).then(() => {
      if (next) start();
      else stop();
      LT.toast(next ? `已开启 ${target.site.label} 字幕翻译` : '已关闭字幕翻译');
    });
  };

  LT.videoRetranslate = (force = true) => {
    if (!state.started) start();
    const target = resolveActiveTarget();
    const vid = target.videoId || state.videoId;
    if (!vid) return { ok: false, error: '当前页面未检测到可预翻译的 YouTube 或 X 视频' };
    state.videoId = vid;
    runPretranslatePipeline({ forceTranslate: !!force });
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

      const target = resolveActiveTarget();
      if (target.videoId && (settings.video?.ytPretranslate !== false || target.site.id === 'x')) {
        state.videoId = target.videoId;
        runPretranslatePipeline({ forceTranslate: false });
      } else {
        state.ytPhase = 'idle';
        state.ytCues = [];
        setBadge('');
        setProgress(0, false);
        syncNativeCcVisibility();
      }
    }
  });

  // 监听窗口缩放、滚动（X 卡片相对定位平滑跟随）以及 SPA 路由切换
  let scrollRaf = 0;
  const syncOnScrollOrResize = () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (state.started) {
        if (usePlayerRelativeBox()) applyPosition();
      } else if (isXHost()) {
        maybeStart();
      }
    });
  };

  window.addEventListener('resize', () => {
    if (state.started) {
      applyStyle();
      applyPosition();
    }
  });
  window.addEventListener('scroll', syncOnScrollOrResize, { passive: true });
  document.addEventListener('play', () => setTimeout(maybeStart, 50), true);

  window.addEventListener('yt-navigate-finish', () => {
    state.hintShown = false;
    const vid = extractYoutubeVideoId();
    if (vid && vid !== state.videoId) {
      state.ytPhase = 'idle';
      if (state.started) {
        state.videoId = vid;
        runPretranslatePipeline({ forceTranslate: false });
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
      const target = resolveActiveTarget();
      if (target.videoId !== state.videoId) {
        state.ytPhase = 'idle';
      }
      setTimeout(maybeStart, 80);
    } else if (isXHost()) {
      // X 无限滚动信息流 URL 不变但 DOM <video> 动态挂载，周期性轻量唤醒检测
      maybeStart();
    }
  }, 500);

  (async () => {
    await LT.ready;
    maybeStart();
  })();
})();
