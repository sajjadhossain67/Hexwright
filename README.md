# Hexwright

**Hexwright** is a standalone, local-first, full-stack desktop IDE with an integrated coding agent named **Malvek** (both display names are configurable). It features an iOS 2026 **Liquid Glass** desktop UI in both **Liquid Glass Dark** and **Liquid Glass Light** themes (with High Contrast accessibility support), built with Electron, React, Monaco Editor, xterm.js, a local Node.js backend, and SQLite.

## Key Capabilities

- **Full Desktop IDE Workbench**: Workspace-bound file explorer, multi-tab and split Monaco Editor, project-wide search, Command Palette (`Ctrl+Shift+P`), optional modal Vim keybindings, TypeScript/JavaScript diagnostics, Go-to-Definition (`F12`), Hover info, real ConPTY interactive developer terminal (`xterm.js` + `@lydell/node-pty`), and Git status/diff/selective staging/commit (with full support for non-Git folders).
- **Liquid Glass Dark & Liquid Glass Light**: Dual translucent glass themes with specular bevel highlights, restrained oxblood accents, error red strictly reserved for errors paired with text labels, plus WCAG High Contrast toggle.
- **Provider Freedom**: First-class support for OpenAI-compatible Chat Completions (preserving arbitrary custom URL prefixes and manual model IDs even when `/models` discovery fails), Anthropic Messages API, running local servers (Ollama, LM Studio, llama.cpp server), managed local GGUF inference, and a typed `ProviderAdapter` contract with a working custom wire-protocol example ([docs/CUSTOM-ADAPTERS.md](docs/CUSTOM-ADAPTERS.md)).
- **Genuine Offline Local GGUF Inference**: Manages a pinned `llama-server` child process on loopback `127.0.0.1` with loading progress, automatic CPU fallback (`-ngl 0`) on VRAM errors, readable memory diagnostics, live logs, stop controls, and Strict Offline Mode ([docs/OFFLINE-SETUP.md](docs/OFFLINE-SETUP.md)).
- **Malvek Coding Agent (Ask / Plan / Build)**: Outgoing context preview with pinned selection preservation and overflow disclosure, local-to-hosted switch confirmation, read-only / review-before-apply / workspace automation approval modes, isolated task execution with env allowlist and network-off default, visible **Stop** cancellation that preserves the developer's terminal, and text-only patch proposal parsing when native tool calling is unavailable.
- **Work-in-Progress Protection**: Versioned editor buffers, hash-bound multi-file patches, hunk-level acceptance, SQLite WAL crash-recovery journal, concurrent edit 3-way conflict review, selective undo that preserves unrelated human edits, OS keychain secret storage (`safeStorage` / Windows DPAPI with session-only fallback), and secret-free settings/session exports.

## Architecture

| Path | Responsibility |
|---|---|
| `apps/desktop` | Electron main process, strict `contextIsolation` preload bridge, typed IPC router, native dialogs, `electron-builder` Windows NSIS packaging |
| `apps/workbench` | React 19, Monaco Editor (bundled offline workers), Vim modal engine, xterm.js, Liquid Glass Dark/Light UI |
| `packages/contracts` | Versioned Zod request/response/event/error contracts shared across processes |
| `packages/storage` | `node:sqlite` database, versioned migrations, OS credential vault, WAL checkpoints, crash recovery, secret-redacted exports |
| `packages/providers` | `ProviderAdapter` interface, OpenAI-compatible, Anthropic Messages, custom example adapter, SSE streaming, retries, text-only patch parser |
| `packages/runtime` | Workspace-bound filesystem, Chokidar watcher, Git CLI service, TypeScript LanguageService, `@lydell/node-pty` terminal, managed `llama.cpp` lifecycle, isolated task runner |
| `packages/core` | Context assembly, versioned multi-file patch transactions & selective undo, Malvek agent loop & tool broker |

## Setup & Development

### Prerequisites

- **Node.js** 22.13+ (includes built-in `node:sqlite`) and **npm** 10+
- **Git** on `PATH` (for Git sidebar features)
- Optional for local GGUF offline runs: `llama-server.exe` and a compatible `.gguf` file (see [docs/OFFLINE-SETUP.md](docs/OFFLINE-SETUP.md))

### Install & Build

```bash
npm install
# If using npm 11+ with install-scripts protection, initialize Electron & esbuild binaries:
node node_modules/electron/install.js
node node_modules/esbuild/install.js

npm run build
```

### Run Desktop IDE Locally

```bash
npm run dev
```

### Run Verification Suites

```bash
# Deterministic CI unit & integration suite (providers, storage, runtime, core)
npm test

# Live offline local GGUF inference workflow (requires llama-server.exe + .gguf)
npm run test:live-local

# Desktop UI end-to-end verification (Playwright + Electron)
npm run test:e2e
```

### Package Windows Installer (NSIS)

```bash
npm run package:win
```

Artifacts are emitted to `release/`:
- `release/Hexwright-Setup-1.0.0-x64.exe` (Windows NSIS installer)
- `release/win-unpacked/Hexwright.exe` (unpacked desktop application)

## Documentation & Reports

- [Offline & Local GGUF Setup](docs/OFFLINE-SETUP.md)
- [Custom Wire Protocol Adapters](docs/CUSTOM-ADAPTERS.md)
- [Verification Report](docs/VERIFICATION-REPORT.md)
