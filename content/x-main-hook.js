/**
 * X (Twitter: x.com / twitter.com) 页面 MAIN world 媒体流嗅探、HLS 字幕提取与音轨重采样器
 *
 * 支持两类 X 推文视频：
 *  1) 携带自动英文字幕 / 内嵌字幕轨的视频（如 @NVIDIAAI）：
 *     拦截 GraphQL 推文元数据与 video.twimg.com Master .m3u8，解析 #EXT-X-MEDIA:TYPE=SUBTITLES
 *     并发下载合并全部 WebVTT (.vtt) 分片，直接获得完整英文字幕时间轴。
 *  2) 有音轨但无任何字幕轨的视频（如 @grok）：
 *     自动拉取最低码率 MP4 或 HLS 独立纯音频轨 (#EXT-X-MEDIA:TYPE=AUDIO)，
 *     使用浏览器原生 Web Audio (OfflineAudioContext) 高速重采样为轻量 16kHz 单声道 16-bit WAV 分片，
 *     供后台 AI 语音识别 (Whisper / 多模态大模型) 生成带精确时间戳的英文字幕。
 */
(() => {
  if (window.__LT_X_HOOK__) return;

  /**
   * 媒体索引表：
   * key 可为 tweetId (纯数字串) 或 mediaId (纯数字串) 或完整 videoKey ('x_<id>')
   * entry: {
   *   tweetId, mediaId, title,
   *   m3u8Url, masterParsed,
   *   subtitleTracks: Array<{ lang, name, uri, isDefault }>,
   *   audioM3u8Url, lowestStreamM3u8Url,
   *   mp4Variants: Array<{ bitrate, url }>,
   *   updatedAt
   * }
   */
  const store = new Map();
  let latestEntry = null;

  function stripPrefix(key) {
    return String(key || '').replace(/^x_(?:m_)?/, '').trim();
  }

  function extractMediaIdFromUrl(url) {
    const s = String(url || '');
    const m = /(?:ext_tw_video|amplify_video|tweet_video|ext_tw_video_thumb|amplify_video_thumb)\/(\d{6,})/.exec(s);
    if (m) return m[1];
    const pk = /pbs\.twimg\.com\/media\/([A-Za-z0-9_-]{6,})/.exec(s);
    return pk ? pk[1] : '';
  }

  function extractPosterKeyFromUrl(url) {
    const pk = /pbs\.twimg\.com\/media\/([A-Za-z0-9_-]{6,})/.exec(String(url || ''));
    return pk ? pk[1] : '';
  }

  function getOrCreateEntry({ tweetId = '', mediaId = '', posterKey = '' }) {
    const tid = stripPrefix(tweetId);
    const mid = stripPrefix(mediaId);
    const pkey = String(posterKey || '').trim();
    let entry = (tid && store.get(tid)) || (mid && store.get(mid)) || (pkey && store.get(pkey)) || null;
    if (!entry) {
      entry = {
        tweetId: tid,
        mediaId: mid,
        posterKey: pkey,
        title: '',
        m3u8Url: '',
        masterParsed: false,
        subtitleTracks: [],
        audioM3u8Url: '',
        lowestStreamM3u8Url: '',
        mp4Variants: [],
        updatedAt: Date.now()
      };
    } else {
      if (tid && !entry.tweetId) entry.tweetId = tid;
      if (mid && !entry.mediaId) entry.mediaId = mid;
      if (pkey && !entry.posterKey) entry.posterKey = pkey;
      entry.updatedAt = Date.now();
    }
    if (entry.tweetId) store.set(entry.tweetId, entry);
    if (entry.mediaId) store.set(entry.mediaId, entry);
    if (entry.posterKey) store.set(entry.posterKey, entry);
    latestEntry = entry;
    return entry;
  }

  /* ---------------------------------------------------------------- */
  /* 1. HLS M3U8 解析工具                                              */
  /* ---------------------------------------------------------------- */
  function parseHlsAttrList(attrStr) {
    const attrs = {};
    const re = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/gi;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      attrs[m[1].toUpperCase()] = m[2] !== undefined ? m[2] : m[3];
    }
    return attrs;
  }

  function ingestMasterM3u8(entry, m3u8Url, text) {
    if (!entry || !text || !text.includes('#EXTM3U')) return;
    if (!text.includes('#EXT-X-STREAM-INF') && !text.includes('#EXT-X-MEDIA')) return;

    entry.m3u8Url = m3u8Url;
    entry.masterParsed = true;

    const lines = text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim());
    const subs = [];
    let audioUri = '';
    const streams = [];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseHlsAttrList(line.slice('#EXT-X-MEDIA:'.length));
        const type = (attrs.TYPE || '').toUpperCase();
        const uri = attrs.URI ? new URL(attrs.URI, m3u8Url).toString() : '';
        if (type === 'SUBTITLES' && uri) {
          subs.push({
            lang: (attrs.LANGUAGE || 'en').toLowerCase(),
            name: attrs.NAME || attrs.LANGUAGE || 'Subtitles',
            uri,
            isDefault: attrs.DEFAULT === 'YES' || attrs.AUTOSELECT === 'YES'
          });
        } else if (type === 'AUDIO' && uri && !audioUri) {
          audioUri = uri;
        }
      } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = parseHlsAttrList(line.slice('#EXT-X-STREAM-INF:'.length));
        const bw = Number(attrs.BANDWIDTH) || 999999999;
        let nextUri = '';
        for (let j = i + 1; j < lines.length; j += 1) {
          if (!lines[j]) continue;
          if (!lines[j].startsWith('#')) nextUri = new URL(lines[j], m3u8Url).toString();
          break;
        }
        if (nextUri) streams.push({ bandwidth: bw, uri: nextUri });
      }
    }

    if (subs.length) entry.subtitleTracks = subs;
    if (audioUri) entry.audioM3u8Url = audioUri;
    if (streams.length) {
      streams.sort((a, b) => a.bandwidth - b.bandwidth);
      entry.lowestStreamM3u8Url = streams[0].uri;
    }
  }

  /* ---------------------------------------------------------------- */
  /* 2. GraphQL 推文 JSON 递归解析                                      */
  /* ---------------------------------------------------------------- */
  function cleanTweetTitle(fullText) {
    return String(fullText || '')
      .replace(/https?:\/\/t\.co\/\S+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 96);
  }

  // 判断是否为 HLS fMP4 初始化头分片 (#EXT-X-MAP，例如 .../aud/mp4a/0/0/32000/init.mp4，仅 ~750 字节不含音频帧)
  function isHlsInitSegmentMp4(url) {
    return /\/0\/0\/|\/aud\/mp4a\/|\/pl\/mp4a\//i.test(String(url || ''));
  }

  // 判断是否为 HLS Master 总清单（排除子清晰度视频流、纯音频流与字幕流子清单）
  function isMasterM3u8Url(url) {
    const s = String(url || '');
    if (!/\.m3u8(\?|$)/i.test(s)) return false;
    return !/\/(?:vid|aud|mp4a|avc1|hevc|hvc1|vp09|av01|s0|subs)\//i.test(s);
  }

  function ingestVariants(entry, variants) {
    if (!Array.isArray(variants)) return;
    const mp4s = [...entry.mp4Variants];
    for (const v of variants) {
      if (!v?.url) continue;
      const ct = String(v.content_type || '').toLowerCase();
      if (ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(v.url)) {
        if (!entry.m3u8Url && isMasterM3u8Url(v.url)) entry.m3u8Url = v.url;
      } else if ((ct.includes('mp4') || /\.mp4(\?|$)/i.test(v.url)) && !isHlsInitSegmentMp4(v.url)) {
        if (!mp4s.some((x) => x.url === v.url)) {
          mp4s.push({ bitrate: Number(v.bitrate) || 500000, url: v.url });
        }
      }
    }
    mp4s.sort((a, b) => a.bitrate - b.bitrate);
    entry.mp4Variants = mp4s;
  }

  function walkGraphqlJson(node, currentTweetId = '', currentText = '', depth = 0, seen = new WeakSet()) {
    if (!node || typeof node !== 'object' || depth > 30) return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walkGraphqlJson(item, currentTweetId, currentText, depth + 1, seen);
      return;
    }

    let tid = currentTweetId;
    let txt = currentText;

    // 区分 Tweet 节点与 User 节点，防止 User.rest_id 覆盖当前推文 ID
    const typeName = node.__typename || '';
    const isUserNode = typeName === 'User' || node.result?.__typename === 'User';
    if (!isUserNode && typeof node.rest_id === 'string' && /^\d{8,}$/.test(node.rest_id)) {
      if (
        typeName === 'Tweet' ||
        typeName === 'TweetWithVisibilityResults' ||
        node.result?.__typename === 'Tweet' ||
        node.details ||
        node.media_entities2 ||
        node.card ||
        node.legacy?.full_text ||
        node.legacy?.entities
      ) {
        tid = node.rest_id;
      }
    } else if (!isUserNode && typeof node.id_str === 'string' && /^\d{8,}$/.test(node.id_str) && node.full_text) {
      tid = node.id_str;
    }

    if (typeof node.details?.full_text === 'string' && node.details.full_text.trim()) {
      txt = node.details.full_text;
    } else if (typeof node.full_text === 'string' && node.full_text.trim()) {
      txt = node.full_text;
    } else if (typeof node.legacy?.full_text === 'string' && node.legacy.full_text.trim()) {
      txt = node.legacy.full_text;
    }

    if (node.video_info && Array.isArray(node.video_info.variants)) {
      const variants = node.video_info.variants;
      const sampleUrl = variants[0]?.url || '';
      const expandedMatch = /\/status\/(\d{8,})/.exec(String(node.expanded_url || ''));
      const entityTid = expandedMatch ? expandedMatch[1] : tid;
      const mid =
        (typeof node.id_str === 'string' && /^\d{6,}$/.test(node.id_str) ? node.id_str : '') ||
        extractMediaIdFromUrl(sampleUrl);
      const pkey = extractPosterKeyFromUrl(node.media_url_https || node.media_url || '');
      const entry = getOrCreateEntry({ tweetId: entityTid, mediaId: mid, posterKey: pkey });
      if (txt && !entry.title) entry.title = cleanTweetTitle(txt);
      ingestVariants(entry, variants);
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        walkGraphqlJson(val, tid, txt, depth + 1, seen);
      } else if (
        typeof val === 'string' &&
        val.length > 40 &&
        (val[0] === '{' || val[0] === '[') &&
        /video_info|media_entities|variants/.test(val)
      ) {
        // 兼容 X unified_card (如 @grok 视频卡片) 内嵌在 string_value 中的序列化 JSON 媒体对象
        try {
          walkGraphqlJson(JSON.parse(val), tid, txt, depth + 1, seen);
        } catch { /* ignore */ }
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* 3. 无感 Hook fetch 与 XMLHttpRequest                               */
  /* ---------------------------------------------------------------- */
  const origFetch = window.fetch;

  function inspectNetworkResponse(urlStr, getTextFn) {
    if (!urlStr || urlStr.includes('__lt_internal=1')) return;
    const isGraphql =
      /(?:\/i\/api|^https?:\/\/api\.(?:x|twitter)\.com)\/(?:graphql|1\.1|2)\/|\/graphql\/[^/]+\/Tweet|\/api\/x-graphql\b/i.test(
        urlStr
      );
    const isM3u8 = /\.m3u8(\?|$)/i.test(urlStr);
    const isMp4 = /video\.twimg\.com\/.*\.mp4(\?|$)/i.test(urlStr) && !isHlsInitSegmentMp4(urlStr);

    if (isMp4) {
      const mid = extractMediaIdFromUrl(urlStr);
      const entry = getOrCreateEntry({ mediaId: mid || 'local' });
      ingestVariants(entry, [{ content_type: 'video/mp4', bitrate: 400000, url: urlStr }]);
      return;
    }

    if (!isGraphql && !isM3u8) return;

    Promise.resolve()
      .then(() => getTextFn())
      .then((text) => {
        if (!text) return;
        if (isGraphql) {
          try {
            walkGraphqlJson(JSON.parse(text));
          } catch { /* ignore */ }
        } else if (isM3u8 && (text.includes('#EXT-X-STREAM-INF') || text.includes('#EXT-X-MEDIA'))) {
          const mid = extractMediaIdFromUrl(urlStr);
          const entry = getOrCreateEntry({ mediaId: mid });
          ingestMasterM3u8(entry, urlStr, text);
        }
      })
      .catch(() => {});
  }

  if (typeof origFetch === 'function') {
    window.fetch = async function (...args) {
      const reqInfo = args[0];
      const urlStr = typeof reqInfo === 'string' ? reqInfo : reqInfo?.url || '';
      const res = await origFetch.apply(this, args);
      if (res?.ok && urlStr) {
        try {
          const cloned = res.clone();
          inspectNetworkResponse(urlStr, () => cloned.text());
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
      this.__ltXUrl = typeof url === 'string' ? url : String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };

    XHR.prototype.send = function (...args) {
      if (this.__ltXUrl && !this.__ltXUrl.includes('__lt_internal=1')) {
        this.addEventListener('load', function () {
          try {
            if (this.status >= 200 && this.status < 300) {
              const urlStr = this.__ltXUrl;
              inspectNetworkResponse(urlStr, () => {
                if (!this.responseType || this.responseType === 'text') return this.responseText || '';
                if (this.responseType === 'json' && this.response) return JSON.stringify(this.response);
                return '';
              });
            }
          } catch { /* ignore */ }
        });
      }
      return origSend.apply(this, args);
    };
  }

  /* ---------------------------------------------------------------- */
  /* 4. 补救扫描与 HLS 字幕 / 音轨获取                                  */
  /* ---------------------------------------------------------------- */
  function withInternalFlag(rawUrl) {
    // origFetch 本身已绕过 window.fetch 拦截器；对外部 video.twimg.com CDN 保持原始签名 URL 不变
    if (/twimg\.com\//i.test(String(rawUrl || ''))) return rawUrl;
    try {
      const u = new URL(rawUrl, location.origin);
      u.searchParams.set('__lt_internal', '1');
      return u.toString();
    } catch {
      return rawUrl;
    }
  }

  function findDomMatchedEntry(videoKey) {
    const cleanId = stripPrefix(videoKey);

    // 支持本地端到端测试注入的模拟数据
    if (window.__LT_MOCK_X_MEDIA__) {
      const mock = window.__LT_MOCK_X_MEDIA__[videoKey] || window.__LT_MOCK_X_MEDIA__[cleanId];
      if (mock) {
        const e = getOrCreateEntry({ tweetId: cleanId, mediaId: mock.mediaId || cleanId });
        if (mock.title) e.title = mock.title;
        if (mock.m3u8Url) e.m3u8Url = mock.m3u8Url;
        if (mock.mp4Url) ingestVariants(e, [{ content_type: 'video/mp4', bitrate: 300000, url: mock.mp4Url }]);
      }
    }

    let entry = store.get(cleanId) || null;

    // 尝试通过页面上对应的 <video> poster / src 反查 mediaId / posterKey 并与 tweetId 关联
    const videos = Array.from(document.querySelectorAll('video'));
    for (const v of videos) {
      const article = v.closest('article, [data-testid="tweet"]');
      let domTweetId = '';
      if (article) {
        const link = article.querySelector('a[href*="/status/"]');
        const m = /\/status\/(\d+)/.exec(link?.getAttribute('href') || '');
        if (m) domTweetId = m[1];
      }
      if (!domTweetId) {
        const m = /\/status\/(\d+)/.exec(location.pathname);
        if (m) domTweetId = m[1];
      }

      const posterAttr = v.getAttribute('poster') || '';
      const posterKey = extractPosterKeyFromUrl(posterAttr);
      const posterMid = extractMediaIdFromUrl(posterAttr);
      const srcMid = extractMediaIdFromUrl(v.currentSrc || v.src || '');
      const mid = (posterMid !== posterKey ? posterMid : '') || srcMid;

      if ((domTweetId && domTweetId === cleanId) || (mid && mid === cleanId) || (posterKey && posterKey === cleanId)) {
        const existing =
          (domTweetId && store.get(domTweetId)) ||
          (mid && store.get(mid)) ||
          (posterKey && store.get(posterKey)) ||
          null;
        if (existing) {
          if (domTweetId && !existing.tweetId) existing.tweetId = domTweetId;
          if (domTweetId) store.set(domTweetId, existing);
          if (mid) store.set(mid, existing);
          if (posterKey) store.set(posterKey, existing);
          entry = existing;
        } else {
          entry = getOrCreateEntry({ tweetId: domTweetId || cleanId, mediaId: mid, posterKey });
        }
        if (v.currentSrc && /\.mp4(\?|$)/i.test(v.currentSrc)) {
          ingestVariants(entry, [{ content_type: 'video/mp4', bitrate: 400000, url: v.currentSrc }]);
        }
        if (!entry.title && article) {
          const tweetTextEl = article.querySelector('[data-testid="tweetText"]');
          if (tweetTextEl?.textContent) entry.title = cleanTweetTitle(tweetTextEl.textContent);
        }
        break;
      }
    }

    // 利用 Performance Resource Timing 捞取插件注入前或 Worker 线程已加载过的 video.twimg.com 资源
    try {
      const resources = performance.getEntriesByType('resource') || [];
      for (const r of resources) {
        const name = r.name || '';
        if (!/twimg\.com|\/api\/x-hls\//i.test(name)) continue;
        const rMid = extractMediaIdFromUrl(name);
        if (entry?.mediaId && rMid && rMid !== entry.mediaId && rMid !== entry.posterKey) continue;
        if (!entry && cleanId && rMid && rMid === cleanId) {
          entry = getOrCreateEntry({ mediaId: rMid });
        }
        if (entry && (!rMid || !entry.mediaId || rMid === entry.mediaId)) {
          if (isMasterM3u8Url(name) && !entry.m3u8Url) {
            entry.m3u8Url = name;
            if (rMid && !entry.mediaId) {
              entry.mediaId = rMid;
              store.set(rMid, entry);
            }
          } else if (/\.mp4(\?|$)/i.test(name) && !isHlsInitSegmentMp4(name)) {
            ingestVariants(entry, [{ content_type: 'video/mp4', bitrate: 450000, url: name }]);
          }
        }
      }
    } catch { /* ignore */ }

    return entry || latestEntry;
  }

  async function ensureMasterM3u8Parsed(entry) {
    if (!entry || entry.masterParsed || !entry.m3u8Url) return;
    try {
      const res = await origFetch(withInternalFlag(entry.m3u8Url), { credentials: 'omit' });
      if (res.ok) {
        const text = await res.text();
        ingestMasterM3u8(entry, entry.m3u8Url, text);
      }
    } catch { /* ignore */ }
  }

  async function downloadHlsSubtitles(subsUrl) {
    const res = await origFetch(withInternalFlag(subsUrl), { credentials: 'omit' });
    if (!res.ok) throw new Error(`下载字幕列表失败 (HTTP ${res.status})`);
    const text = await res.text();
    if (!text || !text.trim()) return '';

    // 若直接就是单个 WebVTT 文件
    if (/^WEBVTT\b/i.test(text.trim()) || text.includes('-->')) {
      return text;
    }

    // 解析 M3U8 中的全部 .vtt 分片地址并并发拉取
    const segUrls = [];
    const seen = new Set();
    for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const abs = new URL(line, subsUrl).toString();
      if (!seen.has(abs)) {
        seen.add(abs);
        segUrls.push(abs);
      }
    }
    if (!segUrls.length) return '';

    const chunks = new Array(segUrls.length).fill('');
    let cursor = 0;
    const workerCount = Math.min(6, segUrls.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < segUrls.length) {
          const idx = cursor;
          cursor += 1;
          try {
            const r = await origFetch(withInternalFlag(segUrls[idx]), { credentials: 'omit' });
            if (r.ok) chunks[idx] = await r.text();
          } catch { /* ignore single segment error */ }
        }
      })
    );

    return chunks.filter(Boolean).join('\n\n');
  }

  function extractFromDomTextTracks() {
    const videos = Array.from(document.querySelectorAll('video'));
    for (const v of videos) {
      const tracks = Array.from(v.textTracks || []);
      for (const tr of tracks) {
        if (tr.cues && tr.cues.length >= 2) {
          const lines = ['WEBVTT', ''];
          for (let i = 0; i < tr.cues.length; i += 1) {
            const c = tr.cues[i];
            const fmt = (sec) => {
              const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
              const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
              const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
              const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
              const f = String(ms % 1000).padStart(3, '0');
              return `${h}:${m}:${s}.${f}`;
            };
            if (c.text) lines.push(`${fmt(c.startTime)} --> ${fmt(c.endTime)}\n${c.text}\n`);
          }
          if (lines.length > 2) {
            return { lang: tr.language || 'en', name: tr.label || 'X Auto Captions', vtt: lines.join('\n') };
          }
        }
      }
    }
    return null;
  }

  /**
   * 尝试直接提取 X 视频自带字幕轨（如 @NVIDIAAI 携带自动英文字幕的推文）
   */
  async function extractXSubtitleTrack(videoKey) {
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    let entry = null;

    // 等待播放器触发 m3u8 或 GraphQL 捕获（最多等待约 2 秒）
    for (let i = 0; i < 10; i += 1) {
      entry = findDomMatchedEntry(videoKey);
      if (entry && (entry.m3u8Url || entry.mp4Variants.length)) break;
      await sleepMs(i < 3 ? 100 : 220);
    }

    if (entry?.m3u8Url && !entry.masterParsed) {
      await ensureMasterM3u8Parsed(entry);
    }

    const title = entry?.title || document.title.replace(/\s*\/\s*X$/i, '').trim() || videoKey;

    if (entry?.subtitleTracks?.length) {
      const enSubs = entry.subtitleTracks.filter((t) => /^en(-|_|$)/i.test(t.lang) || /english/i.test(t.name));
      const chosen = enSubs[0] || entry.subtitleTracks[0];
      const rawVtt = await downloadHlsSubtitles(chosen.uri);
      if (rawVtt && rawVtt.trim().length > 15) {
        return {
          ok: true,
          title,
          trackLang: chosen.lang || 'en',
          trackName: chosen.name || 'X English Subtitles',
          isAsr: true,
          rawText: rawVtt
        };
      }
    }

    const domTrack = extractFromDomTextTracks();
    if (domTrack?.vtt) {
      return {
        ok: true,
        title,
        trackLang: domTrack.lang,
        trackName: domTrack.name,
        isAsr: true,
        rawText: domTrack.vtt
      };
    }

    const hasAudioSource = !!(
      entry?.mp4Variants?.length ||
      entry?.audioM3u8Url ||
      entry?.lowestStreamM3u8Url ||
      entry?.m3u8Url
    );

    if (hasAudioSource) {
      return {
        ok: false,
        code: 'NEEDS_AUDIO_TRANSCRIBE',
        hasAudioSource: true,
        title,
        error: '该 X 视频未携带字幕轨，准备提取音轨进行 AI 语音识别'
      };
    }

    return {
      ok: false,
      code: 'NO_MEDIA_SOURCE',
      hasAudioSource: false,
      title,
      error: '暂未捕获到该 X 视频的媒体流，请点击播放视频后重试'
    };
  }

  /* ---------------------------------------------------------------- */
  /* 5. 无字幕视频音轨下载与 16kHz 单声道 WAV 重采样切片                */
  /* ---------------------------------------------------------------- */
  async function downloadHlsBinaryStream(playlistUrl) {
    const res = await origFetch(withInternalFlag(playlistUrl), { credentials: 'omit' });
    if (!res.ok) throw new Error(`下载音频流清单失败 (HTTP ${res.status})`);
    const text = await res.text();
    const lines = text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim());

    const urls = [];
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseHlsAttrList(line.slice('#EXT-X-MAP:'.length));
        if (attrs.URI) urls.push(new URL(attrs.URI, playlistUrl).toString());
      } else if (!line.startsWith('#')) {
        urls.push(new URL(line, playlistUrl).toString());
      }
    }
    if (!urls.length) throw new Error('音频播放列表为空');

    const buffers = new Array(urls.length);
    let cursor = 0;
    let totalLen = 0;
    await Promise.all(
      Array.from({ length: Math.min(6, urls.length) }, async () => {
        while (cursor < urls.length) {
          const idx = cursor;
          cursor += 1;
          const r = await origFetch(withInternalFlag(urls[idx]), { credentials: 'omit' });
          if (!r.ok) throw new Error(`音频分片下载失败 (HTTP ${r.status})`);
          const ab = await r.arrayBuffer();
          buffers[idx] = new Uint8Array(ab);
          totalLen += buffers[idx].byteLength;
        }
      })
    );

    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const b of buffers) {
      if (!b) continue;
      merged.set(b, offset);
      offset += b.byteLength;
    }
    return merged.buffer;
  }

  function uint8ToBase64(bytes) {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function encodePcm16Wav(samples, sampleRate) {
    const numSamples = samples.length;
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true);  // PCM format = 1
    view.setUint16(22, 1, true);  // Mono = 1 channel
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples * 2, true);

    let pos = 44;
    for (let i = 0; i < numSamples; i += 1) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      pos += 2;
    }
    return new Uint8Array(buffer);
  }

  async function extractXAudioSlices(videoKey) {
    const entry = findDomMatchedEntry(videoKey);
    if (!entry) return { ok: false, error: '未找到该 X 视频的音轨地址' };
    if (entry.m3u8Url && !entry.masterParsed) await ensureMasterM3u8Parsed(entry);

    const title = entry.title || document.title.replace(/\s*\/\s*X$/i, '').trim() || videoKey;

    // 按优先级构建候选音源：
    // 1) HLS 独立纯音频流 (#EXT-X-MEDIA:TYPE=AUDIO，体积仅 ~140KB/30s，下载极快且不含视频轨道开销)
    // 2) 完整渐进式 MP4 变体（过滤掉 <2KB 的 fMP4 init 头分片）
    // 3) 兜底低码率复用 HLS 流
    const candidates = [];
    if (entry.audioM3u8Url) {
      candidates.push({
        kind: 'hls-audio',
        mime: 'audio/mp4',
        ext: 'm4a',
        load: () => downloadHlsBinaryStream(entry.audioM3u8Url)
      });
    }
    for (const v of entry.mp4Variants) {
      if (!v?.url || isHlsInitSegmentMp4(v.url)) continue;
      candidates.push({
        kind: 'mp4',
        mime: 'audio/mp4',
        ext: 'mp4',
        load: async () => {
          const res = await origFetch(withInternalFlag(v.url), { credentials: 'omit' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.arrayBuffer();
        }
      });
    }
    if (entry.lowestStreamM3u8Url && !entry.audioM3u8Url) {
      candidates.push({
        kind: 'hls-stream',
        mime: 'video/mp2t',
        ext: 'ts',
        load: () => downloadHlsBinaryStream(entry.lowestStreamM3u8Url)
      });
    }

    if (!candidates.length) {
      return { ok: false, error: '未捕获到可用的视频音轨流，请点击播放视频后点“重试提取”' };
    }

    const TARGET_RATE = 16000;
    const SLICE_SEC = 150;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;

    let lastRawBuffer = null;
    let lastFallbackMime = 'audio/mp4';
    let lastFallbackExt = 'mp4';

    // 逐个候选音源尝试下载与 WebAudio 解码；若某个源无音轨或为分片头导致 decodeAudioData 失败，自动尝试下一个候选源！
    for (const cand of candidates) {
      let buf = null;
      try {
        buf = await cand.load();
      } catch {
        continue;
      }
      // 有效音轨至少大于 2KB（过滤 ~750B 的 ftyp+moov 空头分片；同时保留本地冒烟测试的 ~57KB 短测试音频）
      if (!buf || buf.byteLength < 2048) continue;

      lastRawBuffer = buf;
      lastFallbackMime = cand.mime;
      lastFallbackExt = cand.ext;

      if (AudioCtx && OfflineCtx) {
        let ctx = null;
        try {
          ctx = new AudioCtx();
          const decoded = await ctx.decodeAudioData(buf.slice(0));
          if (!decoded || !(decoded.duration > 0.05)) continue;

          const totalFrames = Math.max(1, Math.ceil(decoded.duration * TARGET_RATE));
          const offline = new OfflineCtx(1, totalFrames, TARGET_RATE);
          const src = offline.createBufferSource();
          src.buffer = decoded;
          src.connect(offline.destination);
          src.start(0);
          const rendered = await offline.startRendering();
          const pcm = rendered.getChannelData(0);

          const sliceFrames = SLICE_SEC * TARGET_RATE;
          const slices = [];
          for (let start = 0; start < pcm.length; start += sliceFrames) {
            const sub = pcm.subarray(start, Math.min(pcm.length, start + sliceFrames));
            const wavBytes = encodePcm16Wav(sub, TARGET_RATE);
            slices.push({
              offsetMs: Math.round((start / TARGET_RATE) * 1000),
              durationMs: Math.round((sub.length / TARGET_RATE) * 1000),
              mimeType: 'audio/wav',
              ext: 'wav',
              base64: uint8ToBase64(wavBytes)
            });
          }
          return { ok: true, title, durationMs: Math.round(decoded.duration * 1000), slices };
        } catch {
          /* 当前候选源解码失败（例如静音视频或裸 TS 流），继续尝试下一个候选音源 */
        } finally {
          try { ctx?.close(); } catch {}
        }
      }
    }

    if (!lastRawBuffer) {
      return { ok: false, error: '下载 X 视频音轨数据失败或音轨为空' };
    }

    // 若所有候选源均无法在浏览器本地解码为 PCM（如静音 GIF 动图或纯视频流）
    return {
      ok: false,
      error: '该视频不包含可解码的人声音轨（可能为静音动图/纯画面视频）'
    };
  }

  window.__LT_X_HOOK__ = {
    store,
    extractXSubtitleTrack,
    extractXAudioSlices
  };
})();
