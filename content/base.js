/**
 * 内容脚本基座：设置读取、消息封装、Shadow DOM 浮层工具
 * 所有 UI 均挂在 Shadow DOM 中，避免被页面样式污染，也避免污染页面。
 */
(() => {
  if (globalThis.LT) return;

  const LT = (globalThis.LT = {});
  const FALLBACK = {
    enabled: true,
    engine: 'google',
    targetLang: 'zh-CN',
    sourceLang: 'auto',
    stt: {
      enabled: true,
      provider: 'auto',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: '',
      model: 'whisper-large-v3-turbo'
    },
    video: {
      enabled: true,
      autoDetect: true,
      showOriginal: true,
      fontSize: 20,
      opacity: 0.82,
      textAlign: 'center',
      anchorMode: 'viewport',
      ytPretranslate: true,
      ytPreferManual: true,
      ytHideNativeCC: true,
      ytBatchSize: 25,
      ytConcurrency: 3,
      cacheMaxVideos: 0,
      position: { preset: 'bottom-center', x: 50, y: 82, width: 62 },
      lockPosition: false
    }
  };

  LT.isTopFrame = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();

  LT.settings = FALLBACK;
  LT.zIndexBase = 2147483000;

  /* ---------------------------------------------------------------- */
  /* 日志                                                              */
  /* ---------------------------------------------------------------- */
  LT.log = (...args) => console.log('%c[LinguaFlow]', 'color:#2563eb;font-weight:bold', ...args);
  LT.warn = (...args) => console.warn('[LinguaFlow]', ...args);

  /* ---------------------------------------------------------------- */
  /* 设置                                                              */
  /* ---------------------------------------------------------------- */
  const settingsListeners = new Set();

  function deepMerge(base, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) {
      out[k] =
        v && typeof v === 'object' && !Array.isArray(v) && base?.[k] && typeof base[k] === 'object'
          ? deepMerge(base[k], v)
          : v;
    }
    return out;
  }

  LT.refreshSettings = async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'LT_GET_SETTINGS' });
      if (res?.ok) {
        LT.settings = deepMerge(FALLBACK, res.settings || {});
      }
    } catch (e) {
      LT.warn('读取设置失败，使用默认值', e?.message || e);
    }
    settingsListeners.forEach((fn) => {
      try {
        fn(LT.settings);
      } catch (e) {
        LT.warn(e);
      }
    });
    return LT.settings;
  };

  LT.onSettingsChange = (fn) => {
    settingsListeners.add(fn);
    return () => settingsListeners.delete(fn);
  };

  LT.setSettings = async (patch) => {
    const res = await chrome.runtime.sendMessage({ type: 'LT_SET_SETTINGS', patch });
    if (res?.ok) await LT.refreshSettings();
    return res;
  };

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.lt_settings) LT.refreshSettings();
    });
  } catch {
    /* 某些沙箱页面没有 storage 权限，忽略 */
  }

  /* ---------------------------------------------------------------- */
  /* 翻译                                                              */
  /* ---------------------------------------------------------------- */
  LT.translate = async (texts, opts = {}) => {
    const list = Array.isArray(texts) ? texts : [texts];
    if (!list.length) return [];
    const res = await chrome.runtime.sendMessage({
      type: 'LT_TRANSLATE',
      texts: list,
      engine: opts.engine,
      target: opts.target,
      source: opts.source
    });
    if (!res || !res.ok) throw new Error(res?.error || '翻译请求失败');
    return res.results;
  };

  /** 单段翻译，失败时兜底返回原文 */
  LT.translateOne = async (text, opts = {}) => {
    try {
      const [r] = await LT.translate([text], opts);
      return r ?? '';
    } catch (e) {
      LT.warn('翻译失败：', e?.message || e);
      throw e;
    }
  };

  /* ---------------------------------------------------------------- */
  /* Shadow DOM 浮层                                                   */
  /* ---------------------------------------------------------------- */
  LT.mkShadow = (id, cssText) => {
    const existed = document.getElementById(id);
    if (existed) existed.remove();

    const host = document.createElement('div');
    host.id = id;
    host.setAttribute('data-linguaflow', id);
    host.style.cssText = [
      'all: initial',
      'position: fixed',
      'top: 0',
      'left: 0',
      'width: 0',
      'height: 0',
      'overflow: visible',
      'z-index: ' + LT.zIndexBase,
      'pointer-events: none'
    ].join(';');

    const root = host.attachShadow({ mode: 'open' });

    // 优先使用 constructable stylesheet：不受页面 CSP 的 style-src 限制
    let adopted = false;
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(cssText);
        root.adoptedStyleSheets = [sheet];
        adopted = true;
      }
    } catch {
      adopted = false;
    }
    if (!adopted) {
      const style = document.createElement('style');
      style.textContent = cssText;
      root.appendChild(style);
    }

    const layer = document.createElement('div');
    layer.className = 'lt-layer';
    root.appendChild(layer);

    document.documentElement.appendChild(host);

    // 全屏视频时，浮层必须挂到全屏元素内部才可见
    const onFullscreen = () => {
      const fs = document.fullscreenElement;
      if (fs) {
        if (host.parentNode !== fs) fs.appendChild(host);
      } else if (host.parentNode !== document.documentElement) {
        document.documentElement.appendChild(host);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreen);
    document.addEventListener('webkitfullscreenchange', onFullscreen);

    return { host, root, layer, destroy: () => host.remove() };
  };

  LT.toastCss = `
    .lt-toast {
      position: fixed; left: 50%; top: 24px; transform: translateX(-50%);
      font: 500 13px/1.5 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: #fff; background: rgba(17, 24, 39, .92); padding: 9px 16px; border-radius: 999px;
      box-shadow: 0 10px 30px rgba(0,0,0,.25); pointer-events: none; white-space: pre-wrap;
      max-width: 78vw; text-align: center; animation: lt-in .18s ease-out;
      backdrop-filter: blur(8px);
    }
    .lt-toast.err { background: rgba(185, 28, 28, .95); }
    @keyframes lt-in { from { opacity: 0; transform: translate(-50%, -6px); } to { opacity: 1; transform: translate(-50%, 0); } }
  `;

  LT.toast = (message, type = 'info') => {
    if (!LT._toast) LT._toast = LT.mkShadow('lt-toast-host', LT.toastCss);
    const { layer } = LT._toast;
    const el = document.createElement('div');
    el.className = 'lt-toast' + (type === 'error' ? ' err' : '');
    el.textContent = message;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  };

  /* ---------------------------------------------------------------- */
  /* 通用小工具                                                        */
  /* ---------------------------------------------------------------- */
  LT.debounce = (fn, wait) => {
    let timer = null;
    const wrapped = (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
    wrapped.cancel = () => clearTimeout(timer);
    return wrapped;
  };

  LT.throttle = (fn, wait) => {
    let last = 0;
    let timer = null;
    return (...args) => {
      const now = Date.now();
      const remain = wait - (now - last);
      if (remain <= 0) {
        last = now;
        fn(...args);
      } else if (!timer) {
        timer = setTimeout(() => {
          last = Date.now();
          timer = null;
          fn(...args);
        }, remain);
      }
    };
  };

  LT.isEditable = (el) => {
    if (!el) return false;
    const tag = el.tagName;
    return (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      el.isContentEditable === true ||
      !!el.closest?.('[contenteditable="true"]')
    );
  };

  /** 是否发生在插件自己的浮层里（Shadow DOM 事件需要看 composedPath） */
  LT.isOwnEvent = (event) => {
    const path = event.composedPath?.() || [];
    return path.some((n) => n instanceof HTMLElement && n.hasAttribute?.('data-linguaflow'));
  };

  LT.ready = LT.refreshSettings();
})();
