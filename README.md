# Hexwright

**Hexwright** is a standalone, local-first, full-stack desktop IDE with an integrated coding agent named **Malvek** (both display names are configurable). It features an iOS 2026 **Liquid Glass** desktop UI in both **Liquid Glass Dark** and **Liquid Glass Light** themes (with High Contrast accessibility support), built with Electron, React, Monaco Editor, xterm.js, a local Node.js backend, a shared `malvek` CLI, and SQLite.

## Key Capabilities

- **Full Desktop IDE Workbench**: Workspace-bound file explorer, multi-tab and split Monaco Editor, fuzzy Quick Open (`Ctrl+P`), Document Symbol Outline (`Ctrl+Shift+O`) & Breadcrumbs, Find All References (`Shift+F12`), Go to Definition (`F12`), native Hover, Format Document (`Shift+Alt+F`), Command Palette (`Ctrl+Shift+P`), optional modal Vim keybindings, project-wide Regex Search & Replace, multi-tab ConPTY developer terminals (`xterm.js` + `@lydell/node-pty`), Zen Focus Mode, and Git status/diff/selective staging/commit/branches/log (including non-Git folders).
- **Liquid Glass Dark & Liquid Glass Light**: Dual translucent glass themes with specular bevel highlights, restrained oxblood accents, error red strictly reserved for errors paired with text labels, draggable glass resize handles, and WCAG High Contrast mode.
- **Provider Freedom & Custom API-Key Providers**: First-class support for 12 one-click presets plus any custom OpenAI-compatible Chat Completions endpoint (preserving arbitrary custom URL prefixes, Azure `?api-version=` query parameters, and manual model IDs even when `/models` discovery fails), Anthropic Messages API, running local servers (Ollama, LM Studio, llama.cpp server), managed local GGUF inference, and a typed `ProviderAdapter` contract with a working custom wire-protocol example ([docs/CUSTOM-ADAPTERS.md](docs/CUSTOM-ADAPTERS.md)).
- **Genuine Offline Local GGUF Inference**: Auto-detects local `llama-server.exe` and `.gguf` weights with 1-click Add & Load, manages a loopback `127.0.0.1` `llama-server` child process with loading progress, automatic CPU fallback (`-ngl 0`) on VRAM errors, readable memory diagnostics, live logs, stop controls, and Strict Offline Mode ([docs/OFFLINE-SETUP.md](docs/OFFLINE-SETUP.md)).
- **Malvek Coding Agent & Agent Manager**:
  - **Ask / Plan / Build**, Inline Edit (`Ctrl+K`), buffer-version-bound **Tab Completion** with separate inline model profile, `@file` mentions, and **Send to Malvek** from Diagnostics and Terminal output.
  - **Parallel Git Worktree Tasks** (serialized writes for non-Git folders), read-only specialist reviewers, mid-run steering, selective apply/discard, and cross-project **Task Inbox**.
  - **Versioned Commentable Artifacts** (Plans, Task Lists, Walkthroughs) with anchored comments creating revised artifact versions and resolving feedback.
  - **Offline Playwright Browser Verification** against local project previews capturing console errors, DOM assertions, downloaded files, and screenshots linked to revisions.
  - **Repeatable Scheduled Jobs** with `run-once` / `skip` / `catch-up` missed-run policies and SQLite occurrence deduplication across multiple app instances.
  - **Project Customization & Governance**: Scoped instructions (`.hexwright/INSTRUCTIONS.md`, `AGENTS.md`, `CLAUDE.md`), `.hexwright/skills/*/SKILL.md`, `.hexwright/hooks.json` with Workspace Trust and persistent disabled hook state, and local stdio JSON-RPC 2.0 MCP client.
  - **Shared Malvek CLI (`apps/cli`)**: Shares the exact SQLite database, session store, permission broker, and concurrency locks with the desktop IDE (`ask`, `plan`, `build`, `review`, `resume`, `rewind`, `sessions`, `instructions`).
