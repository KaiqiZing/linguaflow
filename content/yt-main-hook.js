/**
 * YouTube 页面 MAIN world 字幕嗅探与 CC 自动加载控制器（run_at: document_start）
 *
 * 解决痛点：
 *  许多 YouTube 视频只有英文音轨、没有人工上传字幕，只能靠 YouTube 播放器的 CC 自动加载（ASR）。
 *  直接 fetch playerResponse 里的 baseUrl 会因为缺少播放器动态生成的 POT (Proof-of-Origin Token)
 *  返回空内容（HTTP 200 但 0 字节）或 429。
 *
 * 工作原理：
 *  1) 在 document_start 阶段无感 Hook window.fetch 与 XMLHttpRequest，捕获播放器自身发出的
 *     /api/timedtext 请求（含合法 pot 参数）及响应正文；
 *  2) 当插件需要下载当前视频英文字幕时，若尚未捕获，自动驱动 #movie_player 静默激活 captions 模块
 *     并选中英文自动字幕轨（a.en / en-orig / en），触发播放器自身发出带 pot 的请求并瞬间截获完整字幕；
 *  3) 截获完成后自动恢复用户原有的 CC 开关状态，交由插件后台用大模型提前翻译并缓存。
 */
(() => {
  if (window.__LT_YT_HOOK__) return;

  const captures = new Map(); // videoId -> Array<{ url, lang, tlang, kind, fmt, body, ts }>
  const waiters = new Map();  // videoId -> Set<Function>

  function parseTimedTextUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, location.origin);
      if (!/\/api\/timedtext\b/.test(u.pathname)) return null;
      // 忽略我们自己带 __lt_internal=1 发起的内部拉取，避免死循环重复触发
      return {
        url: u.toString(),
        videoId: u.searchParams.get('v') || u.searchParams.get('docid') || '',
        lang: u.searchParams.get('lang') || '',
        tlang: u.searchParams.get('tlang') || '',
        kind: u.searchParams.get('kind') || '',
        fmt: u.searchParams.get('fmt') || '',
        pot: u.searchParams.get('pot') || '',
        internal: u.searchParams.get('__lt_internal') === '1'
      };
    } catch {
      return null;
    }
  }

  function recordCapture(meta, body) {
    if (!meta || !meta.videoId || !body || body.trim().length < 10) return;
    const list = captures.get(meta.videoId) || [];
    // 更新或追加，最多保留最近 8 条
    const idx = list.findIndex((x) => x.lang === meta.lang && x.tlang === meta.tlang && x.fmt === meta.fmt);
    const entry = { ...meta, body, ts: Date.now() };
    if (idx >= 0) list[idx] = entry;
    else list.unshift(entry);
    if (list.length > 8) list.length = 8;
    captures.set(meta.videoId, list);

    const set = waiters.get(meta.videoId);
    if (set && set.size) {
      for (const fn of set) {
        try { fn(entry); } catch { /* ignore */ }
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* 1. 无感拦截 fetch 与 XMLHttpRequest                                */
  /* ---------------------------------------------------------------- */
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function (...args) {
      const reqInfo = args[0];
      const urlStr = typeof reqInfo === 'string' ? reqInfo : reqInfo?.url || '';
      const meta = urlStr.includes('timedtext') ? parseTimedTextUrl(urlStr) : null;
      const res = await origFetch.apply(this, args);
      if (meta && !meta.internal && res?.ok) {
        try {
          res.clone().text().then((txt) => recordCapture(meta, txt)).catch(() => {});
        } catch { /* ignore */ }
      }
      return res;
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url, ...rest) {
      try {
        const urlStr = typeof url === 'string' ? url : String(url || '');
        this.__ltTimedMeta = urlStr.includes('timedtext') ? parseTimedTextUrl(urlStr) : null;
      } catch {
        this.__ltTimedMeta = null;
      }
      return origOpen.call(this, method, url, ...rest);
    };

    XHR.prototype.send = function (...args) {
      if (this.__ltTimedMeta && !this.__ltTimedMeta.internal) {
        this.addEventListener('load', function () {
          try {
            if (this.status >= 200 && this.status < 300) {
              let txt = '';
              if (!this.responseType || this.responseType === 'text') {
                txt = this.responseText || '';
              } else if (this.responseType === 'json' && this.response) {
                txt = JSON.stringify(this.response);
              } else if (this.responseType === 'arraybuffer' && this.response) {
                txt = new TextDecoder('utf-8').decode(this.response);
              }
              if (txt) recordCapture(this.__ltTimedMeta, txt);
            }
          } catch { /* ignore */ }
        });
      }
      return origSend.apply(this, args);
    };
  }

  /* ---------------------------------------------------------------- */
  /* 2. 辅助：用已捕获的带 POT 签名 URL 构造纯净英文 JSON3 请求          */
  /* ---------------------------------------------------------------- */
  const isEnglishCode = (code) => /^en(-|_|$)/i.test(String(code || ''));

  async function fetchCleanEnglishFromSignedUrl(signedUrl, targetLangCode) {
    try {
      const u = new URL(signedUrl, location.origin);
      u.searchParams.delete('tlang');
      if (targetLangCode && !isEnglishCode(u.searchParams.get('lang'))) {
        u.searchParams.set('lang', targetLangCode);
      }
      u.searchParams.set('fmt', 'json3');
      u.searchParams.set('__lt_internal', '1');
      const res = await origFetch(u.toString(), { credentials: 'include' });
      if (res.ok) {
        const text = await res.text();
        if (text && text.trim().length > 10) return text;
      }
    } catch { /* ignore */ }
    return '';
  }

  function findBestCachedEntry(videoId) {
    const list = captures.get(videoId) || [];
    if (!list.length) return null;
    // 1. 优先原版英文（无 tlang）且非 ASR > 原版英文 ASR
    const pureEn = list.filter((e) => isEnglishCode(e.lang) && !e.tlang);
    if (pureEn.length) {
      pureEn.sort((a, b) => (a.kind === 'asr' ? 1 : 0) - (b.kind === 'asr' ? 1 : 0));
      return { type: 'direct', entry: pureEn[0] };
    }
    // 2. 被 YouTube 自动翻译成其他语言的英文底稿（含 pot，可去掉 tlang 还原英文）
    const transFromEn = list.find((e) => isEnglishCode(e.lang) && e.tlang);
    if (transFromEn) return { type: 'strip-tlang', entry: transFromEn };

    // 3. 其他语言的请求（但若带 tlang=en 也可直接用，或者提取它的 pot 签名参数）
    const tlangEn = list.find((e) => isEnglishCode(e.tlang));
    if (tlangEn) return { type: 'direct', entry: tlangEn };

    return { type: 'any-signed', entry: list[0] };
  }

  function waitForCapture(videoId, timeoutMs = 2600) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        const set = waiters.get(videoId);
        if (set) set.delete(onHit);
        resolve(val);
      };
      const onHit = (entry) => finish(entry);
      if (!waiters.has(videoId)) waiters.set(videoId, new Set());
      waiters.get(videoId).add(onHit);
      setTimeout(() => finish(null), timeoutMs);
    });
  }

  /* ---------------------------------------------------------------- */
  /* 3. 主动驱动 YouTube 播放器激活 CC 自动字幕以触发带 POT 请求         */
  /* ---------------------------------------------------------------- */
  async function triggerPlayerCcAndCapture(videoId, preferManual = true) {
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const player = document.getElementById('movie_player');
    if (!player) return null;

    // 静默隐藏原生字幕闪烁
    const tempStyleId = 'lt-temp-silent-cc';
    let tempStyle = document.getElementById(tempStyleId);
    if (!tempStyle) {
      tempStyle = document.createElement('style');
      tempStyle.id = tempStyleId;
      tempStyle.textContent = `.ytp-caption-window-container { opacity: 0 !important; }`;
      (document.head || document.documentElement).appendChild(tempStyle);
    }

    const ccBtn = document.querySelector('.ytp-subtitles-button');
    const wasPressed = ccBtn ? ccBtn.getAttribute('aria-pressed') === 'true' : !!player.isSubtitlesOn?.();
    const ccUnavailable = ccBtn && ccBtn.getAttribute('aria-disabled') === 'true';

    try {
      // 强制加载播放器 captions 模块
      try { player.loadModule?.('captions'); } catch {}
      try { player.toggleSubtitlesOn?.(); } catch {}

      // 若按钮可用且当前未按下，模拟点击开启 CC（这是最稳妥触发 YouTube 生成 pot 并请求 ASR 字幕的方式）
      if (ccBtn && !ccUnavailable && ccBtn.getAttribute('aria-pressed') === 'false') {
        ccBtn.click();
      }

      // 轮询等待播放器暴露包含 ASR 的完整字幕轨列表
      let tracklist = [];
      for (let i = 0; i < 8; i += 1) {
        try {
          const list =
            player.getOption?.('captions', 'tracklist', { includeAsr: true }) ||
            player.getOption?.('captions', 'tracklist') ||
            [];
          if (Array.isArray(list) && list.length) {
            tracklist = list;
            break;
          }
        } catch {}
        // 若点击 CC 已经触发了网络捕获，直接提前跳出
        if ((captures.get(videoId) || []).length) break;
        await sleepMs(i < 2 ? 60 : 140);
      }

      // 挑选最佳英文轨道（优先人工英文 > 英文 ASR a.en / en-orig > 唯一原音轨 ASR）
      let targetTrack = null;
      if (tracklist.length) {
        const enCandidates = tracklist.filter(
          (t) =>
            isEnglishCode(t.languageCode) ||
            /^a\.en/i.test(String(t.vssId || '')) ||
            /english|英语|英文/i.test(String(t.displayName || t.languageName || ''))
        );
        const pool = enCandidates.length ? enCandidates : tracklist.filter((t) => t.kind === 'asr');
        if (pool.length) {
          pool.sort((a, b) => {
            const aAsr = a.kind === 'asr' || /^a\./i.test(String(a.vssId || '')) ? 1 : 0;
            const bAsr = b.kind === 'asr' || /^a\./i.test(String(b.vssId || '')) ? 1 : 0;
            if (preferManual !== false && aAsr !== bAsr) return aAsr - bAsr;
            return 0;
          });
          targetTrack = pool[0];
        }
      }

      const waitPromise = waitForCapture(videoId, 2600);

      if (targetTrack) {
        try {
          // 先置空再设置目标轨道，强制播放器即使在同轨道缓存下也发出/刷新字幕轨
          const cur = player.getOption?.('captions', 'track');
          if (!cur || cur.languageCode !== targetTrack.languageCode || !(captures.get(videoId) || []).length) {
            player.setOption?.('captions', 'track', {});
            await sleepMs(40);
            player.setOption?.('captions', 'track', targetTrack);
          }
        } catch {}
      }

      // 如果还没捕获到，等待播放器异步发出的 /api/timedtext 完成
      if (!(captures.get(videoId) || []).length) {
        await waitPromise;
      }

      const hit = findBestCachedEntry(videoId);
      if (hit) {
        let rawText = hit.entry.body;
        if (hit.type === 'strip-tlang') {
          const clean = await fetchCleanEnglishFromSignedUrl(hit.entry.url, hit.entry.lang);
          if (clean) rawText = clean;
        } else if (hit.entry.fmt && hit.entry.fmt !== 'json3') {
          // 若播放器默认拉的是 srv3，尝试用同一个带 pot 的 URL 换取 json3（失败则直接用 srv3 body，解析器同样支持）
          const json3Text = await fetchCleanEnglishFromSignedUrl(hit.entry.url, hit.entry.lang);
          if (json3Text) rawText = json3Text;
        }
        return {
          ok: true,
          trackLang: hit.entry.lang || targetTrack?.languageCode || 'en',
          trackName:
            targetTrack?.displayName ||
            targetTrack?.languageName ||
            (hit.entry.kind === 'asr' ? 'English (CC auto-generated)' : 'English (CC)'),
          isAsr: hit.entry.kind === 'asr' || targetTrack?.kind === 'asr' || true,
          rawText
        };
      }

      if (ccUnavailable && !tracklist.length) {
        return {
          ok: false,
          code: 'CC_UNAVAILABLE',
          error: '该视频的 YouTube CC 按钮不可用（YouTube 尚未生成自动识别字幕），可手动导入本地字幕'
        };
      }
      return null;
    } finally {
      // 恢复用户原本的 CC 开关状态
      try {
        if (!wasPressed) {
          if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'true') {
            ccBtn.click();
          } else {
            player.toggleSubtitlesOff?.();
          }
        }
      } catch {}
      setTimeout(() => tempStyle?.remove(), 250);
    }
  }

  window.__LT_YT_HOOK__ = {
    captures,
    findBestCachedEntry,
    fetchCleanEnglishFromSignedUrl,
    triggerPlayerCcAndCapture
  };
})();
