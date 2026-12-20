# LinguaFlow · 智能视频字幕预译与双语回挂插件

**简体中文** | [English](./README.md)

![Manifest V3](https://img.shields.io/badge/Chrome_Extension-Manifest_V3-2563eb)
![Zero Dependencies](https://img.shields.io/badge/Build-Zero_Dependencies-059669)
![Built with Antigravity](https://img.shields.io/badge/Built_with-Google_Antigravity-6d28d9)
![Powered by Gemini 4](https://img.shields.io/badge/Model-Gemini_4-1d4ed8)
![E2E Tests](https://img.shields.io/badge/Chrome_CDP_Tests-25%2F25_Passing-10b981)

**LinguaFlow** 是一款基于 Chrome Manifest V3、零第三方运行时依赖、无需构建即可加载的 **YouTube & X (Twitter) 专属视频字幕翻译扩展**。它专为观看 **YouTube 与 X 英文音轨视频**打造（在其他视频网站不会注入或自动跳出字幕浮层，零打扰）：支持**优先下载/截获整轨英文字幕（针对有音轨无字幕的视频自动提取 16kHz 轻量音轨并通过 AI 语音识别生成英文字幕） → 大模型 API 或 Google 翻译多路并发提前整轨翻译 → 本地 IndexedDB 持久化缓存 → 秒级自动挂回原视频时间轴同步播放**，并提供 X 播放器画幅自适应字号、高度自由的字幕浮层位置自定义与中英双语联动排版。

---

## 目录

- [一、 核心功能（LinguaFlow 能干什么）](#一-核心功能linguaflow-能干什么)
- [二、 系统分层架构设计](#二-系统分层架构设计)
- [三、 快速开始（安装、使用与基本参数配置）](#三-快速开始安装使用与基本参数配置)
- [四、 研发工具与模型（Antigravity & Gemini 4）](#四-研发工具与模型antigravity--gemini-4)
- [五、 项目目录结构](#五-项目目录结构)
- [六、 自动化测试与本地部署](#六-自动化测试与本地部署)
- [七、 隐私安全与权限说明](#七-隐私安全与权限说明)
- [八、 常见问题（FAQ）](#八-常见问题faq)

---

## 一、 核心功能（LinguaFlow 能干什么）

### 1. YouTube & X (Twitter) 英文字幕获取、无字幕音轨转写与整轨提前翻译
- **YouTube 自动优先下载与 `pot` 签名穿透**：打开 YouTube 视频无需手动点开播放器 CC，自动按 **人工英文字幕 > 自动生成英文字幕（ASR）> 可转译英文轨道** 获取整轨字幕；针对仅英文音轨且受 `pot`（Proof-of-Origin Token）签名保护的视频，通过 `document_start` MAIN 上下文静默激活 `captions` 模块截获合法 `json3` / `srv3` 字幕流并自动恢复 CC 状态。
- **X (Twitter) 自带字幕提取与无字幕视频 AI 音轨识别**：
  - **携带自动英文字幕的推文视频**：自动解析 X GraphQL（`TweetResultByRestId` / `TweetDetail` / `media_entities2`）与 `video.twimg.com` HLS Master `.m3u8`，并发下载合并全部 `#EXT-X-MEDIA:TYPE=SUBTITLES` `.vtt` 分片，并在回挂双语浮层后自动隐藏原生 `video::cue` 字幕防重影。
  - **仅有音轨但无任何字幕的推文视频**：优先拉取 HLS `#EXT-X-MEDIA:TYPE=AUDIO` 独立纯音频流或低码率 MP4（兼容 `unified_card` 视频卡片），在浏览器本地通过 `OfflineAudioContext` 高速重采样为轻量 `16kHz` 单声道 WAV 分片；**默认内置免 API Key 的 MV3 Offscreen 浏览器离线 Whisper 引擎（WASM SIMD · `Xenova/whisper-tiny.en`，模型权重首次下载后永久缓存）**——即使未配置任何 API Key 或仅配置了纯文本大模型（如 DeepSeek / 通义千问 / Kimi）也能开箱即用自动听写，同时也支持接入云端 OpenAI / Groq Whisper 与 Gemini 多模态音频接口，听写完成后无缝进入整轨预翻译与本地缓存。
- **无标点 ASR 智能语义断句**：针对全篇无标点的 YouTube 自动语音识别字幕，结合词级时间戳停顿（`tOffsetMs` ≥ 700ms）、双行滚动重叠时间裁剪以及英语从句引导词（`because` / `so` / `but` / `when` 等），自动合并切分为语义完整的自然短句，大幅提升大模型翻译准确度。
- **整片译完自动回挂播放**：完整翻译整条视频以保障全片语气与上下文一致，翻译完成后按毫秒级时间轴（二分查找 `<video>.currentTime`）挂回原视频同步播放，并自动隐藏原生 YouTube CC 字幕层避免画面重叠。
- **外部字幕导入与直播兜底**：若极少数视频连 YouTube 官方都未生成 CC 语音识别，浮层支持一键**导入本地 `.srt` / `.vtt` 字幕**进行提前翻译缓存，或针对英文直播流一键**开启播放器 CC 实时翻译**。

### 2. 本地持久化缓存与秒级回挂
- **原字幕与译文双表持久化**：基于扩展域 **IndexedDB**（`linguaflow_subtitle_db`）将下载的英文字幕与多引擎译文全量持久化到本地磁盘，不受 Service Worker 休眠、刷新网页或重启浏览器影响。
- **零网络请求秒级回挂**：再次打开或通过 YouTube SPA 路由切换回已缓存视频时，**0 重复下载、0 重复翻译调用**，直接从本地缓存载入内存秒级挂回播放。
- **大规模缓存检索、分页与 LRU 容量淘汰**：针对 `100+ ~ 1000+` 部视频场景，设置页内置轻量内存摘要索引与服务端分页切片（支持按标题/`videoId`/模型实时搜索、类型与状态下拉过滤、多维排序、每页条数与页码下拉直达，以及可选的最近 `100 ~ 3000` 部视频 LRU 自动保留上限）；支持单条删除、清空缓存或**一键导出标准中英双语 `.srt` 字幕文件**。

### 3. 大模型 API 与 Google 翻译双引擎高速驱动
- **双引擎无缝切换**：默认内置免配置的 **Google 在线翻译**，开箱即用；支持接入任意兼容 OpenAI `/chat/completions` 协议的**大模型 API**（OpenAI、Gemini、DeepSeek、Moonshot、通义千问、智谱、本地 Ollama / vLLM 等）。
- **双向语境滑窗 + 多路并发提速**：在坚持整条视频完整翻译的前提下，每批请求自动注入**「视频标题（全局主题锚点）+ 前 3 句英文上文 + 后 2 句英文下文」**双向原文语境滑窗。各批次无需串行死等上一批返回即可保持跨句指代与语气连贯，配合默认 **3 路并发池（最高可调 6 路）** 与紧凑键值编号 JSON 协议 `{"0":"译文0","1":"译文1"}`，翻译与回挂速度提升约 **3 倍**，且对漏译项自动补译，彻底杜绝时间轴错位。

### 4. 译文位置自由定制与双语字号联动
- **四种位置调整方式**：① 直接按住视频浮层顶部栏自由拖拽（自动边缘防裁切对齐）；② 聚焦拖拽手柄后使用键盘方向键无障碍微调；③ 弹窗与设置页 **九宫格快捷预设**；④ 水平 / 垂直百分比精确滑块（4%–96%）与位置锁定开关。
- **双定位参考系**：支持**「相对于浏览器视口」**（默认，窗口/全屏通用）与**「相对于视频播放器画面」**（剧场模式或窗口缩放时自动跟随视频框位置与宽度）。
- **中英双语联动缩放与 X 画幅动态自适应**：点击浮层 `A+` / `A-` 或拖动字号滑块（12px–48px）时，**中文译文与英文原文字幕按 `1 : 0.75` 比例实时同步缩放**。在 YouTube 上保持设定基准字号；切换到 **X (Twitter) 视频**时，基于 `ResizeObserver` 随当前视频卡片、放大灯箱或全屏尺寸实时动态自适应字号、紧凑内边距与播放器框内相对宽度。

### 5. 专注 YouTube 与 X 视频播放 · 其他网站零打扰
- 插件严格限定仅在 **YouTube 与 X (`x.com` / `twitter.com`) 视频播放**场景激活运行；切换到其他视频网站时，**不会注入脚本、不会自动跳出字幕浮层**，保持浏览清爽无干扰。

### 界面预览

| 工具栏快捷弹窗 (`Popup`) | 高级设置与本地缓存管理 (`Options`) |
| :---: | :---: |
| <img src="./docs/preview-popup.png" width="320" alt="LinguaFlow Popup Preview" /> | <img src="./docs/preview-options.png" width="540" alt="LinguaFlow Options Preview" /> |

---

## 二、 系统分层架构设计

### Chrome MV3 三层隔离架构图

```mermaid
flowchart LR
    subgraph Page["网页运行层 (Web Page)"]
        Hook["yt-main-hook.js & x-main-hook.js\n(MAIN World · document_start)\nYT 字幕嗅探 / X HLS VTT & 16kHz 音轨提取"]
        subgraph CS["Content Scripts (ISOLATED World)"]
            Base["base.js\n设置同步 & Shadow DOM 基座"]
            Video["video.js\n时间轴回挂 / X 画幅自适应 / 双语渲染"]
            Boot["boot.js\n快捷键与面板指令入口"]
        end
    end

    subgraph BG["后台服务层 (Extension Background)"]
        SW["service-worker.js\n任务调度 / 并发池 / 消息路由"]
        Parser["subtitle-parser.js\n多格式解析 & ASR 语义断句"]
        STT["transcriber.js\nWhisper & 多模态 AI 语音转写"]
        Trans["translator.js\nLLM 双向滑窗引擎 & Google 引擎"]
        Cache["subtitle-cache.js\nIndexedDB 双表持久化 & SRT 导出"]
        Def["defaults.js\n全局默认配置管理"]
    end

    subgraph UI["用户配置层 (Extension UI)"]
        Popup["popup.*\n引擎切换 / 九宫格 / 快捷重译与导出"]
        Options["options.*\nAPI 授权 / 并发参数 / 坐标微调 / 缓存管理"]
    end

    Hook <-->|"scripting.executeScript"| SW
    Video <-->|"chrome.runtime 消息 / 进度推送"| SW
    Popup <-->|"状态查询 / 操控"| Boot
    Popup <--> SW
    Options <--> SW
    SW --> Parser
    SW --> STT
    SW --> Trans
    SW --> Cache
    SW --> Def
```

---

## 三、 快速开始（安装、使用与基本参数配置）

### 1. 安装插件

#### 方式 A：直接加载源码目录（开发推荐）
1. 在 Chrome 地址栏打开 `chrome://extensions`。
2. 打开右上角的 **「开发者模式」**。
3. 点击左上角 **「加载已解压的扩展程序」**，选择本项目根目录（包含 `manifest.json` 的 `linguaflow` 文件夹）。

#### 方式 B：一键脚本部署到本机固定目录并打包
在 PowerShell 7（`pwsh`）中执行：
```powershell
# 部署纯净运行时文件到 %LOCALAPPDATA%\LinguaFlow\extension 并生成商店安装包 zip
pwsh -ExecutionPolicy Bypass -File tools\deploy-local.ps1 -Zip -Open
```
随后在 `chrome://extensions` 中加载 `%LOCALAPPDATA%\LinguaFlow\extension` 目录即可。后续修改代码重新运行脚本后，点击扩展卡片上的 **「重新加载」** 即可生效。

### 2. 日常使用方式

1. **观看 YouTube 英文视频**：
   - 直接打开任意 YouTube 英文视频，视频画面会浮现 LinguaFlow 字幕浮层，自动经历 `检查本地缓存 → 下载/截获英文字幕 → 提前批量翻译（带实时进度条）→ 自动挂回播放`。
   - 再次打开已看过的视频时，浮层徽标显示 `缓存回挂`，立即同步显示双语字幕。
   - **浮层顶部快捷栏**：支持一键 `重译`（切换模型或风格后刷新缓存）、`导入`（加载本地 `.srt/.vtt`）、`居中/左齐`、`A-` / `A+`（中英双语同步缩放）、`🔓/🔒`（锁定位置）与 `✕`（关闭字幕）。
2. **切换到其他视频网站或回退首页**：
   - 离开 YouTube 视频播放页或切换到其他视频网站时，插件会自动收起并不再弹出翻译字幕浮层。
3. **全局快捷键与菜单**：
   - 在 YouTube 视频播放页按 `Alt + V`（或在右键菜单点击 **「切换 YouTube 视频字幕翻译（LinguaFlow）」**）可随时开启/关闭字幕浮层。

### 3. 基本参数配置指南

点击浏览器右上角插件图标打开面板，点击底部 **「高级设置与缓存」** 进入完整配置页：

#### （1）翻译引擎配置
- **Google 翻译（默认）**：无需填写任何 API Key，网络可访问 Google 时开箱即用。
- **大模型 API 翻译（推荐用于高质量长视频预翻译）**：填写兼容 OpenAI `POST {baseUrl}/chat/completions` 协议的服务信息，点击 **「授权域名并测试连接」** 即可：

| 服务商 | API 地址（Base URL）示例 | 推荐高吞吐模型示例 |
| :--- | :--- | :--- |
| **Google Gemini (OpenAI 兼容)** | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.5-flash` |
| **OpenAI** | `https://api.openai.com/v1` | `gpt-4o-mini` |
| **DeepSeek** | `https://api.deepseek.com/v1` | `deepseek-chat` |
| **通义千问 (百炼)** | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` / `qwen-turbo` |
| **Moonshot (Kimi)** | `https://api.moonshot.cn/v1` | `moonshot-v1-8k` |
| **智谱清言 (GLM)** | `https://open.bigmodel.cn/api/paas/v4` | `glm-4-flash` |
| **本地 Ollama / vLLM** | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` 等本地模型 |

> **提速小贴士**：视频字幕预翻译优先选用**非深度思考（Non-Thinking）的高吞吐模型**，并推荐将翻译风格设为 **「字幕口语化」** 或 **「自然通顺」**。

#### （2）预翻译速度与核心参数调优

| 参数项 | 默认值 | 可调范围 | 作用与调优建议 |
| :--- | :---: | :---: | :--- |
| **YouTube 优先下载英文字幕并提前翻译** | 开启 | 开 / 关 | 核心主链路开关；关闭后退化为传统 DOM 实时抓取 |
| **优先人工英文字幕，无则回退 ASR** | 开启 | 开 / 关 | 优先高质量人工轴，仅音轨视频自动回退截取 CC 语音识别轴 |
| **回挂译文时隐藏 YouTube 原生字幕层** | 开启 | 开 / 关 | 回挂成功后自动隐藏播放器原生 CC，避免双层字幕重叠 |
| **大模型预翻译每批条数** | `25` | `6 ~ 50` | 单次请求合并的字幕句数。API 稳定时建议设为 **`25 ~ 35`**，总请求更少、长段落连贯性更好 |
| **预翻译并发请求数** | `3` | `1 ~ 6` | 同时向翻译引擎发起的批次并发数（自带前后双向语境滑窗）。API 并发额度充足时可调至 **`4 ~ 5`** 进一步提速；若遇 429 限流可调至 `1 ~ 2` |
| **位置定位参考系** | 浏览器视口 | 视口 / 播放器 | 选「相对于视频播放器画面」可在网页缩放或剧场模式下始终紧贴视频框 |
| **双语字号** | `20px` | `12 ~ 48px` | 控制中文译文字号，英文原文字幕按 `0.75` 倍自动同步缩放 |

---

## 四、 研发工具与模型（Antigravity & Gemini 4）

本项目的架构演进、核心技术攻坚、自动化测试闭环与文档均基于以下 AI 原生研发工具链构建：

- **AI 研发平台 / Agentic IDE**：[**Google Antigravity**](https://idx.google.com/) —— 提供全栈代码理解、多步骤任务规划、终端与 Chrome CDP 自动化调试执行环境。
- **核心驱动大模型**：**Gemini 4** 系列模型 —— 全程驱动以下核心工程设计与实现：
  1. **架构重构与定制**：从通用网页翻译扩展演进为专注视频场景的 MV3 三层隔离预译回挂架构；
  2. **YouTube `pot` 签名穿透与 ASR 断句算法**：设计 `document_start` MAIN 上下文网络嗅探与播放器 `captions` 静默激活机制，结合 `srv3`/`json3` 词级停顿与从句引导词实现无标点自动字幕智能合句；
  3. **高并发语境保持翻译引擎**：设计「视频标题 + 前后双向原文滑窗」与紧凑编号 JSON 协议，在完整翻译整条视频的前提下实现 3 倍以上提速与零错位对齐；
  4. **真机 Chrome 端到端验证**：编写并驱动基于 CDP（Chrome DevTools Protocol）的 20 项自动化回归测试套件。

---

## 五、 项目目录结构

```text
linguaflow/
├── manifest.json                 # Chrome Manifest V3 扩展配置清单
├── background/
│   └── service-worker.js         # 后台消息总路由、三级字幕提取编排、多路并发预翻译池
├── lib/
│   ├── defaults.js               # 全局默认配置、九宫格预设、语言表与深合并存储读写
│   ├── subtitle-cache.js         # IndexedDB 本地持久化缓存（原文表 + 译文表）与双语 SRT 导出
│   ├── subtitle-parser.js        # JSON3 / SRV3 / SRV1 / VTT / SRT 解析与 ASR 智能语义断句
│   ├── transcriber.js            # 无字幕视频 Whisper & 多模态大模型 AI 语音转写引擎
│   └── translator.js             # Google 引擎与 OpenAI 兼容大模型双向滑窗批量翻译引擎
├── content/
│   ├── yt-main-hook.js           # YouTube MAIN 上下文早期网络拦截与播放器 CC 静默激活器
│   ├── x-main-hook.js            # X (Twitter) MAIN 上下文 HLS VTT 提取与 16kHz WAV 音轨重采样器
│   ├── base.js                   # 内容脚本基座、设置监听与 Constructable Shadow DOM 浮层容器
│   ├── video.js                  # 时间轴二分回挂、X 尺寸自适应字号、自由拖拽定位与双语缩放渲染
│   └── boot.js                   # 快捷键（Alt+V）、右键菜单与弹窗交互指令入口
├── popup/                        # 浏览器工具栏弹窗（引擎切换、实时缓存状态、九宫格、导出 SRT）
├── options/                      # 高级设置页（大模型/STT 授权、并发调优、坐标微调、本地缓存管理）
├── offscreen/                    # MV3 Offscreen 离屏文档（内置免 Key 本地 WASM SIMD Whisper 语音识别）
├── assets/icons/                 # 16 / 48 / 128 扩展图标资源
└── tools/
    ├── deploy-local.ps1          # 本地一键安装目录同步与 Chrome 商店 zip 打包脚本
    ├── make_icons.py             # 扩展图标生成脚本
    └── smoke-test.mjs            # 基于真实 Chrome + CDP 的 25 项端到端自动化冒烟测试
```

---

## 六、 自动化测试与本地部署

项目内置了基于真实无头 Chrome 与 CDP `Extensions.loadUnpacked` 的端到端测试脚本（适用于 Chrome 137+），自建本地 Mock 视频站、POT 签名校验字幕流、X HLS 分片 WebVTT 流、16kHz 音轨 Whisper 转写与 OpenAI 兼容端点，一键验证全部 **25/25** 项核心指标：

```powershell
# 测试当前源码目录
node tools/smoke-test.mjs

# 或验证本机已部署的扩展目录副本
$env:LF_EXT_PATH="$env:LOCALAPPDATA\LinguaFlow\extension"; node tools/smoke-test.mjs
```

覆盖检查项包括：MV3 加载与 SW 注册、Google 在线翻译、浮层自由拖拽与持久化、`A+`/`A-` 中英双语实时同步缩放、YouTube `json3` 自动下载、ASR 碎片合并与标题语境注入、大模型紧凑编号预翻译与 `<video>` 时间轴多点跳转精准同步、刷新后 **0 网络请求本地 IndexedDB 缓存秒级回挂**、仅音轨受 `pot` 保护视频静默激活 CC 截获 `srv3` 字幕并自动恢复 CC 状态、本地缓存列表与双语 SRT 导出，以及运行期零未捕获 JS 异常。

---

## 七、 隐私安全与权限说明

- **零数据收集、零第三方中转**：插件不包含任何统计遥测、广告或远程动态加载代码。所有网络请求仅在浏览器本地直接发往你所选定的翻译端点（`translate.googleapis.com` 或你自行配置的 LLM Base URL）。
- **API Key 与缓存纯本地存储**：
  - 你在设置页填写的大模型 API Key **仅保存在你本机 Chrome Profile 的 `chrome.storage.local` 中**，工程源码与打包产物中不含任何内置密钥。
  - 下载的英文字幕与翻译结果保存在本机扩展域 `IndexedDB` 中，随时可在「高级设置 → 本地字幕缓存管理」中一键清空，或随扩展卸载自动清除。
- **最小化按需域名授权**：除 Google 翻译与 YouTube 字幕域名外，自定义大模型 API 域名均采用 `optional_host_permissions`，仅在你在设置页点击「授权域名并测试连接」时按需向浏览器申请对应单一域名的访问权限。

---

## 八、 常见问题（FAQ）

1. **为什么使用默认 Google 翻译提示连接失败？**
   - 默认 Google 引擎直连 `translate.googleapis.com`。若当前网络环境无法访问 Google，请打开插件「高级设置」，切换为 **「大模型 API 翻译」** 并填入国内可直连的大模型服务（如 DeepSeek、通义千问、智谱、Moonshot 或本地 Ollama）。
2. **全屏观看视频时看不到字幕浮层怎么办？**
   - 请使用**视频播放器右下角自带的全屏按钮**进入全屏（插件会自动监听 `fullscreenchange` 将 Shadow DOM 浮层挂载进全屏容器内）。若直接双击原生 `<video>` 标签触发浏览器底层媒体元素全屏，浏览器内核禁止在其内部挂载任何 DOM 子节点。
3. **切换了翻译风格或换了更好的大模型，想重新翻译已缓存的视频怎么办？**
   - 直接点击视频字幕浮层顶部栏的 **「重译」** 按钮（或点击浏览器右上角插件弹窗中的 **「重新预译」**），插件会立即基于本地已缓存的英文字幕重新调用新模型整轨翻译并覆盖更新本地缓存。
