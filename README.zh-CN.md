# localtify

[English](README.md) | **简体中文** | [Русский](README.ru.md)

**你的音乐，由你的电脑掌控。**

一款基于 Electron、React、TypeScript、SQLite 与受控 `mpv` 播放引擎构建的本地优先桌面音乐播放器。支持按专辑、艺术家、流派与播放列表整理大型离线音乐库，并提供同步歌词、主题切换、自定义封面、聆听统计与桌面媒体控制——无需任何账号或订阅。

![localtify desktop player](screenshots/showcase.png)

**[下载最新版本 (`johnlrt/spot2`)](https://github.com/johnlrt/spot2/releases)** · [上游项目 (`meshahid973/localtify`)](https://github.com/meshahid973/localtify) · [原始英文 README](README.md)

---

## 目录

- [功能特性](#功能特性)
- [播放引擎与架构](#播放引擎与架构)
- [安装](#安装)
- [开发与构建脚本](#开发与构建脚本)
- [项目结构与文档](#项目结构与文档)
- [隐私与外部服务](#隐私与外部服务)
- [兼容性契约](#兼容性契约)
- [贡献、安全与许可证](#贡献安全与许可证)

---

## 功能特性

### 播放与传输控制
- **可靠的 `mpv` 桌面音频及自动回退**：通过 JSON IPC 管理独立进程 [`mpv`](https://mpv.io/) 进行播放，并在需要时自动回退至 HTML `<audio>` 与本地回环 FFmpeg 转码。
- **无缝播放与原生单曲循环**：预加载下一首曲目以实现无缝切换（`preloadNext`），并使用原生 `mpv` `loop-file="inf"`（在 HTML 音频回退中则采用协调式单曲重播），实现无中断的“单曲循环”，同时支持列表循环、关闭循环与随机播放。
- **倍速、音高与淡入淡出控制**：支持调节播放速度（可选保留音高），并在当前后端支持时配置交叉淡入淡出与音频效果。
- **播放队列与确定性选择**：提供清晰的“接下来播放”队列；开启**选择时自动播放（Autoplay when selecting）**后，在虚拟化曲库中单击即可立即播放，并保持队列/播放列表的连续性。
- **桌面媒体集成**：支持系统媒体键以及可选的 Discord Rich Presence。

### 曲库、发现与个性化
- **大规模虚拟化曲库**：面向大型本地音乐收藏打造，提供快速索引、搜索、监控文件夹、重复曲目检测、文件重新关联以及内联元数据/封面编辑。
- **丰富的馆藏视图**：支持按曲库列表、专辑、艺术家、流派和自定义播放列表浏览，或切换至全屏**沉浸式播放器（Immersive Player）**。
- **主题与视觉工艺**：内置深色与浅色主题、随封面提取的动态配色同步、氛围渐变背景、自定义封面图、液态玻璃控件以及紧凑或舒适布局。
- **同步歌词与聆听统计**：离线读取本地 `.lrc` 歌词伴随文件（可选在线查询），并在本地记录播放历史与聆听分析数据。
- **可选的本地分析与在线工具**：支持可选的设备端音频分析、相似歌曲、每日精选（Daily Mixes）、歌曲电台（Song Radio）、MusicBrainz 写入前审阅标签匹配，以及可选的 YouTube Music / 公开 Spotify 导入与下载工具。
- **实验性 Android 局域网伴侣**：通过本地 Wi-Fi 将桌面曲库同步到 Android 设备，实现移动端离线播放。

> **生而离线优先：** `localtify` 不提供任何付费云端音乐曲库流媒体服务。联网集成功能（歌词查询、MusicBrainz 标签匹配、发现、Scrobbling、Discord RPC、导入/下载等）仅在用户明确启用或主动触发时才会运行。

---

## 播放引擎与架构

在桌面端，音频播放由 Electron 主进程管理一个隔离的 [`mpv`](https://mpv.io/) 子进程驱动，而不是把繁重的解码管线放在渲染进程中：

- **进程隔离与安全 IPC**：`electron/runtime/mpv-engine.cjs` 使用参数数组启动 `mpv`（`shell: false`），采用隔离的 Localtify 配置（忽略用户全局 mpv 配置），并使用每用户随机化的 IPC 端点（Windows 命名管道 / Unix 域套接字）、请求关联、命令超时控制、崩溃恢复以及应用退出时的干净关闭机制。
- **格式覆盖**：支持常见容器及 FLAC、ALAC、WavPack、AIFF、Opus/Ogg、MP3、AAC/M4A 等格式与 Unicode 文件路径。
- **本地回环媒体服务器与 HTML 音频回退**：`electron/runtime/media-server.cjs` 通过受令牌作用域限制的 HTTP 字节范围请求（`GET`/`HEAD`、`206 Partial Content`）提供本地文件访问，并在 Chromium HTML `<audio>` 回退路径下提供按需 FFmpeg WAV 转码（例如用于 ALAC 或 WavPack）。
- **渲染进程传输协调**：`MpvPlaybackEngine`（`src/features/player/engine/mpvPlaybackEngine.ts`）、`HtmlAudioEngine`（`src/features/player/engine/htmlAudioEngine.ts`）和 `PlaybackTransitionCoordinator`（`src/features/player/engine/playbackTransitionCoordinator.ts`）强制执行代际所有权（generation ownership），确保快速切歌、暂停/恢复切换和单曲循环始终与界面状态保持同步。

有关沙盒边界和可选原生计算内核的详情，请参阅 [`docs/architecture/electron-sandbox.md`](docs/architecture/electron-sandbox.md) 和 [`docs/architecture/native-kernels.md`](docs/architecture/native-kernels.md)。

---

## 安装

请从 [Releases](https://github.com/johnlrt/spot2/releases) 下载安装程序或软件包：

| 平台 | 安装包 |
| --- | --- |
| **Windows (x64)** | NSIS 安装程序（`localtify-setup-<version>.exe`） |
| **Linux (x64)** | AppImage、Debian（`.deb`）或 RPM（`.rpm`） |
| **macOS** | 已在 CI 中构建并测试；请查看 [Releases](https://github.com/johnlrt/spot2/releases) 获取已发布的二进制包 |

安装完成后，打开 `localtify` 并添加或监控你的本地音乐文件夹。

### Android（实验性）

实验性 Android 伴侣应用可通过家庭 Wi-Fi 同步桌面曲库以实现离线播放。有关 APK 安装、桌面端配对、更新与故障排查，请参阅 [Android 安装与配对指南](docs/android.md)。

---

## 开发与构建脚本

### 环境要求
- **Node.js 22**、**npm** 与 **Git**
- 用于编译 Electron 原生依赖（`better-sqlite3`，以及通过 `mpv:fetch` 获取内置 `mpv` 二进制文件）的 Windows、Linux 或 macOS 工具链

### 本地搭建

```bash
git clone https://github.com/johnlrt/spot2.git
cd spot2
npm ci
npm run mpv:fetch
npm run dev
```

仅当你需要可选配置（例如 `LOCALTIFY_FANART_API_KEY` 或 `LOCALTIFY_MPV_PATH`）时，再从 [`.env.example`](.env.example) 创建本地 `.env` 文件。

### 可用脚本

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动 Vite 开发服务器和 Electron 桌面应用 |
| `npm run check:quick` | Electron 桥接契约检查、架构边界检查和 TypeScript 类型检查 |
| `npm run check` | 完整检查套件：快速检查、CSS 去重/规范检查、Node 测试、Vite 构建和数据库恢复测试 |
| `npm run release:check` | 安全加固检查、性能预算/基准测试、资源审计和分包体积审计 |
| `npm run test` | 运行 Node 单元测试与运行时测试套件（`tests/`） |
| `npm run mpv:fetch` | 拉取/准备当前平台的 `mpv` 二进制文件，用于桌面打包和实时测试 |
| `npm run dist` | 构建渲染进程并将 Windows x64 NSIS `.exe` 安装包打包到 `release/` |
| `npm run dist:linux` | 构建 Linux AppImage、`.deb` 和 `.rpm` 安装包 |
| `npm run rust:build` | 构建可选的 NAPI-RS 原生计算内核（`native/`） |
| `npm run rust:test` | 运行原生代码与 JavaScript 的一致性测试 |
| `npm run rust:benchmark` | 对比可选 Rust 内核与 JavaScript 的性能基准 |

> **注意：** `native/` 中的 Rust 内核属于实验性功能且默认禁用。标准桌面构建并不依赖它们。如需选择性启用，请参阅 [`docs/architecture/native-kernels.md`](docs/architecture/native-kernels.md)。

---

## 项目结构与文档

```text
localtify/
├── electron/                  # Electron 主进程、SQLite 存储、IPC 处理器与 preload 桥接
│   └── runtime/               # 受控 mpv IPC 引擎（mpv-engine.cjs）与 HTTP 媒体服务器
├── src/                       # React/TypeScript 渲染进程、播放引擎、曲库、主题与视图
│   ├── features/              # 模块化领域切片（player、library、playlists、lyrics、settings、connect）
│   └── shared/                # 共享 UI 基础组件、工具函数与样式令牌
├── native/                    # 可选实验性 NAPI-RS 计算内核
├── tests/                     # 自动化运行时、引擎、UI、安全与恢复测试
├── scripts/                   # 构建、Electron 桥接验证、性能预算与发布脚本
├── docs/                      # 架构、设计系统、音频分析与 Android 指南
└── screenshots/               # 文档中使用的应用截图
```

更多文档：
- [`docs/DESIGN.md`](docs/DESIGN.md) 与 [`docs/architecture/design-system.md`](docs/architecture/design-system.md) —— 设计语言与视觉令牌
- [`docs/architecture/electron-sandbox.md`](docs/architecture/electron-sandbox.md) —— Electron 进程/IPC 安全模型
- [`docs/architecture/music-analysis-and-recommendations.md`](docs/architecture/music-analysis-and-recommendations.md) —— 本地音频分析、每日精选与推荐架构
- [`docs/architecture/native-kernels.md`](docs/architecture/native-kernels.md) —— 可选 Rust NAPI-RS 内核
- [`docs/android.md`](docs/android.md) —— 实验性 Android 伴侣配置与局域网同步

---

## 隐私与外部服务

你的音乐库、播放历史和本地音频分析数据都保留在本地机器上。在线功能——同步歌词查询、MusicBrainz 元数据查询、YouTube/Spotify 导入与下载、发现页、Discord Rich Presence 以及 Last.fm Scrobbling——均为可选项，仅在启用或用户主动请求时才会联系外部服务：

- **歌词**：本地 `.lrc` 伴随文件完全离线工作，不发起任何网络请求。
- **MusicBrainz**：文件标签修改仅在用户明确审阅确认后才会写入。
- **下载与浏览器 Cookie**：下载功能的浏览器 Cookie 访问默认禁用。请仅下载你拥有授权保存的内容。下载匹配可能会将请求的曲目标题和艺术家发送至 YouTube Music。
- **发现页与封面提供商**：
  - 发现页默认需用户主动开启。显式搜索歌曲/艺术家时会直接请求 YouTube Music 网页目录，并以 MusicBrainz 和 iTunes 作为回退；显式请求“相似歌曲”时仅发送所选视频 ID。
  - 可选的 Last.fm 推荐使用本地曲库元数据。
  - 为可见推荐获取封面时，可能会将曲目标题和艺术家名称发送至 YouTube Music 和 Deezer；图片仅从受批准的源主机请求。
  - 可选的 Fanart.tv 支持使用 MusicBrainz 标识符以及操作者自己的 `LOCALTIFY_FANART_API_KEY` 环境变量（参见 [https://fanart.tv/get-an-api-key/](https://fanart.tv/get-an-api-key/)）。
  - Deezer 和 Fanart.tv 的图片仅用于界面展示，不会从这些来源自动写入文件标签或嵌入下载文件。Apple 仅用于元数据查询。
  - *封面 → 工具 → 在线查找专辑封面* 会在浏览器中携带所选艺术家和专辑打开 Cover Search Engine，不进行网页抓取或调用私有 API。
  - 封面提供商策略遵循 Beets 与 MusicBrainz Picard 记录的公开 API 方法。目录处理借鉴了 [Liner](https://github.com/tryliner/desktop/tree/main/src/shared/youtube/innertube) 的模式（据项目维护者报告已获授权）；提供商接口可能变更或不可用。分发前请审查相关提供商条款及所需许可。

第三方依赖声明记录在 [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt) 中。

---

## 兼容性契约

仓库中的历史拼写——`window.localitfy`、`localitfy:*` IPC 通道以及 `com.meshahid973.localitfy` 应用 ID——是有意保留的兼容性契约，在 preload 脚本、存储键、测试及现有用户安装之间共享。重命名这些标识符需要经过专门且充分测试的迁移流程。

---

## 贡献、安全与许可证

- 贡献指南与架构规范：[`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`AGENTS.md`](AGENTS.md)
- 报告安全漏洞：[`SECURITY.md`](SECURITY.md)
- 许可证：[`LICENSE`](LICENSE)（MIT 许可证）
