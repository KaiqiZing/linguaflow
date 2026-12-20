# LinguaFlow · AI Video Subtitle Pre-Translator & Bilingual Overlay

[简体中文](./README.zh-CN.md) | **English**

![Manifest V3](https://img.shields.io/badge/Chrome_Extension-Manifest_V3-2563eb)
![Zero Dependencies](https://img.shields.io/badge/Build-Zero_Dependencies-059669)
![Built with Antigravity](https://img.shields.io/badge/Built_with-Google_Antigravity-6d28d9)
![Powered by Gemini 4](https://img.shields.io/badge/Model-Gemini_4-1d4ed8)
![E2E Tests](https://img.shields.io/badge/Chrome_CDP_Tests-25%2F25_Passing-10b981)

**LinguaFlow** is a zero-dependency, zero-build Chrome Manifest V3 extension dedicated exclusively to watching English-audio **YouTube** and **X (Twitter)** videos in your native language (it never injects or pops up overlays on other video websites). It prioritizes **downloading or intercepting full English subtitle tracks (or automatically transcribing raw audio tracks via AI Speech-to-Text when no captions exist) → pre-translating the entire video concurrently with LLM APIs or Google Translate → persisting both source and translated tracks in local IndexedDB cache → automatically mounting bilingual subtitles back onto the `<video>` timeline**, complete with platform-adaptive sizing on X, customizable floating overlay positioning, and synchronized bilingual typography.

---

## Table of Contents

- [1. Features (What LinguaFlow Does)](#1-features-what-linguaflow-does)
- [2. System Layered Architecture](#2-system-layered-architecture)
- [3. Quick Start (Installation, Usage & Configuration)](#3-quick-start-installation-usage--configuration)
- [4. Built With AI Tooling & Models (Antigravity & Gemini 4)](#4-built-with-ai-tooling--models-antigravity--gemini-4)
- [5. Project Structure](#5-project-structure)
- [6. Automated E2E Testing & Deployment](#6-automated-e2e-testing--deployment)
- [7. Privacy & Permissions](#7-privacy--permissions)
- [8. FAQ & Troubleshooting](#8-faq--troubleshooting)

---

## 1. Features (What LinguaFlow Does)

### 1.1 Priority English Subtitle Acquisition, Audio Transcription & Full-Track Pre-Translation (YouTube & X)
- **YouTube Priority Track Download & POT Bypass**: Without requiring you to manually enable the YouTube player's CC button, LinguaFlow probes available tracks (**Manual English > Auto-generated ASR > Translatable Tracks**). For audio-only YouTube videos protected by `pot` (Proof-of-Origin Token), an early `document_start` hook silently activates the player's `captions` module (`includeAsr: true`) to intercept the authenticated `json3` / `srv3` CC stream and restores the CC button state immediately.
- **X (Twitter) HLS WebVTT Subtitle Extraction & AI Audio Transcription**:
  - **Tweets with Auto-English Captions**: Intercepts X GraphQL metadata (`TweetResultByRestId` / `TweetDetail` / `media_entities2`) and `video.twimg.com` HLS Master `.m3u8` manifests, concurrently downloads and merges all `#EXT-X-MEDIA:TYPE=SUBTITLES` `.vtt` segments, and hides native `video::cue` captions to prevent double subtitles.
  - **Tweets with Audio Only (No Captions)**: Automatically downloads the HLS `#EXT-X-MEDIA:TYPE=AUDIO` pure audio stream or lowest-bitrate MP4 (including `unified_card` video tweets), resamples it locally in-browser via `OfflineAudioContext` into lightweight `16kHz` mono WAV slices, and transcribes timestamped English subtitles—either **out-of-the-box with zero API key via the built-in MV3 Offscreen WebAssembly Whisper engine (`Xenova/whisper-tiny.en`)** (which also auto-fallbacks when your configured LLM is text-only, such as DeepSeek / Qwen) or via cloud OpenAI Whisper (`/audio/transcriptions`), multimodal `/chat/completions` (`input_audio`), and Gemini `generateContent`—before pre-translating and caching.
- **Smart Clause Segmentation for Unpunctuated ASR**: Raw YouTube auto-captions often lack punctuation and arrive in overlapping two-line rolling windows. LinguaFlow trims overlapping timestamps and uses word-level pause detection (`tOffsetMs` ≥ 700ms) alongside natural English clause markers (`because`, `so`, `but`, `when`, `which`, etc.) to merge fragments into clean, coherent sentences before translation.
- **Full-Track Timeline Mount**: Once pre-translation finishes, subtitles are mounted directly onto the `<video>` timeline via $O(\log N)$ binary search on `currentTime`, while hiding YouTube's native CC container to prevent overlapping text.
- **Local `.srt`/`.vtt` Import & Live CC Fallback**: When a video has no server-side captions at all, you can import a local `.srt` or `.vtt` file directly from the overlay for pre-translation and caching, or switch to live CC DOM translation for livestreams.

### 1.2 Local Persistent Caching & Instant Replay Mount
- **Dual-Store IndexedDB Persistence**: Both downloaded English tracks (`raw_subtitles`) and translated tracks (`translated_subtitles`) are stored permanently in the extension's **IndexedDB** (`linguaflow_subtitle_db`), surviving Service Worker hibernation, tab reloads, and browser restarts.
- **Zero-Network Instant Mount**: Reopening or navigating back to a cached YouTube video triggers **0 subtitle downloads and 0 translation API calls**—bilingual subtitles mount onto the video timeline instantaneously from local cache.
- **Scalable Search, Pagination & LRU Retention Cap**: Built for `100+ to 1,000+` cached videos with an in-memory summary index and server-sliced pagination (instant search by title/`videoId`/model, engine & status filter dropdowns, multi-key sorting, page-size & direct page-jump dropdowns, plus an optional `100 – 3,000` video LRU auto-eviction cap), alongside one-click **bilingual `.srt` subtitle export**.

### 1.3 Dual Translation Engines (LLM APIs & Google Translate)
- **Out-of-the-Box or Custom LLM**: Use the built-in free **Google Translate** engine with zero configuration, or connect any OpenAI-compatible `/chat/completions` **LLM API** (OpenAI, Gemini, DeepSeek, Moonshot, Qwen, GLM, local Ollama / vLLM, etc.).
- **Bidirectional Sliding Context + Multi-Worker Concurrency**: To preserve full-video narrative coherence while maximizing speed, every batch automatically carries the **video title (global topic anchor) + 3 preceding English lines + 2 following English lines** as a bidirectional context window. Combined with a configurable **3-way concurrent worker pool (up to 6)** and a compact key-indexed JSON protocol (`{"0":"...","1":"..."}`), full-video pre-translation runs ~3× faster with zero timeline drift and automatic missing-line patching.

### 1.4 Customizable Overlay Positioning & Synchronized Bilingual Sizing
- **Flexible Positioning**: Drag the top handle freely (with automatic edge-aware anchor flipping), nudge with keyboard arrow keys when focused, pick from a **9-grid preset** in Popup/Options, or fine-tune X/Y percentages (4%–96%) with position locking.
- **Dual Coordinate Systems**: Anchor the overlay either **relative to the browser viewport** (default) or **relative to the `<video>` player frame** (automatically tracking theater mode and window resizing).
- **Synchronized Bilingual Font Scaling & X Adaptive Sizing**: Clicking `A+` / `A-` on the overlay or dragging the font slider (12px–48px) scales both **translated subtitles and original English subtitles simultaneously in a `1 : 0.75` golden ratio**. While YouTube retains your baseline font size, **X (Twitter) videos dynamically adapt font size, compact padding, and player-relative width** via `ResizeObserver` as video dimensions change across timeline cards, expanded lightboxes, and fullscreen.

### 1.5 Strictly Scoped to YouTube & X · Zero Distraction Elsewhere
- LinguaFlow activates **exclusively on YouTube and X (`x.com` / `twitter.com`) video playback**. Switching to any other video website will never trigger or pop up subtitle overlays.

### UI Preview

| Toolbar Popup | Options & Pre-Translation Tuning |
| :---: | :---: |
| <img src="./docs/preview-popup.png" width="320" alt="LinguaFlow Popup Preview" /> | <img src="./docs/preview-options.png" width="540" alt="LinguaFlow Options Preview" /> |

---

## 2. System Layered Architecture

### Chrome MV3 Three-Tier Isolated Architecture

```mermaid
flowchart LR
    subgraph Page["Web Page Layer"]
        Hook["yt-main-hook.js & x-main-hook.js\n(MAIN World · document_start)\nYT TimedText / X HLS VTT & 16kHz Audio Extractor"]
        subgraph CS["Content Scripts (ISOLATED World)"]
            Base["base.js\nSettings Sync & Shadow DOM Host"]
            Video["video.js\nTimeline Sync / X Adaptive Sizing / Bilingual UI"]
            Boot["boot.js\nShortcuts & Command Entry"]
        end
    end

    subgraph BG["Extension Background Layer"]
        SW["service-worker.js\nTask Orchestrator / Worker Pool / Router"]
        Parser["subtitle-parser.js\nJSON3/SRV3/VTT/SRT Parser & ASR Merger"]
        STT["transcriber.js\nWhisper & Multimodal AI Speech-to-Text"]
        Trans["translator.js\nSliding-Context LLM & Google Engines"]
        Cache["subtitle-cache.js\nIndexedDB Dual-Store & SRT Exporter"]
        Def["defaults.js\nDefault Settings & Deep Merge"]
    end

    subgraph UI["Extension UI Layer"]
        Popup["popup.*\nEngine Switch / 9-Grid / Retranslate & Export"]
        Options["options.*\nAPI Auth / Concurrency / Sliders / Cache Manager"]
    end

    Hook <-->|"scripting.executeScript"| SW
    Video <-->|"chrome.runtime Messages / Progress"| SW
    Popup <-->|"Status & Control"| Boot
    Popup <--> SW
    Options <--> SW
    SW --> Parser
    SW --> STT
    SW --> Trans
    SW --> Cache
    SW --> Def
```

---

## 3. Quick Start (Installation, Usage & Configuration)

### 3.1 Installation

#### Option A: Load Unpacked Directly from Source
1. Open `chrome://extensions` in Google Chrome (version 111+).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select this repository's root folder (`linguaflow`, where `manifest.json` resides).

#### Option B: Local Deployment & Store Zip Packaging Script (Windows PowerShell 7)
```powershell
pwsh -ExecutionPolicy Bypass -File tools\deploy-local.ps1 -Zip -Open
```
This copies runtime files cleanly to `%LOCALAPPDATA%\LinguaFlow\extension` and generates a Chrome Web Store-ready archive under `%LOCALAPPDATA%\LinguaFlow\dist\linguaflow-1.0.0.zip`.

### 3.2 How to Use

1. **YouTube Videos**: Open any English YouTube video. The LinguaFlow overlay appears automatically, downloads or intercepts the English track, pre-translates the full video with a live progress bar, caches it locally, and mounts it onto the player timeline. On subsequent visits, cached subtitles mount instantly.
2. **Overlay Quick Controls**: Use the top bar on the subtitle card to **Retranslate** (`重译`), **Import `.srt/.vtt`** (`导入`), toggle **Center/Left Alignment**, scale bilingual font size (`A-` / `A+`), **Lock/Unlock** dragging (`🔓` / `🔒`), or close (`✕`).
3. **Keyboard Shortcut**: Press `Alt + V` (or use the right-click context menu) to toggle video subtitle translation on or off at any time.

### 3.3 Core Configuration Guide

Open the extension popup and click **Advanced Settings & Cache** (`高级设置与缓存`) to configure:

#### (1) Translation Engines
- **Google Translate (Default)**: Works immediately without an API key when `translate.googleapis.com` is reachable.
- **LLM API (Recommended for Best Context & Nuance)**: Supports any OpenAI-compatible `POST {baseUrl}/chat/completions` endpoint. Enter your Base URL, API Key, and Model Name, then click **Authorize Domain & Test Connection**:

| Provider | Base URL Example | Recommended Fast Model |
| :--- | :--- | :--- |
| **Google Gemini (OpenAI Compat)** | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.5-flash` |
| **OpenAI** | `https://api.openai.com/v1` | `gpt-4o-mini` |
| **DeepSeek** | `https://api.deepseek.com/v1` | `deepseek-chat` |
| **Qwen (DashScope)** | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` / `qwen-turbo` |
| **Moonshot (Kimi)** | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| **Zhipu GLM** | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-flash` |
| **Local Ollama / vLLM** | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` |

> **Speed Tip**: Choose fast **non-reasoning / non-thinking** models for video subtitle pre-translation, and set Translation Style to **Subtitle (Conversational)** or **Natural**.

#### (2) Key Tuning Parameters

| Parameter | Default | Range | Description & Recommendation |
| :--- | :---: | :---: | :--- |
| **YouTube Pre-Download & Pre-Translate** | `On` | On / Off | Master toggle for full-track download, caching, and timeline mount |
| **Prefer Manual English over ASR** | `On` | On / Off | Prioritizes human captions and falls back to CC auto-generated ASR |
| **Auto-Hide Native YouTube CC** | `On` | On / Off | Hides YouTube's built-in caption container once translated cues mount |
| **LLM Batch Size** | `25` | `6 – 50` | Cues per LLM request. **`25 – 35`** reduces round-trips while keeping strong paragraph continuity |
| **Pre-Translation Concurrency** | `3` | `1 – 6` | Parallel batch workers with bidirectional sliding context. Increase to **`4 – 5`** if your API rate limit allows |
| **Position Anchor Reference** | `Viewport` | Viewport / Player | `Player` keeps subtitles anchored inside the `<video>` box across theater mode and window resizes |
| **Bilingual Font Size** | `20px` | `12 – 48px` | Sets translated text size while scaling original English text proportionally at `0.75×` |

---

## 4. Built With AI Tooling & Models (Antigravity & Gemini 4)

LinguaFlow was architected, refined, and verified end-to-end using modern agentic AI development tooling:

- **Agentic Development Platform**: [**Google Antigravity**](https://idx.google.com/) — Used for full-codebase reasoning, multi-step architectural refactoring, automated terminal workflows, and live Chrome CDP verification.
- **Foundation Models**: **Gemini 4** family of models — Powered the end-to-end technical design and implementation, including:
  - Designing the MV3 three-tier architecture and IndexedDB dual-store subtitle caching system;
  - Solving YouTube's `pot` (Proof-of-Origin Token) restriction for audio-only videos via `document_start` MAIN-world network interception and silent CC activation;
  - Implementing word-offset pause detection and clause-aware sentence merging for unpunctuated ASR streams;
  - Engineering the bidirectional sliding-context concurrent pre-translation pipeline and 20-check real Chrome E2E smoke test suite.

---

## 5. Project Structure

```text
linguaflow/
├── manifest.json                 # Chrome Extension Manifest V3 definition
├── background/
│   └── service-worker.js         # Message router, 3-tier track acquisition & concurrent worker pool
├── lib/
│   ├── defaults.js               # Default settings, 9-grid presets, language list & storage helpers
│   ├── subtitle-cache.js         # IndexedDB persistence (raw + translated stores) & bilingual SRT export
│   ├── subtitle-parser.js        # JSON3 / SRV3 / SRV1 / VTT / SRT parser & ASR semantic merger
│   ├── transcriber.js            # Whisper & multimodal LLM Speech-to-Text for captionless videos
│   └── translator.js             # Google Translate & sliding-context OpenAI-compatible LLM batch engine
├── content/
│   ├── yt-main-hook.js           # YouTube MAIN-world timedtext sniffer & silent player CC controller
│   ├── x-main-hook.js            # X (Twitter) MAIN-world HLS VTT extractor & 16kHz WAV audio resampler
│   ├── base.js                   # Content script foundation, settings sync & Constructable Shadow DOM
│   ├── video.js                  # Binary-search timeline mount, X adaptive sizing & bilingual scaling
│   └── boot.js                   # Keyboard shortcut (Alt+V), context menu & popup message entry
├── popup/                        # Toolbar popup UI (engine switch, cache status, 9-grid, SRT export)
├── options/                      # Options page (LLM/STT auth, concurrency tuning, cache manager)
├── offscreen/                    # MV3 Offscreen Document running built-in local WASM SIMD Whisper
├── assets/icons/                 # Extension icons (16 / 48 / 128 PNG)
└── tools/
    ├── deploy-local.ps1          # Local unpacked sync & Chrome Web Store zip builder
    ├── make_icons.py             # Pure-Python supersampled icon generator
    └── smoke-test.mjs            # 25-assertion real Chrome + CDP end-to-end test suite
```

---

## 6. Automated E2E Testing & Deployment

Run the automated end-to-end test suite against a real headless Chrome instance via CDP (`Extensions.loadUnpacked`):

```powershell
# Test the source workspace
node tools/smoke-test.mjs

# Test the locally deployed extension directory
$env:LF_EXT_PATH="$env:LOCALAPPDATA\LinguaFlow\extension"; node tools/smoke-test.mjs
```

All **25/25 assertions** are verified automatically, covering extension loading, Google translation, drag positioning & persistence, instant `A+`/`A-` synchronized bilingual font scaling, YouTube `json3` download, ASR merging, POT-protected `srv3` CC interception, X HLS WebVTT multi-segment merging, X captionless 16kHz WAV audio extraction + AI STT transcription, X dynamic video-size typography scaling, zero-network IndexedDB cache replay, pagination/LRU pruning, SRT export, and zero uncaught runtime exceptions.

---

## 7. Privacy & Permissions

- **Zero Telemetry & No Remote Code**: LinguaFlow collects no analytics or browsing history. Subtitle text is sent exclusively from your browser to your selected translation provider (`translate.googleapis.com` or your configured LLM Base URL).
- **Local-Only Keys & Subtitle Cache**:
  - Your LLM API Key is stored **only in your local browser profile's `chrome.storage.local`**. No API keys are hardcoded or bundled anywhere in the repository or distribution zip.
  - Downloaded English captions and translated tracks reside locally in `IndexedDB` and can be exported or cleared anytime from **Options → Local Subtitle Cache Management**.
- **On-Demand Host Permissions**: Custom LLM API origins are requested dynamically at runtime via `optional_host_permissions` only when you click **Authorize Domain & Test Connection**.

---

## 8. FAQ & Troubleshooting

1. **Google Translate fails to connect in restricted networks**: Switch the translation engine to **LLM API** in Options and configure a directly reachable OpenAI-compatible provider (e.g., DeepSeek, Qwen, GLM, Moonshot, or local Ollama).
2. **Overlay visibility in fullscreen mode**: Always enter fullscreen using the **video player's built-in fullscreen button** (LinguaFlow automatically moves its Shadow DOM host inside `document.fullscreenElement`). Native `<video>` element fullscreen triggered by double-clicking raw `<video>` tags does not allow custom DOM overlays in Chromium.
3. **Re-translating a cached video with a new model or style**: Click **Retranslate** (`重译`) on the video overlay bar (or in the toolbar popup) to re-run pre-translation from the cached English track and overwrite the local translation cache.
