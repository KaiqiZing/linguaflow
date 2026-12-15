# LinguaFlow · AI Video Subtitle Pre-Translator & Bilingual Overlay

[简体中文](./README.zh-CN.md) | **English**

![Manifest V3](https://img.shields.io/badge/Chrome_Extension-Manifest_V3-2563eb)
![Zero Dependencies](https://img.shields.io/badge/Build-Zero_Dependencies-059669)
![Built with Antigravity](https://img.shields.io/badge/Built_with-Google_Antigravity-6d28d9)
![Powered by Gemini 4](https://img.shields.io/badge/Model-Gemini_4-1d4ed8)
![E2E Tests](https://img.shields.io/badge/Chrome_CDP_Tests-20%2F20_Passing-10b981)

**LinguaFlow** is a zero-dependency, zero-build Chrome Manifest V3 extension engineered for watching English-audio **YouTube** videos and global streaming platforms in your native language. It prioritizes **downloading or intercepting full English subtitle tracks → pre-translating the entire video concurrently with LLM APIs or Google Translate → persisting both source and translated tracks in local IndexedDB cache → automatically mounting bilingual subtitles back onto the `<video>` timeline**, complete with customizable floating overlay positioning and synchronized bilingual typography.

---

## Table of Contents

- [1. Features (What LinguaFlow Does)](#1-features-what-linguaflow-does)
- [2. System Layered Architecture & Workflow](#2-system-layered-architecture--workflow)
- [3. Quick Start (Installation, Usage & Configuration)](#3-quick-start-installation-usage--configuration)
- [4. Built With AI Tooling & Models (Antigravity & Gemini 4)](#4-built-with-ai-tooling--models-antigravity--gemini-4)
- [5. Project Structure](#5-project-structure)
- [6. Automated E2E Testing & Deployment](#6-automated-e2e-testing--deployment)
- [7. Privacy & Permissions](#7-privacy--permissions)
- [8. FAQ & Troubleshooting](#8-faq--troubleshooting)

---

## 1. Features (What LinguaFlow Does)

### 1.1 Priority English Subtitle Acquisition & Full-Track Pre-Translation on YouTube
- **Automatic English Track Download**: Without requiring you to manually enable the YouTube player's CC button, LinguaFlow automatically probes available tracks with strict priority: **Manual English Captions > Auto-generated English ASR (`a.en` / `en-orig`) > Translatable Tracks**.
- **Seamless Capture for Audio-Only Videos (POT Bypass)**: Many YouTube videos only have an English audio track and no manual captions, where direct `fetch` requests to `captionTracks.baseUrl` return empty `0-byte` responses due to YouTube's dynamic `pot` (Proof-of-Origin Token) protection. LinguaFlow injects an early `document_start` network hook in the `MAIN` world and silently activates the player's `captions` module (`includeAsr: true`) to intercept the player's own authenticated `json3` / `srv3` CC stream—then automatically restores the CC button to its original state.
- **Smart Clause Segmentation for Unpunctuated ASR**: Raw YouTube auto-captions often lack punctuation and arrive in overlapping two-line rolling windows. LinguaFlow trims overlapping timestamps and uses word-level pause detection (`tOffsetMs` ≥ 700ms) alongside natural English clause markers (`because`, `so`, `but`, `when`, `which`, etc.) to merge fragments into clean, coherent sentences before translation.
- **Full-Track Timeline Mount**: Once pre-translation finishes, subtitles are mounted directly onto the `<video>` timeline via $O(\log N)$ binary search on `currentTime`, while hiding YouTube's native CC container to prevent overlapping text.
- **Local `.srt`/`.vtt` Import & Live CC Fallback**: When a video has no server-side captions at all, you can import a local `.srt` or `.vtt` file directly from the overlay for pre-translation and caching, or switch to live CC DOM translation for livestreams.

### 1.2 Local Persistent Caching & Instant Replay Mount
- **Dual-Store IndexedDB Persistence**: Both downloaded English tracks (`raw_subtitles`) and translated tracks (`translated_subtitles`) are stored permanently in the extension's **IndexedDB** (`linguaflow_subtitle_db`), surviving Service Worker hibernation, tab reloads, and browser restarts.
- **Zero-Network Instant Mount**: Reopening or navigating back to a cached YouTube video triggers **0 subtitle downloads and 0 translation API calls**—bilingual subtitles mount onto the video timeline instantaneously from local cache.
- **Incremental Checkpointing & Bilingual `.srt` Export**: Completed batches are saved asynchronously in the background for resume support. From the Popup or Options page, you can inspect cached videos, delete individual entries, clear all cache, or **export dual-language `.srt` subtitle files** with one click.

### 1.3 Dual Translation Engines (LLM APIs & Google Translate)
- **Out-of-the-Box or Custom LLM**: Use the built-in free **Google Translate** engine with zero configuration, or connect any OpenAI-compatible `/chat/completions` **LLM API** (OpenAI, Gemini, DeepSeek, Moonshot, Qwen, GLM, local Ollama / vLLM, etc.).
- **Bidirectional Sliding Context + Multi-Worker Concurrency**: To preserve full-video narrative coherence while maximizing speed, every batch automatically carries the **video title (global topic anchor) + 3 preceding English lines + 2 following English lines** as a bidirectional context window. Combined with a configurable **3-way concurrent worker pool (up to 6)** and a compact key-indexed JSON protocol (`{"0":"...","1":"..."}`), full-video pre-translation runs ~3× faster with zero timeline drift and automatic missing-line patching.

### 1.4 Customizable Overlay Positioning & Synchronized Bilingual Sizing
- **Flexible Positioning**: Drag the top handle freely (with automatic edge-aware anchor flipping), nudge with keyboard arrow keys when focused, pick from a **9-grid preset** in Popup/Options, or fine-tune X/Y percentages (4%–96%) with position locking.
- **Dual Coordinate Systems**: Anchor the overlay either **relative to the browser viewport** (default) or **relative to the `<video>` player frame** (automatically tracking theater mode and window resizing).
- **Synchronized Bilingual Font Scaling**: Clicking `A+` / `A-` on the overlay or dragging the font slider (12px–48px) scales both **translated subtitles and original English subtitles simultaneously in a `1 : 0.75` golden ratio** with zero debounce lag. Supports opacity, width, center/left text alignment, and hiding original text.

### 1.5 Multi-Site Real-Time Video Subtitle Support
- Beyond YouTube's pre-translation pipeline, LinguaFlow includes dedicated real-time DOM subtitle adapters for **Bilibili, Netflix, Prime Video, Disney+, Vimeo, TED, Coursera, Udemy, and X (Twitter)**, plus a generic heuristic detector for other HTML5 `<video>` sites.

### UI Preview

| Toolbar Popup | Options & Pre-Translation Tuning |
| :---: | :---: |
| <img src="./docs/preview-popup.png" width="320" alt="LinguaFlow Popup Preview" /> | <img src="./docs/preview-options.png" width="540" alt="LinguaFlow Options Preview" /> |

---

## 2. System Layered Architecture & Workflow

### 2.1 End-to-End Business Workflow

```mermaid
flowchart TD
    A["Open Video Page / YouTube SPA Navigation"] --> B{"YouTube Video &\nPre-Translate Enabled?"}

    %% Generic Video Sites
    B -- "No (Bilibili / Netflix / Generic Sites)" --> M["Observe Visible Caption DOM Container\nTranslate Live via Dual Engines & Render Overlay"]

    %% YouTube Main Pipeline
    B -- "Yes (Extract videoId)" --> C{"Query Local IndexedDB Cache\n(videoId + Engine + Target Lang)"}
    C -- "1. Exact Translated Cache Hit" --> K["0 Network Calls · Load into Memory\nMount Directly onto <video> Timeline"]
    C -- "2. Raw English Cache Hit Only" --> G

    C -- "3. No Local Cache" --> D["3-Tier English Track Acquisition (MAIN World)"]
    D --> D1["① Read Early document_start Intercepted /api/timedtext"]
    D1 -- "Miss" --> D2["② Direct Fetch from captionTracks (Manual EN > Auto ASR)"]
    D2 -- "Empty / Blocked by POT Signature" --> D3["③ Silently Activate Player CC Module\nIntercept POT-Signed Stream & Restore CC State"]

    D1 -- "Success" --> F["Multi-Format Parser (JSON3 / SRV3 / VTT / SRT)\nWord-Pause & Clause-Marker Sentence Merging\nSave to IndexedDB raw_subtitles"]
    D2 -- "Success" --> F
    D3 -- "Success" --> F
    D3 -- "No Server CC Available" --> E["Prompt No Track on Overlay\nAllow Local .srt/.vtt Import or Live CC Mode"]
    E -- "Import Subtitle File" --> F

    F --> G["Concurrent Pre-Translation Pool (Default: 25 cues/batch · 3 workers)"]
    G --> H["Inject Bidirectional Context: Video Title + Prev 3 + Next 2 Lines\nCall LLM API (Compact Indexed JSON) or Google Translate"]
    H --> I["In-Progress Batches: Push Live Progress Bar + Async Incremental Disk Save"]
    I --> J["100% Complete: Instant Memory Push for Playback Mount + Final IndexedDB Commit"]
    J --> K

    K --> L["Sync via timeupdate / seeked Binary Search\nAuto-Hide Native CC · Shadow DOM Render (Synced Bilingual Font & Custom Position)"]
```

### 2.2 Chrome MV3 Three-Tier Isolated Architecture

```mermaid
flowchart LR
    subgraph Page["Web Page Layer"]
        Hook["yt-main-hook.js\n(MAIN World · document_start)\nTimedText Sniffer & Silent CC Trigger"]
        subgraph CS["Content Scripts (ISOLATED World)"]
            Base["base.js\nSettings Sync & Shadow DOM Host"]
            Video["video.js\nTimeline Binary Sync / Drag Position / Bilingual UI"]
            Boot["boot.js\nShortcuts & Command Entry"]
        end
    end

    subgraph BG["Extension Background Layer"]
        SW["service-worker.js\nTask Orchestrator / Worker Pool / Router"]
        Parser["subtitle-parser.js\nJSON3/SRV3/SRT Parser & ASR Merger"]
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
│   └── translator.js             # Google Translate & sliding-context OpenAI-compatible LLM batch engine
├── content/
│   ├── yt-main-hook.js           # MAIN-world early timedtext sniffer & silent player CC controller
│   ├── base.js                   # Content script foundation, settings sync & Constructable Shadow DOM
│   ├── video.js                  # Binary-search timeline mount, draggable overlay & bilingual scaling
│   └── boot.js                   # Keyboard shortcut (Alt+V), context menu & popup message entry
├── popup/                        # Toolbar popup UI (engine switch, cache status, 9-grid, SRT export)
├── options/                      # Options page (LLM auth/test, concurrency tuning, cache manager)
├── assets/icons/                 # Extension icons (16 / 48 / 128 PNG)
└── tools/
    ├── deploy-local.ps1          # Local unpacked sync & Chrome Web Store zip builder
    ├── make_icons.py             # Pure-Python supersampled icon generator
    └── smoke-test.mjs            # 20-assertion real Chrome + CDP end-to-end test suite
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

All **20/20 assertions** are verified automatically, covering extension loading, Google translation, drag positioning & persistence, instant `A+`/`A-` synchronized bilingual font scaling, YouTube `json3` download, ASR merging, sliding-context LLM pre-translation, `<video>` timeline sync, zero-network IndexedDB cache replay, POT-protected `srv3` CC interception & CC state restoration, SRT export, and zero uncaught runtime exceptions.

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
