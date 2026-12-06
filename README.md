# localtify

**English** | [简体中文](README.zh-CN.md) | [Русский](README.ru.md)

**Your music. Your computer.**

A local-first desktop music player built with Electron, React, TypeScript, SQLite, and a managed `mpv` playback engine. Organize large offline libraries with albums, artists, genres, playlists, synchronized lyrics, themes, custom artwork, listening analytics, and desktop transport controls — with no account or subscription required.

![localtify desktop player](screenshots/showcase.png)

**[Download the latest release (`johnlrt/spot2`)](https://github.com/johnlrt/spot2/releases)** · [Upstream project (`meshahid973/localtify`)](https://github.com/meshahid973/localtify)

---

## Table of Contents

- [Features](#features)
- [Playback Engine & Architecture](#playback-engine--architecture)
- [Installation](#installation)
- [Development & Build Scripts](#development--build-scripts)
- [Project Structure & Documentation](#project-structure--documentation)
- [Privacy & External Services](#privacy--external-services)
- [Compatibility Contracts](#compatibility-contracts)
- [Contributing, Security & License](#contributing-security--license)

---

## Features

### Playback & Transport
- **Reliable `mpv` desktop audio with automatic fallback**: Managed out-of-process [`mpv`](https://mpv.io/) playback over JSON IPC with automatic fallback to HTML `<audio>` and loopback FFmpeg transcoding when needed.
- **Gapless playback & native Repeat One**: Preloads the next track for gapless transitions (`preloadNext`), and uses native `mpv` `loop-file="inf"` (and coordinated single-track restart on HTML audio) for uninterrupted Repeat One looping alongside Repeat All, Repeat Off, and Shuffle.
- **Speed, pitch & crossfade controls**: Adjust playback rate with optional pitch preservation, and configure crossfade / audio effects where supported by the active backend.
- **Queue & deterministic selection**: Explicit Up Next queue, single-click instant playback from the virtualized Library when **Autoplay when selecting** is enabled, and consistent queue/playlist continuation.
- **Desktop media integration**: System media key support and optional Discord Rich Presence.

### Library, Discovery & Personalization
- **High-scale virtualized library**: Designed for large local music collections with fast indexing, search, watched folders, duplicate detection, file relinking, and inline metadata / cover artwork editing.
- **Rich collection views**: Browse by Library rows, Albums, Artists, Genres, and custom Playlists, or switch into the full-screen **Immersive Player**.
- **Themes & visual craft**: Dark and light themes, cover-derived color sync, ambient gradients, custom cover art, liquid glass controls, and compact or comfy layouts.
- **Synchronized lyrics & listening stats**: Reads local `.lrc` sidecar files offline (with optional online lookup) and records local listening history and playback analytics.
- **Optional local analysis & online tools**: Optional on-device audio analysis, Similar Songs, Daily Mixes, Song Radio, MusicBrainz review-before-write tagging, and optional YouTube Music / public Spotify import and download tools.
- **Experimental Android LAN companion**: Sync your desktop library to an Android device over local Wi-Fi for offline mobile playback.

> **Offline-first by design:** `localtify` does not stream a paid cloud music catalog. Network integrations (lyrics lookup, MusicBrainz tagging, Discover, Scrobbling, Discord RPC, imports/downloads) run only when explicitly enabled or invoked by the user.

---

## Playback Engine & Architecture

On desktop, audio playback is driven by Electron main managing an isolated [`mpv`](https://mpv.io/) child process rather than keeping heavy decoding pipelines in the renderer:

- **Process isolation & safe IPC**: `electron/runtime/mpv-engine.cjs` spawns `mpv` with an argument array (`shell: false`), an isolated Localtify configuration (ignoring user global mpv configs), per-user randomized IPC endpoints (Windows named pipes / Unix domain sockets), request correlation, command timeouts, crash recovery, and clean shutdown on app exit.
- **Format coverage**: Supports standard containers as well as formats like FLAC, ALAC, WavPack, AIFF, Opus/Ogg, MP3, AAC/M4A, and Unicode file paths.
- **Loopback media server & HTML-audio fallback**: `electron/runtime/media-server.cjs` serves token-scoped local files with HTTP byte-range support (`GET`/`HEAD`, `206 Partial Content`) and on-demand FFmpeg WAV transcoding (e.g., for ALAC or WavPack in Chromium HTML `<audio>` fallback).
- **Renderer transport coordination**: `MpvPlaybackEngine` (`src/features/player/engine/mpvPlaybackEngine.ts`), `HtmlAudioEngine` (`src/features/player/engine/htmlAudioEngine.ts`), and `PlaybackTransitionCoordinator` (`src/features/player/engine/playbackTransitionCoordinator.ts`) enforce generation ownership so rapid track switches, pause/resume transitions, and Repeat One loops stay synchronized with UI state.

For sandbox boundaries and optional native compute kernels, see [`docs/architecture/electron-sandbox.md`](docs/architecture/electron-sandbox.md) and [`docs/architecture/native-kernels.md`](docs/architecture/native-kernels.md).

---

## Installation

Download an installer or package from [Releases](https://github.com/johnlrt/spot2/releases):

| Platform | Package |
| --- | --- |
| **Windows (x64)** | NSIS installer (`localtify-setup-<version>.exe`) |
| **Linux (x64)** | AppImage, Debian (`.deb`), or RPM (`.rpm`) |
| **macOS** | Built/tested in CI; check [Releases](https://github.com/johnlrt/spot2/releases) for published binaries |

Once installed, open `localtify` and add or watch your local music folders.

### Android (experimental)

The experimental Android companion syncs your desktop library over home Wi-Fi for offline playback. See the [Android installation and pairing guide](docs/android.md) for APK installation, desktop pairing, updates, and troubleshooting.

---

## Development & Build Scripts

### Prerequisites
- **Node.js 22**, **npm**, and **Git**
- Windows, Linux, or macOS toolchain for Electron native dependencies (`better-sqlite3`, bundled `mpv` binary via `mpv:fetch`)

### Setup

```bash
git clone https://github.com/johnlrt/spot2.git
cd spot2
npm ci
npm run mpv:fetch
npm run dev
```

Create a local `.env` from [`.env.example`](.env.example) only if you need optional configuration (for example, `LOCALTIFY_FANART_API_KEY` or `LOCALTIFY_MPV_PATH`).

### Available Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the Vite dev server and Electron desktop app |
| `npm run check:quick` | Electron bridge contract check, architecture boundaries, and TypeScript check |
| `npm run check` | Full check suite: quick checks, CSS dedup/hygiene, Node tests, Vite build, and DB recovery test |
| `npm run release:check` | Hardening check, performance budgets/benchmarks, asset audit, and chunk audit |
| `npm run test` | Run Node unit and runtime test suites (`tests/`) |
| `npm run mpv:fetch` | Fetch/stage the platform `mpv` binary for desktop packaging and live tests |
| `npm run dist` | Build renderer and package the Windows x64 NSIS `.exe` installer into `release/` |
| `npm run dist:linux` | Build Linux AppImage, `.deb`, and `.rpm` packages |
| `npm run rust:build` | Build optional NAPI-RS native compute kernels (`native/`) |
| `npm run rust:test` | Run native/JavaScript parity tests |
| `npm run rust:benchmark` | Compare optional Rust kernels against JavaScript |

> **Note:** Rust kernels in `native/` are experimental and disabled by default. Standard desktop builds do not require them. See [`docs/architecture/native-kernels.md`](docs/architecture/native-kernels.md) for opt-in usage.

---

## Project Structure & Documentation

```text
localtify/
├── electron/                  # Electron main process, SQLite store, IPC handlers, preload bridge
│   └── runtime/               # Managed mpv IPC engine (mpv-engine.cjs) & HTTP media server
├── src/                       # React/TypeScript renderer, player engines, library, themes, views
│   ├── features/              # Modular domain slices (player, library, playlists, lyrics, settings, connect)
│   └── shared/                # Shared UI primitives, utilities, styling tokens
├── native/                    # Optional experimental NAPI-RS compute kernels
├── tests/                     # Automated runtime, engine, UI, security, and recovery tests
├── scripts/                   # Build, Electron bridge verification, performance budgets, release scripts
├── docs/                      # Architecture, design system, audio analysis, and Android guides
└── screenshots/               # App screenshots used in documentation
```

Further documentation:
- [`docs/DESIGN.md`](docs/DESIGN.md) & [`docs/architecture/design-system.md`](docs/architecture/design-system.md) — design language and visual tokens
- [`docs/architecture/electron-sandbox.md`](docs/architecture/electron-sandbox.md) — Electron process/IPC security model
- [`docs/architecture/music-analysis-and-recommendations.md`](docs/architecture/music-analysis-and-recommendations.md) — local audio analysis, Daily Mixes, and recommendation architecture
- [`docs/architecture/native-kernels.md`](docs/architecture/native-kernels.md) — optional Rust NAPI-RS kernels
- [`docs/android.md`](docs/android.md) — experimental Android companion setup and LAN sync

---

## Privacy & External Services

Your music library, playback history, and local audio analysis stay on your machine. Online features — synchronized lyrics lookup, MusicBrainz metadata lookup, YouTube/Spotify imports & downloads, Discover, Discord Rich Presence, and Last.fm scrobbling — are optional and contact external services only when enabled or requested:

- **Lyrics**: Local `.lrc` sidecar files work completely offline without any network request.
- **MusicBrainz**: File tag changes are applied only after explicit user review.
- **Downloads & browser cookies**: Browser-cookie access for downloads is disabled by default. Only download material you are authorized to save. Download matching may send the requested title and artist to YouTube Music.
- **Discover & artwork providers**:
  - Discover is opt-in. Explicit song/artist searches go directly to YouTube Music using its web catalog, with MusicBrainz and iTunes as fallbacks; explicit Similar Songs requests send only a selected video ID.
  - Optional Last.fm recommendations use library metadata.
  - Artwork lookups for visible recommendations may send track titles and artist names to YouTube Music and Deezer; images are requested from approved source hosts.
  - Optional Fanart.tv support uses MusicBrainz identifiers and the operator's own `LOCALTIFY_FANART_API_KEY` environment variable (see https://fanart.tv/get-an-api-key/).
  - Deezer and Fanart.tv images are display-only; there is no automatic file tagging or download embedding from these sources. Apple remains metadata-only.
  - *Covers → Tools → Find album art online* opens the Cover Search Engine in the browser with the selected artist and album without scraping or calling private APIs.
  - The artwork provider strategy follows public API approaches documented by Beets and MusicBrainz Picard. Catalog handling adapts patterns from [Liner](https://github.com/tryliner/desktop/tree/main/src/shared/youtube/innertube) under authorization reported by the project maintainer; provider interfaces may change or become unavailable. Review provider terms and any required approvals before distribution.

Third-party dependency notices are recorded in [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt).

---

## Compatibility Contracts

The repository's historical spelling — `window.localitfy`, `localitfy:*` IPC channels, and the `com.meshahid973.localitfy` application ID — is an intentional compatibility contract shared across preload scripts, storage keys, tests, and existing user installations. Renaming these identifiers requires a dedicated tested migration.

---

## Contributing, Security & License

- Contribution guidelines and architectural rules: [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`AGENTS.md`](AGENTS.md)
- Reporting security vulnerabilities: [`SECURITY.md`](SECURITY.md)
- License: [`LICENSE`](LICENSE) (MIT License)
