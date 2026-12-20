/**
 * 字幕解析与语义断句合并
 * 支持：
 *  1) YouTube timedtext JSON3 (fmt=json3，支持词级 tOffsetMs 停顿切分)
 *  2) YouTube timedtext SRV3 / SRV1 XML (<p t="..." d="..."><s>...</s></p> 及 <text start="..." dur="...">)
 *  3) WebVTT (.vtt) 与 SubRip (.srt)
 * 并对无标点的 YouTube CC 自动生成字幕（ASR）做时间轴去重叠、连词与停顿智能断句合并，大幅提升大模型预翻译质量。
 */

const HTML_ENTITIES = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' '
};

export function decodeEntities(str) {
  return String(str || '')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] || m)
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function cleanCueText(str) {
  return decodeEntities(str)
    .replace(/<[^>]+>/g, '') // SRV3 词标签 <s>hello</s><s t="300"> world</s> 自带前导空格，直接剥除标签保留原空格
    .replace(/\u200b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanVttOrHtmlText(str) {
  return decodeEntities(str)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\u200b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ------------------------------------------------------------------ */
/* 各格式解析                                                           */
/* ------------------------------------------------------------------ */

export function parseYoutubeJson3(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const events = Array.isArray(data?.events) ? data.events : [];
  const rawCues = [];

  for (const ev of events) {
    if (!ev || !Array.isArray(ev.segs) || !ev.segs.length) continue;
    const baseStart = Math.max(0, Number(ev.tStartMs) || 0);
    const baseDur = Math.max(200, Number(ev.dDurationMs) || 2500);
    const evEnd = baseStart + baseDur;

    // 检查是否含词级时间戳（YouTube CC 自动生成字幕典型特征）
    const hasWordOffsets = ev.segs.length > 1 && ev.segs.some((s) => Number(s?.tOffsetMs) > 0);
    if (!hasWordOffsets) {
      const text = cleanCueText(ev.segs.map((s) => s?.utf8 || '').join(''));
      if (!text) continue;
      rawCues.push({ startMs: baseStart, endMs: evEnd, text });
      continue;
    }

    // 利用词级 tOffsetMs 识别同一滚动行内 > 700ms 的明显说话停顿并切分子片段
    let subText = '';
    let subStart = baseStart + (Number(ev.segs[0]?.tOffsetMs) || 0);
    let lastWordMs = subStart;

    for (let i = 0; i < ev.segs.length; i += 1) {
      const seg = ev.segs[i];
      const token = String(seg?.utf8 || '');
      if (!token) continue;
      const wordMs = baseStart + (Number(seg?.tOffsetMs) || 0);

      if (subText.trim() && wordMs - lastWordMs >= 700) {
        const cleaned = cleanCueText(subText);
        if (cleaned) {
          rawCues.push({ startMs: subStart, endMs: wordMs, text: cleaned });
        }
        subText = token;
        subStart = wordMs;
      } else {
        subText += token;
      }
      lastWordMs = wordMs;
    }

    const tail = cleanCueText(subText);
    if (tail) {
      rawCues.push({ startMs: subStart, endMs: Math.max(subStart + 300, evEnd), text: tail });
    }
  }
  return rawCues;
}

export function parseYoutubeXml(xmlText) {
  const rawCues = [];
  // 同时兼容 SRV3 (<p t="1200" d="3400"><s>...</s></p>) 与 SRV1 (<text start="1.2" dur="3.4">...</text>)
  const hasParagraphs = /<p\b[^>]*\bt=["']\d+["']/i.test(xmlText);
  const re = hasParagraphs
    ? /<p\b([^>]*)>([\s\S]*?)<\/p>/gi
    : /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;

  let m;
  while ((m = re.exec(xmlText)) !== null) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    const startMatch = /\bstart=["']([\d.]+)["']/i.exec(attrs);
    const durMatch = /\bdur=["']([\d.]+)["']/i.exec(attrs);
    const tMatch = /\bt=["'](\d+)["']/i.exec(attrs);
    const dMatch = /\bd=["'](\d+)["']/i.exec(attrs);

    let startMs = 0;
    let durMs = 2500;
    if (tMatch) {
      startMs = Number(tMatch[1]) || 0;
      if (dMatch) durMs = Number(dMatch[1]) || 2500;
    } else if (startMatch) {
      startMs = Math.round(parseFloat(startMatch[1]) * 1000);
      if (durMatch) durMs = Math.round(parseFloat(durMatch[1]) * 1000);
    }

    const text = cleanCueText(body);
    if (!text) continue;
    rawCues.push({ startMs, endMs: startMs + Math.max(200, durMs), text });
  }
  return rawCues;
}

function parseTimestampMs(ts) {
  const clean = String(ts || '').trim().replace(',', '.');
  const parts = clean.split(':');
  let h = 0;
  let m = 0;
  let s = 0;
  if (parts.length === 3) {
    h = Number(parts[0]) || 0;
    m = Number(parts[1]) || 0;
    s = parseFloat(parts[2]) || 0;
  } else if (parts.length === 2) {
    m = Number(parts[0]) || 0;
    s = parseFloat(parts[1]) || 0;
  } else {
    return NaN;
  }
  return Math.round((h * 3600 + m * 60 + s) * 1000);
}

export function parseSrtOrVtt(content) {
  const allLines = String(content || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  const rawCues = [];
  const timeRe = /((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})/;

  let i = 0;
  while (i < allLines.length) {
    const line = allLines[i].trim();
    if (!line || /^(WEBVTT|X-TIMESTAMP-MAP)\b/i.test(line)) {
      i += 1;
      continue;
    }
    if (/^(NOTE|STYLE|REGION)\b/i.test(line)) {
      i += 1;
      while (i < allLines.length && allLines[i].trim()) i += 1;
      continue;
    }

    const m = timeRe.exec(line);
    if (!m) {
      i += 1;
      continue;
    }

    const startMs = parseTimestampMs(m[1]);
    const endMs = parseTimestampMs(m[2]);
    i += 1;

    const textLines = [];
    while (i < allLines.length) {
      const cur = allLines[i].trim();
      if (!cur) {
        i += 1;
        break;
      }
      // 兼容多段 HLS WebVTT 拼接或无空行紧凑 VTT
      if (/^(WEBVTT|X-TIMESTAMP-MAP|NOTE|STYLE|REGION)\b/i.test(cur) || timeRe.test(cur)) {
        break;
      }
      // 若下一行是时间戳且当前行是纯数字序号（紧凑无空行 SRT），当前行属于下一条序号，不计入本条正文
      if (/^\d+$/.test(cur) && i + 1 < allLines.length && timeRe.test(allLines[i + 1].trim())) {
        i += 1;
        break;
      }
      textLines.push(cur);
      i += 1;
    }

    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const text = cleanVttOrHtmlText(textLines.join(' '));
    if (!text) continue;
    rawCues.push({ startMs, endMs: Math.max(startMs + 200, endMs), text });
  }
  return rawCues;
}

export function parseAnySubtitle(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{')) {
    try {
      const cues = parseYoutubeJson3(trimmed);
      if (cues.length) return cues;
    } catch {
      /* 继续尝试其他格式 */
    }
  }
  if (
    trimmed.includes('<text') ||
    trimmed.includes('<p ') ||
    trimmed.startsWith('<?xml') ||
    trimmed.includes('<transcript') ||
    trimmed.includes('<timedtext')
  ) {
    const cues = parseYoutubeXml(trimmed);
    if (cues.length) return cues;
  }
  return parseSrtOrVtt(trimmed);
}

/* ------------------------------------------------------------------ */
/* 时间轴去重修正与无标点 ASR 语义断句合并                               */
/* ------------------------------------------------------------------ */

const SENTENCE_END_RE = /[.?!…]["')\]}]*$/;
const CLAUSE_HEAD_RE = /^(because|so|but|and|however|actually|instead|although|though|while|when|if|which|where|then|now|well|first|second|finally)\b/i;
const BRACKET_NOISE_RE = /^\[[^\]]+\]$|^\([^)]+\)$|^♪.*♪$/;

export function normalizeAndMergeCues(rawCues, { isAsr = false } = {}) {
  if (!Array.isArray(rawCues) || !rawCues.length) return [];

  // 1. 按开始时间排序并去除相邻完全重复行
  const sorted = [...rawCues]
    .filter((c) => c && c.text && c.text.trim())
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const deduped = [];
  for (const c of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.text === c.text && Math.abs(c.startMs - prev.startMs) < 1500) {
      prev.endMs = Math.max(prev.endMs, c.endMs);
      continue;
    }
    if (prev && isAsr && c.text.startsWith(prev.text + ' ') && c.startMs - prev.startMs < 2500) {
      prev.text = c.text;
      prev.endMs = Math.max(prev.endMs, c.endMs);
      continue;
    }
    deduped.push({ startMs: c.startMs, endMs: c.endMs, text: c.text });
  }

  // 2. 修正双行滚动重叠时间戳（前一行还未消失下一行已出现时，裁剪前一行结束时间）
  for (let i = 0; i < deduped.length - 1; i += 1) {
    if (deduped[i].endMs > deduped[i + 1].startMs) {
      deduped[i].endMs = deduped[i + 1].startMs;
    }
  }

  const valid = deduped.filter((c) => c.endMs - c.startMs >= 40 || c.text.length > 1);
  if (!valid.length) return [];

  // 3. 语义合句（针对无标点的 YouTube CC 自动字幕做适中句长与从句引导词断句）
  const maxChars = isAsr ? 92 : 95;
  const maxDurMs = isAsr ? 6200 : 6500;
  const maxGapMs = isAsr ? 680 : 380;
  const minSentenceChars = isAsr ? 20 : 12;

  const merged = [];
  let buf = null;

  for (let i = 0; i < valid.length; i += 1) {
    const cur = valid[i];

    if (BRACKET_NOISE_RE.test(cur.text)) {
      if (buf) {
        merged.push(buf);
        buf = null;
      }
      merged.push({ ...cur });
      continue;
    }

    if (!buf) {
      buf = { startMs: cur.startMs, endMs: cur.endMs, text: cur.text };
    } else {
      const gap = cur.startMs - buf.endMs;
      const combinedLen = buf.text.length + 1 + cur.text.length;
      const combinedDur = cur.endMs - buf.startMs;
      const bufDur = buf.endMs - buf.startMs;

      // 无标点 ASR 字幕在累积足够长度后，遇到从句引导词/转折词优雅切句
      const naturalClauseBreak =
        isAsr &&
        buf.text.length >= 46 &&
        bufDur >= 2600 &&
        CLAUSE_HEAD_RE.test(cur.text);

      const shouldFlushBefore =
        gap > maxGapMs ||
        combinedLen > maxChars ||
        combinedDur > maxDurMs ||
        naturalClauseBreak ||
        (SENTENCE_END_RE.test(buf.text) && buf.text.length >= minSentenceChars);

      if (shouldFlushBefore) {
        merged.push(buf);
        buf = { startMs: cur.startMs, endMs: cur.endMs, text: cur.text };
      } else {
        buf.text = `${buf.text} ${cur.text}`.replace(/\s+/g, ' ').trim();
        buf.endMs = Math.max(buf.endMs, cur.endMs);
      }
    }
  }
  if (buf) merged.push(buf);

  return merged.map((c, idx) => ({
    id: idx,
    startMs: c.startMs,
    endMs: Math.max(c.startMs + 400, c.endMs),
    text: c.text
  }));
}
