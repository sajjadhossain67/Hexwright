# Hexwright Verification Report

**Date**: 2026-11-28
**Environment**: Microsoft Windows 11 Home `10.0.26300` (x64) · 15.5 GB RAM · Intel(R) Arc(TM) 140V GPU (8 GB) · Node.js `v26.13.1` · npm `11.20.0` · Electron `35.7.5` · Git `2.51.2.windows.1`

---

## 1. Release Artifacts & Launch Commands

| Artifact / Command | Path / Command | Status |
|---|---|---|
| Windows NSIS Installer | `release/Hexwright-Setup-1.0.0-x64.exe` (98,308,793 bytes) | **Built & Verified** |
| Packaged Desktop Executable | `release/win-unpacked/Hexwright.exe` (201,233,408 bytes) | **Launched & E2E Verified** |
| Development Launch | `npm run build && npm run dev` | **Verified** |
| Package Windows Installer | `$env:CSC_IDENTITY_AUTO_DISCOVERY='false'; npm run package:win` | **Verified (exit 0)** |
| Lockfile | `package-lock.json` | **Generated & Committed** |
| SQLite Migrations | `packages/storage/src/migrations.ts` (`001_initial_schema`, `002_retention_and_indexes`) | **Verified** |

---

## 2. Deterministic CI Verification Matrix

Command executed:
```powershell
npm run build; npm test
```
Observed result: **4 test files passed, 21 / 21 tests passed (8.28s)**, strict TypeScript build (`tsc`) and Vite offline renderer bundle (2,686 modules, Monaco workers + xterm.js bundled locally with zero CDN calls) exited `0`.

| Acceptance Area | Verification Check | Suite / Test | Observed Result |
|---|---|---|---|
| **Editor & FS Sandbox** | Reject path traversal outside workspace root (`PATH_OUTSIDE_WORKSPACE`); read/write Windows paths with spaces & Unicode (`café résumé/hello world.ts`); external disk edit to dirty buffer returns `FILE_CONFLICT` | `tests/runtime.test.ts` | **PASS** (17ms) |
| **Regex Search & Replace** | Project-wide regex search (`foo\\d+`), capture-group replace (`item_$1`), and safe `VALIDATION_ERROR` on invalid regex (`[unclosed`) | `tests/runtime.test.ts` | **PASS** (31ms) |
| **TS/JS Language Tooling** | Syntactic & semantic TypeScript diagnostics, Hover type info, cross-file Go to Definition (`src/main.ts` → `src/math.ts:2`), Document Symbol Outline (`getDocumentSymbols`), Find All References (`getReferences`), and Format Document (`formatDocument`) | `tests/runtime.test.ts` | **PASS** (1,617ms) |
| **Git & Non-Git Folders** | Folder without `.git` reports `isGitRepo: false` cleanly; Git repo stages `a.txt` and commits it while `b.txt` remains unstaged; Git branch listing, create/checkout (`feature/top5`), invalid branch rejection, and commit log (`getLog`) | `tests/runtime.test.ts` | **PASS** (2,370ms) |
| **Interactive Terminal** | Real ConPTY PowerShell spawn (`@lydell/node-pty`), resize (`110x30`), interactive command output (`HEXWRIGHT_PTY_ALIVE`) | `tests/runtime.test.ts` | **PASS** (792ms) |
| **Isolated Task Runner** | Env allowlist hides `OPENAI_API_KEY`; `HEXWRIGHT_NETWORK_DISABLED=1`; captures real exit codes (`0` and `3`); cancels running child process cleanly | `tests/runtime.test.ts` | **PASS** (588ms) |
| **Provider Compatibility** | Custom URL prefix preservation (`/custom/prefix/v1/chat/completions`), OpenAI streaming & non-streaming, streamed tool calls, missing `/models` fallback, unknown usage reporting, invalid key `PROVIDER_AUTH_ERROR`, pre-response transient 503 retry, mid-stream disconnect `PROVIDER_STREAM_INTERRUPTED` preserving partial output, Anthropic Messages streaming & `tool_use`, custom third-party wire protocol adapter, strict `OFFLINE_BLOCKED`, text-only patch parser | `tests/providers.test.ts` | **PASS** (10/10, 488ms) |
| **SQLite, Vault & Recovery** | Schema migrations (`v2`), two independent workspaces preserve distinct providers & permissions after restart, API keys & secret headers never appear in plaintext SQLite / chat logs / exported settings JSON, restart recovery marks active runs & tasks `interrupted` without replaying commands | `tests/storage.test.ts` | **PASS** (2/2, 58ms) |
| **Malvek Agent & Two-File Regression** | Seeded two-file regression (`src/pricing.mjs` + `src/invoice.mjs`) fails initially → Ask cites exact file & line ranges → Build fixes both files and runs real Node test (`exitCode: 0`, `ALL_FIXTURE_TESTS_PASSED`) → developer makes later unrelated edit (`EUR-HUMAN-EDIT`) → Selective Undo reverts only Malvek's fix while preserving the unrelated human edit | `tests/core.test.ts` | **PASS** (1,017ms) |
| **Concurrency, WAL & Policy** | Overlapping user edit opens conflict before writing disk; simulated mid-apply crash rolls back earlier written files from WAL checkpoint; `read-only` mode denies `propose_patch`; duplicate tool calls deduplicated; text-only model generates reviewable patch; local-to-hosted switch requires explicit confirmation after payload preview; Stop cancels active streaming run | `tests/core.test.ts` | **PASS** (3/3, 1,348ms) |

---

## 3. Packaged Desktop Application E2E Verification (Playwright + `Hexwright.exe`)

Command executed:
```powershell
$env:HEXWRIGHT_E2E_PACKAGED='1'; node scripts/run-e2e.mjs
```
Observed result: **PASS (exit 0)** against `release/win-unpacked/Hexwright.exe`.

