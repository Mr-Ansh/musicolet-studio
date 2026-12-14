# Musicolet Studio

A native desktop music player built with **Tauri v2**, **Rust**, **React 19**, **TypeScript**, and **Tailwind CSS v4**.

## Features

- **Native Rust Audio & DSP Pipeline** (`rodio`, `cpal`, `symphonia`, `rustfft`)
  - Decodes FLAC, ALAC, WAV, AIFF, MP3, AAC/M4A, OGG/Vorbis, ADPCM, and PCM.
  - Real-time 10-band peaking EQ (`31`, `62`, `125`, `250`, `500`, `1k`, `2k`, `4k`, `8k`, `16k Hz`), Preamp, Bass Boost, presets, and Sound Check (ReplayGain).
  - Live FFT spectrum visualizer, gapless playback / configurable crossfade, A-B repeat loop, playback speed (`0.5x`–`2.0x`), sleep timer fade-out, and OS media controls (`souvlaki`).
- **Word-by-Word Synced Lyrics**
  - Enhanced LRC (`<mm:ss.xx>`) and Apple Music TTML (`.ttml`) sidecar support, embedded lyrics reading, and persisted sync calibration (`lyricsOffsetSec`).
  - Built-in split `.lrc` editor with timestamp stamping and live preview, plus optional LRCLIB (`https://lrclib.net`) synced lyrics lookup.
- **Library Management & Multiple Independent Queues**
  - SQLite (`rusqlite` bundled) storage with parallel folder scanning (`walkdir` + `rayon`) and cover art caching.
  - Multiple independent queues that persist active track index and exact timestamp when switching queues, with drag-and-drop reordering (`@dnd-kit`).
  - Hierarchical folder browser, albums/artists/genres views, playlists, and tag + embedded cover art editing via `lofty`.

## Project Structure

```text
musicolet-studio/
├── src/                        # React + TypeScript + Tailwind CSS frontend
│   ├── components/             # Library, PlayerBar, QueueDrawer, NowPlayingModal, EqualizerView, Modals
│   ├── store/                  # Reactive store & non-React 60fps position/spectrum listeners
│   ├── styles/                 # Theme variables & lyric animation styles
│   └── utils/                  # Color extraction, formatting, and cross-platform path helpers
├── src-tauri/                  # Rust backend (Tauri v2)
│   ├── capabilities/           # Tauri v2 capability permissions
│   └── src/
│       ├── audio/              # Decoder, real-time biquad EQ / FFT DSP, playback engine thread
│       └── library/            # Folder scanner & lofty metadata/cover reader/writer
└── .github/workflows/ci.yml    # GitHub Actions build & Rust test workflow
```

## Getting Started

### Prerequisites

- **Node.js** (v20+ recommended) and **npm**
- **Rust** (stable toolchain via `rustup`)
- **Tauri v2 System Dependencies** (WebView2 on Windows, Xcode Command Line Tools on macOS, or WebKitGTK/ALSA/D-Bus dev packages on Linux)

### Development

```bash
npm install
npm run tauri dev
```

### Build & Verify

```bash
# Frontend TypeScript check & Vite bundle
npm run build

# Rust backend unit tests
cargo test --manifest-path src-tauri/Cargo.toml

# Production desktop bundle
npm run tauri build
```

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Space` | Play / Pause |
| `ArrowLeft` / `ArrowRight` | Seek -5s / +5s |
| `Shift+ArrowLeft` / `Shift+ArrowRight` | Jump -10s / +10s |
| `ArrowUp` / `ArrowDown` | Volume up / down |
| `M` | Mute / Unmute |
| `L` | Toggle Now Playing Lyrics view |
| `Ctrl/Cmd+F` | Focus library search |
