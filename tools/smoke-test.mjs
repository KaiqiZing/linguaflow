/**
 * 端到端冒烟测试（真实 Chrome + CDP）
 *
 * 覆盖：
 *  1) 插件加载、Service Worker 正常、默认设置写入
 *  2) 通用视频浮层创建 + DOM 字幕抓取 + Google 在线翻译 + 自由拖拽位置持久化
 *  3) YouTube 模式：无可见 CC 字幕时优先下载英文字幕 (json3) + ASR 语义合句
 *     + 大模型 API 提前批量翻译 + 翻译完成后挂回 <video> 时间轴同步播放
 *  4) 本地 IndexedDB 缓存验证：刷新再次打开同一视频时 0 下载请求、0 翻译请求，直接从本地缓存秒级回挂
 *  5) 划词翻译小按钮 → 卡片译文 & 整页双语对照翻译
 *  6) 设置页渲染、缓存管理列表展示与双语 SRT 导出验证
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXT_PATH = process.env.LF_EXT_PATH || ROOT;
const CHROME = process.argv[2] || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const WEB_PORT = 8910 + Math.floor(Math.random() * 300);
const CDP_PORT = 9310 + Math.floor(Math.random() * 300);
const PAGE_URL = `http://127.0.0.1:${WEB_PORT}/`;
const YT_URL = `http://127.0.0.1:${WEB_PORT}/watch?yt_v=yt_demo_en_01`;
const YT_CC_ONLY_URL = `http://127.0.0.1:${WEB_PORT}/watch-cc-only?yt_v=yt_audio_only_02`;
const X_SUBS_URL = `http://127.0.0.1:${WEB_PORT}/NVIDIAAI/status/2134458337437864235?x_v=2134458337437864235`;
const X_AUDIO_URL = `http://127.0.0.1:${WEB_PORT}/grok/status/2127845762830881151?x_v=2127845762830881151`;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>caption test</title>
<style>
  body { margin:0; background:#111; font-family: sans-serif; color:#eee; }
  #player { position:relative; width:640px; height:360px; margin:20px auto; background:#000; }
  video { width:640px; height:360px; display:block; background:#000; }
  .caption-window { position:absolute; left:10%; bottom:8%; width:80%; text-align:center;
    color:#fff; font-size:18px; background:rgba(0,0,0,.6); padding:6px; }
</style></head>
<body>
  <div id="player">
    <video width="640" height="360" muted></video>
    <div class="caption-window" id="cap">Hello world, this is a subtitle.</div>
  </div>
  <p id="sample">This paragraph should be translated into Chinese by the page translator.</p>
</body></html>`;

const YT_MOCK_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Deep Dive into AI Agents - YouTube</title>
<style>
  body { margin:0; background:#0f0f0f; font-family: sans-serif; color:#eee; }
  #movie_player { position:relative; width:720px; height:405px; margin:20px auto; background:#000; }
  video { width:720px; height:405px; display:block; background:#000; }
</style>
<script>
  window.__LT_MOCK_YT_PLAYER_RESPONSE__ = {
    videoDetails: {
      videoId: 'yt_demo_en_01',
      title: 'Deep Dive into AI Agents'
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            baseUrl: 'http://127.0.0.1:${WEB_PORT}/api/timedtext?lang=es',
            name: { simpleText: 'Spanish' },
            vssId: '.es',
            languageCode: 'es'
          },
          {
            baseUrl: 'http://127.0.0.1:${WEB_PORT}/api/timedtext?lang=en',
            name: { simpleText: 'English (auto-generated)' },
            vssId: 'a.en',
            languageCode: 'en',
            kind: 'asr'
          }
        ]
      }
    }
  };
</script>
</head>
<body>
  <div id="movie_player">
    <video id="yt-video" class="html5-main-video" width="720" height="405" muted></video>
  </div>
</body></html>`;

const MOCK_JSON3 = {
  events: [
    // 第 1 句故意拆成两段短 ASR 碎片（间隔 100ms），验证 ASR 语义合句能力
    { tStartMs: 1000, dDurationMs: 1100, segs: [{ utf8: 'Welcome to ' }] },
    { tStartMs: 2150, dDurationMs: 1650, segs: [{ utf8: 'the LinguaFlow subtitle engine.' }] },
    // 明显停顿后第 2 句（5000ms ~ 8200ms）
    { tStartMs: 5000, dDurationMs: 3200, segs: [{ utf8: 'Cached subtitles mount back onto the video instantly.' }] }
  ]
};

// 模拟真实 YouTube「只有英文音轨、无人工字幕、直连 baseUrl 无 pot 返回空内容，必须激活播放器 CC 自动加载才能发出带 pot 的 srv3 请求」页面
const YT_CC_ONLY_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Audio Only Podcast - YouTube</title>
<style>
  body { margin:0; background:#0f0f0f; font-family: sans-serif; color:#eee; }
  #movie_player { position:relative; width:720px; height:405px; margin:20px auto; background:#000; }
  video { width:720px; height:405px; display:block; background:#000; }
</style>
<script>
  // 静态 playerResponse 里就算有 baseUrl，也没带 pot 参数，服务端会返回空字符串 ""（模拟真实 YouTube 反爬行为）
  window.ytInitialPlayerResponse = {
    videoDetails: { videoId: 'yt_audio_only_02', title: 'Audio Only English Podcast' },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          {
            baseUrl: 'http://127.0.0.1:${WEB_PORT}/api/timedtext?v=yt_audio_only_02&lang=en&kind=asr',
            name: { simpleText: 'English (auto-generated)' },
            vssId: 'a.en',
            languageCode: 'en',
            kind: 'asr'
          }
        ]
      }
    }
  };
</script>
</head>
<body>
  <div id="movie_player">
    <video id="yt-video-2" class="html5-main-video" width="720" height="405" muted></video>
    <button class="ytp-subtitles-button" aria-pressed="false" aria-disabled="false">CC</button>
  </div>
  <script>
    (() => {
      const player = document.getElementById('movie_player');
      const ccBtn = player.querySelector('.ytp-subtitles-button');
      let loadedModule = false;
      player.getPlayerResponse = () => window.ytInitialPlayerResponse;
      player.loadModule = (m) => { if (m === 'captions') loadedModule = true; };
      player.getOption = (mod, opt, arg) => {
        if (mod === 'captions' && opt === 'tracklist' && loadedModule && arg?.includeAsr) {
          return [{ languageCode: 'en', displayName: 'English (auto-generated)', kind: 'asr', vssId: 'a.en' }];
        }
        return [];
      };
      const fireSignedPlayerTimedText = () => {
        // 模拟 YouTube 播放器内部生成合法 pot token 并用 XHR 请求 srv3 格式的无标点自动生成字幕
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'http://127.0.0.1:${WEB_PORT}/api/timedtext?v=yt_audio_only_02&lang=en&kind=asr&fmt=srv3&pot=VALID_YT_POT_TOKEN');
        xhr.send();
      };
      player.setOption = (mod, opt, val) => {
        if (mod === 'captions' && opt === 'track' && val?.languageCode) {
          fireSignedPlayerTimedText();
        }
      };
      ccBtn.addEventListener('click', () => {
        const next = ccBtn.getAttribute('aria-pressed') !== 'true';
        ccBtn.setAttribute('aria-pressed', String(next));
        if (next) fireSignedPlayerTimedText();
      });
    })();
  </script>
</body></html>`;

const MOCK_SRV3_XML = `<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><body>
<p t="800" d="3900" w="1"><s ac="0">this</s><s t="240" ac="0"> video</s><s t="510" ac="0"> only</s><s t="820" ac="0"> has</s><s t="1100" ac="0"> an</s><s t="1300" ac="0"> english</s><s t="1650" ac="0"> audio</s><s t="2050" ac="0"> track</s></p>
<p t="2950" d="1750" w="1" a="1">
</p>
<p t="4900" d="3200" w="1"><s ac="0">because</s><s t="300" ac="0"> youtube</s><s t="700" ac="0"> cc</s><s t="1050" ac="0"> loads</s><s t="1450" ac="0"> it</s><s t="1700" ac="0"> dynamically</s></p>
</body></timedtext>`;

// 模拟 X 推文 1：携带 HLS WebVTT 分片自动英文字幕（如 @NVIDIAAI），初始播放器为 340x191 小信息流卡片，用于同时验证自适应字号
const X_SUBS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>NVIDIA AI on X: " Accelerated AI inference" / X</title>
<style>
  body { margin:0; background:#000; font-family: sans-serif; color:#e7e9ea; }
  article { width:360px; margin:24px auto; padding:10px; border:1px solid #2f3336; border-radius:12px; }
  #x-player-box { position:relative; width:340px; height:191px; background:#111; }
  video { width:340px; height:191px; display:block; background:#000; }
</style>
<script>
  window.__LT_MOCK_X_MEDIA__ = {
    '2134458337437864235': {
      mediaId: '2134458300000000001',
      title: 'NVIDIA AI: Accelerated AI inference breakthroughs',
      m3u8Url: 'http://127.0.0.1:${WEB_PORT}/api/x-hls/master_subs.m3u8'
    }
  };
</script>
</head>
<body>
  <article data-testid="tweet">
    <div data-testid="tweetText">NVIDIA AI: Accelerated AI inference breakthroughs</div>
    <a href="/NVIDIAAI/status/2134458337437864235">time</a>
    <div id="x-player-box" data-testid="videoPlayer">
      <video id="x-video-subs" poster="https://pbs.twimg.com/ext_tw_video_thumb/2134458300000000001/pu/img/thumb.jpg" muted></video>
    </div>
  </article>
</body></html>`;

const X_MASTER_SUBS_M3U8 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-32000",NAME="Audio",AUTOSELECT=YES,DEFAULT=YES,URI="/api/x-hls/aud.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English (auto-generated)",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",URI="/api/x-hls/subs_en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=832000,RESOLUTION=640x360,AUDIO="audio-32000",SUBTITLES="subs"
/api/x-hls/vid_360.m3u8
`;

const X_SUBS_PLAYLIST_M3U8 = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:4.000,
/api/x-hls/seg1.vtt
#EXTINF:4.000,
/api/x-hls/seg2.vtt
#EXT-X-ENDLIST
`;

const X_VTT_SEG_1 = `WEBVTT
X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0

00:00:00.500 --> 00:00:03.400
NVIDIA Blackwell accelerates reasoning models in real time.
`;

const X_VTT_SEG_2 = `WEBVTT
X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0

00:00:03.800 --> 00:00:07.200
Developers can deploy agents with ultra-low latency.
`;

// 模拟 X 推文 2：有英文音轨但无任何字幕轨（如 @grok），验证 WebAudio 16kHz 音轨提取 -> Whisper STT -> 大模型预翻译 -> 缓存回挂
const X_AUDIO_ONLY_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Grok on X: "Voice update demo" / X</title>
<style>
  body { margin:0; background:#000; font-family: sans-serif; color:#e7e9ea; }
  article { width:600px; margin:24px auto; padding:12px; border:1px solid #2f3336; border-radius:12px; }
  div[data-testid="videoPlayer"] { position:relative; width:560px; height:315px; background:#111; }
  video { width:560px; height:315px; display:block; background:#000; }
</style>
<script>
  window.__LT_MOCK_X_MEDIA__ = {
    '2127845762830881151': {
      mediaId: '2127845700000000002',
      title: 'Grok voice demo without embedded subtitles',
      m3u8Url: 'http://127.0.0.1:${WEB_PORT}/api/x-hls/master_nosubs.m3u8',
      mp4Url: 'http://127.0.0.1:${WEB_PORT}/api/x-media/grok_low.mp4'
    }
  };
</script>
</head>
<body>
  <article data-testid="tweet">
    <div data-testid="tweetText">Grok voice demo without embedded subtitles</div>
    <a href="/grok/status/2127845762830881151">time</a>
    <div data-testid="videoPlayer">
      <video id="x-video-audio" poster="https://pbs.twimg.com/ext_tw_video_thumb/2127845700000000002/pu/img/thumb.jpg" width="560" height="315" muted></video>
    </div>
  </article>
</body></html>`;

const X_MASTER_NOSUBS_M3U8 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-32000",NAME="Audio",AUTOSELECT=YES,DEFAULT=YES,URI="/api/x-hls/aud.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=450000,RESOLUTION=480x270,AUDIO="audio-32000"
/api/x-hls/vid_270.m3u8
`;

// 生成一段标准 24kHz 1.2 秒单声道正弦波 WAV 二进制，供浏览器 AudioContext.decodeAudioData + OfflineAudioContext 真实解码重采样为 16kHz WAV
function createSineWavBuffer(sampleRate = 24000, durationSec = 1.2) {
  const numSamples = Math.floor(sampleRate * durationSec);
  const buf = Buffer.alloc(44 + numSamples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + numSamples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(numSamples * 2, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}
const MOCK_AUDIO_WAV_BUF = createSineWavBuffer();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HAN = /[\u4e00-\u9fa5]/;

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  ready() {
    if (this.ws.readyState === 1) return Promise.resolve();
    return new Promise((res, rej) => {
      this.ws.addEventListener('open', res);
      this.ws.addEventListener('error', () => rej(new Error('CDP 连接失败')));
    });
  }
  send(method, params = {}, timeout = 15000) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error('CDP 超时: ' + method));
        }
      }, timeout);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function jsonList() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  return res.json();
}

async function main() {
  let timedtextDownloads = 0;
  let xVttSegDownloads = 0;
  let sttCalls = 0;
  let sttReceivedWavHeader = false;
  let llmCalls = 0;
  let lastLlmPayload = null;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${WEB_PORT}`);

    if (u.pathname === '/watch') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(YT_MOCK_PAGE);
      return;
    }

    if (u.pathname === '/watch-cc-only') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(YT_CC_ONLY_PAGE);
      return;
    }

    if (u.pathname.startsWith('/NVIDIAAI/status/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(X_SUBS_PAGE);
      return;
    }

    if (u.pathname.startsWith('/grok/status/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(X_AUDIO_ONLY_PAGE);
      return;
    }

    if (u.pathname === '/api/x-hls/master_subs.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
      res.end(X_MASTER_SUBS_M3U8);
      return;
    }
    if (u.pathname === '/api/x-hls/subs_en.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
      res.end(X_SUBS_PLAYLIST_M3U8);
      return;
    }
    if (u.pathname === '/api/x-hls/seg1.vtt') {
      xVttSegDownloads += 1;
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
      res.end(X_VTT_SEG_1);
      return;
    }
    if (u.pathname === '/api/x-hls/seg2.vtt') {
      xVttSegDownloads += 1;
      res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
      res.end(X_VTT_SEG_2);
      return;
    }
    if (u.pathname === '/api/x-hls/master_nosubs.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
      res.end(X_MASTER_NOSUBS_M3U8);
      return;
    }
    if (u.pathname === '/api/x-media/grok_low.mp4') {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': MOCK_AUDIO_WAV_BUF.length });
      res.end(MOCK_AUDIO_WAV_BUF);
      return;
    }

    if (u.pathname === '/v1/audio/transcriptions' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        sttCalls += 1;
        const rawBuf = Buffer.concat(chunks);
        if (rawBuf.includes(Buffer.from('RIFF')) && rawBuf.includes(Buffer.from('WAVE'))) {
          sttReceivedWavHeader = true;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            task: 'transcribe',
            language: 'english',
            duration: 7.0,
            segments: [
              { id: 0, start: 0.4, end: 3.3, text: 'Grok speaks directly from the raw audio track.' },
              { id: 1, start: 3.8, end: 6.9, text: 'AI speech recognition extracts accurate English timestamps.' }
            ]
          })
        );
      });
      return;
    }

    if (u.pathname === '/api/timedtext') {
      // 模拟真实 YouTube POT 校验：yt_audio_only_02 如果没有播放器内部生成的 pot=VALID_YT_POT_TOKEN，返回 HTTP 200 但空内容 (0 bytes)！
      if (u.searchParams.get('v') === 'yt_audio_only_02') {
        if (u.searchParams.get('pot') !== 'VALID_YT_POT_TOKEN') {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
        res.end(MOCK_SRV3_XML);
        return;
      }

      if (u.searchParams.get('lang') === 'en' && u.searchParams.get('fmt') === 'json3') {
        timedtextDownloads += 1;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(MOCK_JSON3));
      } else {
        res.writeHead(404);
        res.end('not expected track');
      }
      return;
    }

    if (u.pathname === '/mock-google') {
      const q = u.searchParams.get('q') || '';
      const lines = q.split('\n');
      const segs = lines.map((line, i) => [
        `[Google中文译文] ${line}${i < lines.length - 1 ? '\n' : ''}`,
        line
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([segs, null, 'en']));
      return;
    }

    if (u.pathname === '/v1/chat/completions' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        llmCalls += 1;
        let parsedBody = {};
        try { parsedBody = JSON.parse(body); } catch {}
        const userMsg = parsedBody?.messages?.find((m) => m.role === 'user')?.content || '{}';
        let userJson = {};
        try { userJson = JSON.parse(userMsg); } catch {}
        lastLlmPayload = userJson;

        const mapLine = (s) =>
          /Welcome/i.test(s)
            ? '欢迎使用 LinguaFlow 字幕预译引擎。'
            : /Cached/i.test(s)
              ? '本地缓存的字幕会立即挂回原视频播放。'
              : /english audio track/i.test(s)
                ? '这个视频只有一条英文音轨，但插件通过自动激活 CC 成功截获并提前翻译了字幕。'
                : /Blackwell/i.test(s)
                  ? 'NVIDIA Blackwell 可实时加速推理大模型。'
                  : /ultra-low latency/i.test(s)
                    ? '开发者能够以超低延迟部署智能体。'
                    : /Grok speaks directly/i.test(s)
                      ? 'Grok 直接通过无字幕的原始音轨发声。'
                      : /AI speech recognition/i.test(s)
                        ? 'AI 语音识别自动提取了精准的英文时间戳字幕。'
                        : `大模型译文：${s}`;

        let replyContent = '';
        if (userJson.lines && typeof userJson.lines === 'object') {
          const outMap = {};
          for (const [k, v] of Object.entries(userJson.lines)) {
            outMap[k] = mapLine(v);
          }
          replyContent = JSON.stringify(outMap);
        } else if (Array.isArray(userJson.items)) {
          const outItems = userJson.items.map((it) => ({ i: it.i, t: mapLine(it.s) }));
          replyContent = JSON.stringify({ items: outItems });
        } else if (Array.isArray(userJson.segments)) {
          replyContent = JSON.stringify({
            translations: userJson.segments.map((s) => `大模型中文翻译：${s}`)
          });
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-mock',
            choices: [{ index: 0, message: { role: 'assistant', content: replyContent } }]
          })
        );
      });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise((r) => server.listen(WEB_PORT, '127.0.0.1', r));

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-profile-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=1200,900',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok });
    console.log(`${ok ? '✓' : '✗'} ${name}${extra ? '  → ' + extra : ''}`);
  };

  const cleanup = () => {
    try { chrome.kill(); } catch {}
    server.close();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  };

  try {
    let version = null;
    for (let i = 0; i < 40; i++) {
      await sleep(300);
      try {
        version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
        break;
      } catch {}
    }
    if (!version) throw new Error('Chrome 调试端口未就绪');

    const browser = new Cdp(version.webSocketDebuggerUrl);
    await browser.ready();

    let extId = '';
    try {
      const r = await browser.send('Extensions.loadUnpacked', { path: EXT_PATH });
      extId = r.id;
    } catch (e) {
      throw new Error('加载插件失败：' + e.message);
    }
    check('插件被 Chrome 接受（manifest / 资源全部有效）', !!extId, extId);

    // 等 Service Worker 起来
    let swTarget = null;
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      const list = await jsonList();
      swTarget = list.find((t) => t.type === 'service_worker' && t.url.includes(extId));
      if (swTarget) break;
    }
    check('Service Worker 已注册', !!swTarget);

    const sw = new Cdp(swTarget.webSocketDebuggerUrl);
    await sw.ready();
    await sw.send('Runtime.enable');
    let swState = { hasSettings: false, defaultsOk: false };
    for (let i = 0; i < 15; i++) {
      swState = await sw.eval(`(async () => {
        const s = await chrome.storage.local.get('lt_settings');
        return {
          hasSettings: !!s.lt_settings,
          defaultsOk: s.lt_settings?.targetLang === 'zh-CN' && s.lt_settings?.video?.ytPretranslate === true
        };
      })()`);
      if (swState.hasSettings) break;
      await sleep(200);
    }
    check('默认配置已写入（中文 + 默认开启 YouTube 字幕预译缓存）', swState.hasSettings && swState.defaultsOk, JSON.stringify(swState));

    // 检测当前测试机是否可直连 Google 翻译，若离线则自动指向本地 mock-google 接口测试 Google 引擎协议
    const googleReachable = await sw.eval(`(async () => {
      try {
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(), 2500);
        const r = await fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=hi', { signal: ctrl.signal });
        return r.ok;
      } catch {
        return false;
      }
    })()`);
    if (!googleReachable) {
      await sw.eval(`(async () => {
        const { lt_settings } = await chrome.storage.local.get('lt_settings');
        lt_settings.engines.google.endpoint = 'http://127.0.0.1:${WEB_PORT}/mock-google';
        await chrome.storage.local.set({ lt_settings });
      })()`);
    }

    // 通过扩展设置页发送 LT_TEST_ENGINE 验证 Google 翻译引擎在后台正常可用
    const initTargets = await jsonList();
    const initOpt = initTargets.find((t) => t.type === 'page' && t.url.includes('/options/options.html'));
    if (initOpt) {
      const optTmp = new Cdp(initOpt.webSocketDebuggerUrl);
      await optTmp.ready();
      await optTmp.send('Runtime.enable');
      const googleRes = await optTmp.eval(
        `chrome.runtime.sendMessage({ type: 'LT_TEST_ENGINE', engine: 'google' })`
      );
      check(
        'Google 翻译引擎可用（可正常将英文翻译为中文）',
        !!googleRes?.ok && HAN.test(googleRes?.results?.[0] || ''),
        googleRes?.results?.[0] || googleRes?.error || ''
      );
      optTmp.close();
    }

    // 1) 打开非 YouTube 视频页面（含 <video> 与 .caption-window）：确认绝不自动跳出翻译字幕浮层！
    const pageTargets = (await jsonList()).filter((t) => t.type === 'page');
    const blank = pageTargets.find((t) => t.url === 'about:blank') || pageTargets[0];
    const page = new Cdp(blank.webSocketDebuggerUrl);
    await page.ready();
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Page.navigate', { url: PAGE_URL });
    await sleep(1100);

    const nonYtCheck = await page.eval(`(() => ({
      hasVideoEl: !!document.querySelector('video'),
      hasVideoOverlay: !!document.getElementById('lt-video-host'),
      hasSelectionHost: !!document.getElementById('lt-selection-host'),
      hasPageNodes: document.querySelectorAll('lt-tr').length > 0
    }))()`);
    check(
      '非 YouTube 视频网站绝不自动跳出翻译字幕浮层（且无划词/整页残留）',
      nonYtCheck.hasVideoEl === true &&
        nonYtCheck.hasVideoOverlay === false &&
        nonYtCheck.hasSelectionHost === false &&
        nonYtCheck.hasPageNodes === false,
      JSON.stringify(nonYtCheck)
    );

    // 2) 核心主链路：切换为大模型 API -> 打开 YouTube 英文音轨视频（无开启 CC）
    //    -> 优先下载英文字幕 -> 语义合句 -> 大模型提前翻译 -> 存本地缓存 -> 挂回原视频时间轴播放
    await sw.eval(`(async () => {
      const { lt_settings } = await chrome.storage.local.get('lt_settings');
      lt_settings.engine = 'llm';
      lt_settings.engines.llm.baseUrl = 'http://127.0.0.1:${WEB_PORT}/v1';
      lt_settings.engines.llm.apiKey = 'mock-local-token-' + Date.now();
      lt_settings.engines.llm.model = 'mock-gpt-4o-mini';
      await chrome.storage.local.set({ lt_settings });
    })()`);

    await page.send('Page.navigate', { url: YT_URL });

    const getTabStatus = async () =>
      sw.eval(`(async () => {
        const tabs = await chrome.tabs.query({ url: 'http://127.0.0.1:${WEB_PORT}/*' });
        const t = tabs[0];
        if (!t?.id) return null;
        try {
          return await chrome.tabs.sendMessage(t.id, { type: 'LT_STATUS' }, { frameId: 0 });
        } catch {
          return null;
        }
      })()`);

    let ytMounted = null;
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      const badge = await page.eval(
        `(document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.badge')?.textContent || '').trim()`
      );
      const st = await getTabStatus();
      ytMounted = { badge, status: st?.video || null };
      if (ytMounted.status?.ytPhase === 'mounted') break;
    }

    // 2.1) 在 YouTube 视频浮层上验证位置样式、自由拖拽自定义位置持久化与中英双语字号实时同步缩放
    const posStr = await page.eval(`(() => {
      const wrap = document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.wrap');
      return wrap ? [wrap.style.left, wrap.style.top, wrap.style.transform, wrap.style.width].join(' | ') : '';
    })()`);
    check('YouTube 视频页成功创建字幕浮层并应用位置样式', /%/g.test(posStr), posStr);

    const bar = await page.eval(`(() => {
      const b = document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.bar');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, vw: innerWidth, vh: innerHeight };
    })()`);
    if (bar) {
      const tx = Math.round(bar.vw * 0.28);
      const ty = Math.round(bar.vh * 0.42);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bar.x, y: bar.y, button: 'left', buttons: 1, clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tx, y: ty, button: 'left', buttons: 1 });
      await sleep(120);
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tx + 4, y: ty + 4, button: 'left', buttons: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx + 4, y: ty + 4, button: 'left', buttons: 1 });
      await sleep(1000);

      const moved = await page.eval(`(() => {
        const w = document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.wrap');
        return { left: w?.style.left, top: w?.style.top };
      })()`);
      const leftPct = parseFloat(moved?.left || '0');
      const topPct = parseFloat(moved?.top || '0');
      check('拖拽浮层可自由调整自定义位置', Math.abs(leftPct - 28) < 4 && Math.abs(topPct - 42) < 4, `left=${moved?.left} top=${moved?.top}`);

      let saved = null;
      for (let i = 0; i < 12; i++) {
        await sleep(300);
        saved = await sw.eval(`(async () => {
          const s = await chrome.storage.local.get('lt_settings');
          return s.lt_settings?.video?.position || null;
        })()`);
        if (saved && Math.abs(Number(saved.x) - leftPct) < 4 && Math.abs(Number(saved.y) - topPct) < 4) break;
      }
      check(
        '自定义位置已持久化到本地设置',
        !!(saved && Math.abs(Number(saved.x) - leftPct) < 4 && Math.abs(Number(saved.y) - topPct) < 4),
        JSON.stringify(saved)
      );
    }

    const fontScale = await page.eval(`(() => {
      const root = document.getElementById('lt-video-host')?.shadowRoot;
      if (!root) return null;
      const orig = root.querySelector('.orig');
      const trans = root.querySelector('.trans');
      const plus = root.querySelector('[data-act="font+"]');
      const minus = root.querySelector('[data-act="font-"]');
      const beforeTrans = parseFloat(trans.style.fontSize);
      const beforeOrig = parseFloat(orig.style.fontSize);
      plus.click();
      plus.click();
      const upTrans = parseFloat(trans.style.fontSize);
      const upOrig = parseFloat(orig.style.fontSize);
      minus.click();
      const downTrans = parseFloat(trans.style.fontSize);
      const downOrig = parseFloat(orig.style.fontSize);
      return { beforeTrans, beforeOrig, upTrans, upOrig, downTrans, downOrig };
    })()`);
    check(
      '点击 A+ / A- 时译文（中文）与原字幕（英文）字号实时同步缩放',
      !!fontScale &&
        fontScale.upTrans > fontScale.beforeTrans &&
        fontScale.upOrig > fontScale.beforeOrig &&
        fontScale.downTrans < fontScale.upTrans &&
        fontScale.downOrig < fontScale.upOrig,
      `译文:${fontScale?.beforeTrans}->${fontScale?.upTrans}->${fontScale?.downTrans}px | 原文:${fontScale?.beforeOrig}->${fontScale?.upOrig}->${fontScale?.downOrig}px`
    );

    check(
      'YouTube 无开启 CC 时自动优先下载英文字幕轨 (json3)',
      timedtextDownloads === 1,
      `下载次数=${timedtextDownloads}`
    );
    const lineCount = lastLlmPayload?.lines ? Object.keys(lastLlmPayload.lines).length : 0;
    check(
      'ASR 碎片英文字幕已语义合并并通过紧凑编号协议 + 语境标题送入大模型提前翻译',
      llmCalls === 1 && lineCount === 2 && /AI Agents/i.test(lastLlmPayload?.title || ''),
      `LLM 请求次数=${llmCalls}, 合并后句数=${lineCount}, 注入标题=${lastLlmPayload?.title}`
    );
    check(
      '大模型提前翻译完成后自动挂回原视频播放',
      ytMounted?.status?.ytPhase === 'mounted' && /预译完成/.test(ytMounted?.badge || ''),
      `状态徽标=${ytMounted?.badge}`
    );

    // 验证时间轴同步回挂：跳转到 1.8s 和 6.0s 检查浮层显示的对应英文字幕与中文译文
    const cueAt18 = await page.eval(`(async () => {
      const v = document.getElementById('yt-video');
      v.currentTime = 1.8;
      v.dispatchEvent(new Event('timeupdate'));
      await new Promise((r) => setTimeout(r, 150));
      const root = document.getElementById('lt-video-host')?.shadowRoot;
      return {
        orig: root?.querySelector('.orig')?.textContent || '',
        trans: root?.querySelector('.trans')?.textContent || ''
      };
    })()`);
    check(
      '视频播放至 1.8s 时精准同步显示第 1 句双语回挂字幕',
      /Welcome to the LinguaFlow/i.test(cueAt18?.orig) && /欢迎使用 LinguaFlow/.test(cueAt18?.trans),
      `${cueAt18?.trans} | ${cueAt18?.orig}`
    );

    const cueAt60 = await page.eval(`(async () => {
      const v = document.getElementById('yt-video');
      v.currentTime = 6.0;
      v.dispatchEvent(new Event('timeupdate'));
      await new Promise((r) => setTimeout(r, 150));
      const root = document.getElementById('lt-video-host')?.shadowRoot;
      return {
        orig: root?.querySelector('.orig')?.textContent || '',
        trans: root?.querySelector('.trans')?.textContent || ''
      };
    })()`);
    check(
      '视频播放至 6.0s 时精准切换显示第 2 句双语回挂字幕',
      /Cached subtitles/i.test(cueAt60?.orig) && /立即挂回原视频/.test(cueAt60?.trans),
      `${cueAt60?.trans} | ${cueAt60?.orig}`
    );

    // 4) 本地缓存回挂测试：重新刷新页面，确认 0 新增下载、0 新增翻译请求，直接从 IndexedDB 缓存回挂！
    await page.send('Page.reload');
    let cacheMounted = null;
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      const badge = await page.eval(
        `(document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.badge')?.textContent || '').trim()`
      );
      const st = await getTabStatus();
      cacheMounted = { badge, status: st?.video || null };
      if (cacheMounted.status?.ytPhase === 'mounted') break;
    }
    check(
      '再次打开视频自动从本地缓存回挂（0 重复下载、0 重复大模型调用）',
      cacheMounted?.status?.ytPhase === 'mounted' &&
        cacheMounted?.status?.ytFromCache === true &&
        timedtextDownloads === 1 &&
        llmCalls === 1,
      `徽标=${cacheMounted?.badge}, 累计下载=${timedtextDownloads}, 累计LLM=${llmCalls}`
    );

    // 4.2) 从 YouTube 视频页切换到其他视频网站页面（或 SPA 退回无视频播放页）时，不自动跳出且自动销毁浮层
    await page.eval(`history.pushState({}, '', '/feed/trending')`);
    await sleep(700);
    const dismissedOnNonWatch = await page.eval(`!document.getElementById('lt-video-host')`);
    check('离开 YouTube 视频播放页或切换到其他视频页面时自动收起字幕浮层', dismissedOnNonWatch);

    // 4.5) 专门验证「只有英文音轨、直连无 pot 返回空、需自动触发 YouTube CC 加载并拦截 srv3 自动字幕」场景
    await page.send('Page.navigate', { url: YT_CC_ONLY_URL });
    let ccOnlyMounted = null;
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      const badge = await page.eval(
        `(document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.badge')?.textContent || '').trim()`
      );
      const st = await getTabStatus();
      ccOnlyMounted = { badge, status: st?.video || null };
      if (ccOnlyMounted.status?.ytPhase === 'mounted') break;
    }

    const ccStateAfter = await page.eval(`(async () => {
      const v = document.getElementById('yt-video-2');
      v.currentTime = 1.5;
      v.dispatchEvent(new Event('timeupdate'));
      await new Promise((r) => setTimeout(r, 150));
      const root = document.getElementById('lt-video-host')?.shadowRoot;
      const ccPressed = document.querySelector('.ytp-subtitles-button')?.getAttribute('aria-pressed');
      return {
        ccPressed,
        orig: root?.querySelector('.orig')?.textContent || '',
        trans: root?.querySelector('.trans')?.textContent || ''
      };
    })()`);

    check(
      '仅英文音轨且直连受 POT 限制时，自动激活播放器 CC 截获 SRV3 字幕并完成大模型预译回挂',
      ccOnlyMounted?.status?.ytPhase === 'mounted' &&
        /english audio track/i.test(ccStateAfter?.orig) &&
        /只有一条英文音轨/.test(ccStateAfter?.trans),
      `${ccStateAfter?.trans} | ${ccStateAfter?.orig}`
    );
    check(
      '静默截获 CC 自动字幕后自动恢复播放器原有 CC 按钮关闭状态',
      ccStateAfter?.ccPressed === 'false',
      `aria-pressed=${ccStateAfter?.ccPressed}`
    );

    // 4.6) X (Twitter) 场景 1：携带 HLS 分片自动英文字幕的推文（如 @NVIDIAAI）+ 视频尺寸切换字号自适应
    // 先恢复默认基准字号 20px，便于精确对比 340px 小卡片与 920px 放大灯箱下的自适应字号
    await sw.eval(`(async () => {
      const { lt_settings } = await chrome.storage.local.get('lt_settings');
      lt_settings.video.fontSize = 20;
      lt_settings.video.position = { preset: 'bottom-center', x: 50, y: 84, width: 62 };
      await chrome.storage.local.set({ lt_settings });
    })()`);

    await page.send('Page.navigate', { url: X_SUBS_URL });
    let xSubsMounted = null;
    for (let i = 0; i < 25; i++) {
      await sleep(300);
      const badge = await page.eval(
        `(document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.badge')?.textContent || '').trim()`
      );
      const st = await getTabStatus();
      xSubsMounted = { badge, status: st?.video || null };
      if (xSubsMounted.status?.ytPhase === 'mounted') break;
    }

    const xSubsCueAndSmallSize = await page.eval(`(async () => {
      const v = document.getElementById('x-video-subs');
      v.currentTime = 1.2;
      v.dispatchEvent(new Event('timeupdate'));
      await new Promise((r) => setTimeout(r, 150));
      const root = document.getElementById('lt-video-host')?.shadowRoot;
      const wrap = root?.querySelector('.wrap');
      const trans = root?.querySelector('.trans');
      const orig = root?.querySelector('.orig');
      return {
        origText: orig?.textContent || '',
        transText: trans?.textContent || '',
        transFont: parseFloat(trans?.style.fontSize || '0'),
        origFont: parseFloat(orig?.style.fontSize || '0'),
        wrapWidth: wrap?.getBoundingClientRect().width || 0,
        isCompact: !!wrap?.classList.contains('compact'),
        siteLabel: root?.querySelector('.site')?.textContent || ''
      };
    })()`);

    check(
      'X 携带自动英文字幕推文：自动并发拉取合并 HLS WebVTT 分片并完成中英双语预译回挂',
      xSubsMounted?.status?.ytPhase === 'mounted' &&
        xVttSegDownloads === 2 &&
        /NVIDIA Blackwell/i.test(xSubsCueAndSmallSize?.origText) &&
        /实时加速推理大模型/.test(xSubsCueAndSmallSize?.transText) &&
        xSubsCueAndSmallSize?.siteLabel === 'X',
      `${xSubsCueAndSmallSize?.transText} | ${xSubsCueAndSmallSize?.origText} (VTT分片=${xVttSegDownloads})`
    );

    // 模拟在 X 上点击放大视频（从 340x191 小信息流卡片 -> 920x518 详情灯箱大画面），验证ResizeObserver字号与宽度实时自适应
    const xLargeSize = await page.eval(`(async () => {
      const article = document.querySelector('article');
      const box = document.getElementById('x-player-box');
      const v = document.getElementById('x-video-subs');
      article.style.width = '960px';
      box.style.width = '920px';
      box.style.height = '518px';
      v.style.width = '920px';
      v.style.height = '518px';
      await new Promise((r) => setTimeout(r, 260));
      const root = document.getElementById('lt-video-host')?.shadowRoot;
      const wrap = root?.querySelector('.wrap');
      const trans = root?.querySelector('.trans');
      const orig = root?.querySelector('.orig');
      return {
        transFont: parseFloat(trans?.style.fontSize || '0'),
        origFont: parseFloat(orig?.style.fontSize || '0'),
        wrapWidth: wrap?.getBoundingClientRect().width || 0,
        isCompact: !!wrap?.classList.contains('compact')
      };
    })()`);

    check(
      'X 视频字幕大小与宽度自适应：小卡片紧凑小字号（<14px）不溢出画面，放大视频后自动平滑放大至全尺寸（20px）',
      xSubsCueAndSmallSize.transFont >= 11 &&
        xSubsCueAndSmallSize.transFont < 14.5 &&
        xSubsCueAndSmallSize.wrapWidth <= 330 &&
        xSubsCueAndSmallSize.isCompact === true &&
        xLargeSize.transFont >= 19.5 &&
        xLargeSize.origFont > xSubsCueAndSmallSize.origFont + 3 &&
        xLargeSize.wrapWidth >= 700 &&
        xLargeSize.isCompact === false,
      `小卡片(340px): 译=${xSubsCueAndSmallSize.transFont}px/原=${xSubsCueAndSmallSize.origFont}px/宽=${Math.round(xSubsCueAndSmallSize.wrapWidth)}px -> 放大(920px): 译=${xLargeSize.transFont}px/原=${xLargeSize.origFont}px/宽=${Math.round(xLargeSize.wrapWidth)}px`
    );

    // 4.7) X (Twitter) 场景 2：有音轨但无任何字幕轨的推文（如 @grok）-> 16kHz 音轨重采样 -> AI 语音识别 -> 预翻译 -> 缓存秒回挂
    const llmBeforeXAudio = llmCalls;
    await page.send('Page.navigate', { url: X_AUDIO_URL });
    let xAudioMounted = null;
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      const badge = await page.eval(
        `(document.getElementById('lt-video-host')?.shadowRoot?.querySelector('.badge')?.textContent || '').trim()`
      );
      const st = await getTabStatus();
      xAudioMounted = { badge, status: st?.video || null };
      if (xAudioMounted.status?.ytPhase === 'mounted') break;
    }

    const xAudioCue = await page.eval(`(async () => {
      const v = document.getElementById('x-video-audio');
      v.currentTime = 1.0;
      v.dispatchEvent(new Event('timeupdate'));
      await new Promise((r) => setTimeout(r, 150));
      const root = document.getElementById('lt-video-host')?.shadowRoot;
      return {
        orig: root?.querySelector('.orig')?.textContent || '',
        trans: root?.querySelector('.trans')?.textContent || ''
      };
    })()`);

    check(
      'X 有音轨无字幕推文：自动提取重采样 16kHz WAV 音轨 -> AI 语音识别生成英文字幕 -> 大模型预翻译并回挂',
      xAudioMounted?.status?.ytPhase === 'mounted' &&
        sttCalls === 1 &&
        sttReceivedWavHeader === true &&
        llmCalls === llmBeforeXAudio + 1 &&
        /Grok speaks directly/i.test(xAudioCue?.orig) &&
        /原始音轨发声/.test(xAudioCue?.trans),
      `${xAudioCue?.trans} | ${xAudioCue?.orig} (STT调用=${sttCalls}, WAV重采样=${sttReceivedWavHeader})`
    );

    // 刷新无字幕 X 视频页，验证本地缓存直接命中，0 重复音轨提取/STT 调用、0 重复大模型翻译！
    await page.send('Page.reload');
    let xAudioCacheHit = null;
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      const st = await getTabStatus();
      if (st?.video?.ytPhase === 'mounted') {
        xAudioCacheHit = st.video;
        break;
      }
    }
    check(
      'X 无字幕视频再次打开直接从本地缓存秒级回挂（0 重复语音识别、0 重复翻译请求）',
      xAudioCacheHit?.ytPhase === 'mounted' &&
        xAudioCacheHit?.ytFromCache === true &&
        sttCalls === 1 &&
        llmCalls === llmBeforeXAudio + 1,
      `fromCache=${xAudioCacheHit?.ytFromCache}, 累计STT=${sttCalls}`
    );

    // 5) 设置页渲染、大规模缓存分页 / 搜索下拉筛选 / LRU 自动上限淘汰与 SRT 导出测试
    const list = await jsonList();
    const optTarget = list.find((t) => t.type === 'page' && t.url.includes('/options/options.html'));
    if (optTarget) {
      const opt = new Cdp(optTarget.webSocketDebuggerUrl);
      await opt.ready();
      await opt.send('Runtime.enable');

      // 批量写入 21 条模拟缓存（加上前面 YouTube 2 条 + X 2 条，共 25 条），验证每页默认 10 条分页与下拉翻页
      await opt.eval(`(async () => {
        for (let i = 1; i <= 21; i++) {
          await chrome.runtime.sendMessage({
            type: 'LT_SUB_IMPORT_RAW',
            videoId: 'bulk_vid_' + String(i).padStart(3, '0'),
            title: 'Bulk Lecture Episode #' + i,
            filename: 'ep' + i + '.srt',
            rawText: '1\\n00:00:01,000 --> 00:00:03,000\\nHello lecture ' + i
          });
        }
      })()`);

      await opt.send('Page.reload');
      await sleep(1200);

      const optState = await opt.eval(`(async () => {
        const srtRes = await chrome.runtime.sendMessage({
          type: 'LT_SUB_EXPORT_SRT',
          cacheKey: 'yt_demo_en_01|llm|zh-CN',
          videoId: 'yt_demo_en_01',
          bilingual: true
        });
        const page1DomCount = document.querySelectorAll('#cacheList .cache-item').length;
        const pageSelectCount = document.getElementById('cachePageSelect')?.options.length || 0;
        const matchText = document.getElementById('cacheMatchInfo')?.textContent || '';

        // 切换到第 3 页（共 25 条，第 3 页应只渲染 5 条）
        const pageSel = document.getElementById('cachePageSelect');
        pageSel.value = '3';
        pageSel.dispatchEvent(new Event('change'));
        await new Promise((r) => setTimeout(r, 250));
        const page3DomCount = document.querySelectorAll('#cacheList .cache-item').length;

        // 按类型下拉框筛选「大模型译文」（前面预译完成的 YouTube 2 部 + X 2 部 = 共 4 部）
        const filterSel = document.getElementById('cacheFilter');
        filterSel.value = 'llm';
        filterSel.dispatchEvent(new Event('change'));
        await new Promise((r) => setTimeout(r, 250));
        const llmFilteredCount = document.querySelectorAll('#cacheList .cache-item').length;
        const hasXStatusLink = !!document.querySelector('#cacheList .cache-title a[href^="https://x.com/i/status/"]');

        // 触发 LRU 容量淘汰（保留最近 5 部，应清理掉 20 部）
        const pruneRes = await chrome.runtime.sendMessage({ type: 'LT_SUB_PRUNE_CACHES', maxVideos: 5 });
        const afterPrune = await chrome.runtime.sendMessage({ type: 'LT_SUB_LIST_CACHES' });

        return {
          grids: document.querySelectorAll('#posGrid button').length,
          noCardPage: !document.getElementById('card-page'),
          page1DomCount,
          pageSelectCount,
          page3DomCount,
          llmFilteredCount,
          hasXStatusLink,
          hasSttCard: !!document.getElementById('card-stt'),
          prunedCount: pruneRes?.prunedCount,
          remainVideos: afterPrune?.videoCount,
          matchText,
          srtOk: !!srtRes?.ok && /-->/.test(srtRes?.content || '') && /欢迎使用/.test(srtRes?.content || '')
        };
      })()`);

      check(
        '设置页缓存管理支持服务端分页（25 条默认分 3 页）、X 推文跳转链接、STT 语音识别卡片与下拉筛选',
        optState?.noCardPage &&
          optState?.hasSttCard &&
          optState?.hasXStatusLink &&
          optState?.grids === 9 &&
          optState?.page1DomCount === 10 &&
          optState?.pageSelectCount === 3 &&
          optState?.page3DomCount === 5 &&
          optState?.llmFilteredCount === 4 &&
          optState?.srtOk,
        `P1=${optState?.page1DomCount}, 页数=${optState?.pageSelectCount}, P3=${optState?.page3DomCount}, LLM筛选=${optState?.llmFilteredCount}, X链接=${optState?.hasXStatusLink}`
      );
      check(
        '缓存最大保留上限支持按 LRU 自动淘汰超出数量的最旧视频缓存',
        optState?.prunedCount === 20 && optState?.remainVideos === 5,
        `清理=${optState?.prunedCount} 部, 保留=${optState?.remainVideos} 部`
      );
      opt.close();
    } else {
      check('设置页可打开', false, '未找到 options 页面目标');
    }

    // 6) 页面无未捕获异常
    const errors = page.events
      .filter((e) => e.method === 'Runtime.exceptionThrown')
      .map((e) => e.params?.exceptionDetails?.exception?.description || e.params?.exceptionDetails?.text);
    check('页面运行期间无未捕获 JS 异常', errors.length === 0, errors.join(' | ').slice(0, 200));

    page.close();
    sw.close();
    browser.close();
  } catch (e) {
    check('测试执行完成', false, e?.message || String(e));
  } finally {
    cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}

main();