Verified inside the live desktop window:
1. Launched packaged `Hexwright.exe` with `contextIsolation: true`, `nodeIntegration: false`, and Electron `safeStorage` credential vault (`Vault: electron-safe-storage`).
2. Opened a fixture folder containing spaces and Unicode (`fixture repo café`), browsed `src/pricing.mjs`, and verified syntax-highlighted Monaco rendering before configuring any AI provider.
3. Opened **Settings → Models & Providers**, added a local server profile, ran synthetic **Test Connection** (`Connection verified`).
4. Ran **Ask** mode about `applyDiscount`, received streamed explanation with clickable `src/pricing.mjs:4-6` citation pill.
5. Ran **Build** mode, reviewed the side-by-side Monaco DiffEditor & hunk selector (`Hunk #1 (L2→L2)`), clicked **Apply Selected Hunks**, verified the fix was written to disk while preserving `TAX_REGION = "US-KEEP"`.
6. Executed `node test.mjs` from the **Agent Task Output** panel inside the packaged desktop UI and observed `DESKTOP_E2E_TEST_PASSED` and `PASSED (exit 0)`.
7. Toggled theme from **Liquid Glass Dark** to **Liquid Glass Light** (`data-theme="glass-light"`), verified instant visual switch across chrome, Monaco DiffEditor, and xterm.js terminal.
8. Clicked **Undo Agent Patch**, verified `src/pricing.mjs` reverted to `subtotal + subtotal` while preserving `TAX_REGION = "US-KEEP"`.
9. Verified the **Git** sidebar cleanly displays non-Git folder state (`No Git metadata`), verified **Settings → Appearance & General** displays both Liquid Glass theme cards, and verified **Quick Open (`Ctrl+P`)**, **Symbol Outline (`Ctrl+Shift+O`)** listing `applyDiscount`, **Breadcrumbs**, **Inline Edit Bar (`Ctrl+K`)**, **Multi-Terminal Tabs (`Shell 1` + `Shell 2`)**, and **Command Palette (`Ctrl+Shift+P`)**.

Visual evidence captured during packaged desktop run:
- `docs/screenshots/hexwright-glass-dark.png` (Liquid Glass Dark workbench + Monaco + Malvek + ConPTY terminal)
- `docs/screenshots/hexwright-diff-review-dark.png` (Liquid Glass Dark Patch & Hunk Diff Review)
- `docs/screenshots/hexwright-glass-light.png` (Liquid Glass Light Diff Review + Agent Task Output `PASSED (exit 0)` + Undo)
- `docs/screenshots/hexwright-settings-glass-light.png` (Liquid Glass Light Settings Sheet + Theme Cards)

### Visible Before/After Diff from Regression Fixture

```diff
--- a/src/pricing.mjs
+++ b/src/pricing.mjs
@@ -1,6 +1,6 @@
 // USER NOTE: unrelated work in progress
 export const TAX_REGION = "US-KEEP";

 export function applyDiscount(subtotal, percent) {
-  return subtotal + subtotal * (percent / 100);
+  return subtotal - subtotal * (percent / 100);
 }
```

---

## 4. Live Model Verification Runs

### 4A. Live Offline Local GGUF Run (`llama.cpp`) — **PASSED**

Command executed:
```powershell
npm run test:live-local
```

- **Strict Offline Mode**: Enabled (`offlineMode: true`, non-loopback requests blocked with `OFFLINE_BLOCKED`)
- **Managed Runtime**: `C:\Users\sajja\alizia-runtime\llama-b12532\llama-server.exe` (bound to `127.0.0.1:<ephemeral>`)
- **Model Weights**: `C:\Users\sajja\alizia-models\Qwen3-4B-GGUF\Qwen3-4B-Q4_K_M.gguf` (2.5 GB, Q4_K_M)
- **Hardware / OS**: Intel Arc 140V (8 GB, `gpuLayers: 99`, `usingCpuFallback: false`), 15.5 GB RAM, Windows 11 Home `10.0.26300`
- **Observed Latency**:
  - Model load to `/health` ready: **5,639 ms**
  - Ask (selected code `src/calc.mjs:4-6`): **10,315 ms**
  - Build (text-only patch proposal): **17,469 ms**
- **Observed Outcome**:
  - Pre-fix test exited non-zero (`1`).
  - Applied model-generated patch cleanly; post-fix repository test exited **`0`** (`LOCAL_OFFLINE_TEST_PASSED`).
  - Selective undo restored original buggy line while preserving unrelated user constant `KEEP_USER_EDIT`.

### 4B. Live Hosted Provider Run — **PENDING (Missing Credential)**

- **Status**: **Pending external prerequisite**
- **Reason**: No hosted provider API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.) is configured in the environment. Both the OpenAI-compatible Chat Completions adapter and Anthropic Messages adapter passed full deterministic wire-protocol conformance tests (`tests/providers.test.ts`) covering streaming, non-streaming, custom URL prefixes, tool calls, auth errors, retries, and disconnection.
- **How to complete**: Launch Hexwright, open **Settings → Models & Providers**, add an OpenAI-compatible or Anthropic profile with a valid API key, click **Test Connection**, and repeat the Ask → Build → Apply → Test → Undo workflow on a repository.

### 4C. Clean Windows Machine Installation Check — **PENDING (External Machine)**

- **Status**: **Pending external prerequisite**
- **Reason**: `release/Hexwright-Setup-1.0.0-x64.exe` was built and `release/win-unpacked/Hexwright.exe` was verified end-to-end on this Windows 11 host; interactive installation on a separate clean Windows machine remains to be run manually by double-clicking `release/Hexwright-Setup-1.0.0-x64.exe`.