- **Work-in-Progress Protection**: Versioned editor buffers, hash-bound multi-file patches, hunk-level acceptance, SQLite WAL crash-recovery journal, concurrent edit 3-way conflict review, checkpoint rewind preview (including external side effects), conversation forking, selective undo preserving unrelated human edits, OS keychain secret storage (`safeStorage` / Windows DPAPI with session-only fallback), and secret-free settings/session exports.

## Architecture

| Path | Responsibility |
|---|---|
| `apps/desktop` | Electron main process, strict `contextIsolation` preload bridge, typed IPC router, native dialogs, `electron-builder` Windows NSIS packaging |
| `apps/workbench` | React 19, Monaco Editor (bundled offline workers), Tab completion & Inline Edit, Vim modal engine, xterm.js, Agent Manager, Liquid Glass Dark/Light UI |
| `apps/cli` | `malvek` terminal CLI sharing `HexwrightBackend`, SQLite sessions, permission broker, and session concurrency locks |
| `packages/contracts` | Versioned Zod request/response/event/error contracts shared across desktop, renderer, backend, and CLI |
| `packages/storage` | `node:sqlite` database, 3 versioned migrations, OS credential vault, WAL checkpoints, crash recovery, workflow tables, secret-redacted exports |
| `packages/providers` | `ProviderAdapter` interface, OpenAI-compatible, Anthropic Messages, custom example adapter, SSE streaming, retries, text-only patch parser |
| `packages/runtime` | Workspace-bound filesystem, Chokidar watcher, Git CLI & worktrees, TypeScript LanguageService, `@lydell/node-pty` terminal, managed `llama.cpp`, isolated task runner, stdio MCP client, skills/hooks loader, Playwright browser verification runner |
| `packages/core` | Context assembly, 3-way versioned multi-file patch transactions & selective undo, Malvek agent loop & tool broker, `WorkflowOrchestrator`, `HexwrightBackend` |

## Setup & Development

### Prerequisites

- **Node.js** 22.13+ (includes built-in `node:sqlite`) and **npm** 10+
- **Git** on `PATH` (for Git sidebar and isolated worktrees)
- Optional for local GGUF offline runs: `llama-server.exe` and a compatible `.gguf` file (see [docs/OFFLINE-SETUP.md](docs/OFFLINE-SETUP.md))
- Optional for offline Playwright browser verification: local Chrome or Microsoft Edge (or set `HEXWRIGHT_BROWSER_PATH`)

### Install & Build

```bash
npm install
# If using npm 11+ with install-scripts protection, initialize Electron & esbuild binaries:
node node_modules/electron/install.js
node node_modules/esbuild/install.js

npm run build
```

### Run Desktop IDE & Malvek CLI Locally

```bash
# Desktop workbench
npm run dev

# Malvek CLI (shares the same SQLite database & sessions)
node apps/cli/dist/index.js sessions --workspace .
node apps/cli/dist/index.js instructions --workspace .
node apps/cli/dist/index.js resume <session-id> --workspace .
```

### Run Verification Suites

```bash
# Deterministic CI unit & integration suite (26 tests across 6 suites, including Orders release demo)
npm test

# Live offline local GGUF inference workflow (requires llama-server.exe + .gguf)
npm run test:live-local

# Desktop UI end-to-end verification (Playwright + Electron / packaged Hexwright.exe)
npm run test:e2e
```

### Package Windows Installer (NSIS)

```powershell
$env:CSC_IDENTITY_AUTO_DISCOVERY='false'
npm run dist:win -w @hexwright/desktop
```

Artifacts are emitted to `release/`:
- `release/Hexwright-Setup-1.0.0-x64.exe` (Windows NSIS installer)
- `release/win-unpacked/Hexwright.exe` (unpacked desktop application)

## Documentation & Reports

- [Offline & Local GGUF Setup](docs/OFFLINE-SETUP.md)
- [Custom Wire Protocol Adapters](docs/CUSTOM-ADAPTERS.md)
- [Verification Report](docs/VERIFICATION-REPORT.md)
