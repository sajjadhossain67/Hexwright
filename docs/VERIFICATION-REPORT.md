# Hexwright Verification Report

**Date**: 2026-11-28
**Environment**: Microsoft Windows 11 Home `10.0.26300` (x64) · 15.5 GB RAM · Intel(R) Arc(TM) 140V GPU (8 GB) · Node.js `v26.13.1` · npm `11.20.0` · Electron `35.7.5` · Git `2.51.2.windows.1`

---

## 1. Release Artifacts & Launch Commands

| Artifact / Command | Path / Command | Status |
|---|---|---|
| Windows NSIS Installer | `release/Hexwright-Setup-1.0.0-x64.exe` (100,560,343 bytes) | **Built & Verified** |
| Packaged Desktop Executable | `release/win-unpacked/Hexwright.exe` (201,233,408 bytes) | **Launched & E2E Verified (0 console/page errors + verified standalone outside repo)** |
| Malvek CLI Entry Point | `apps/cli/dist/index.js` (`malvek` / `npm run cli -- ...`) | **Built & Verified** |
| Development Launch | `npm run build && npm run dev` | **Verified** |
| Package Windows Installer | `$env:CSC_IDENTITY_AUTO_DISCOVERY='false'; npm run dist:win -w @hexwright/desktop` | **Verified (exit 0)** |
| Lockfile | `package-lock.json` | **Generated & Committed** |
| SQLite Migrations | `packages/storage/src/migrations.ts` (`001_initial_schema`, `002_retention_and_indexes`, `003_workflows_schema`) | **Verified** |

---

## 2. Deterministic CI Verification Matrix

Command executed:
```powershell
npm run build:packages; npm test
```
Observed result: **7 test files passed, 38 / 38 tests passed (including 10,400+ fuzz, security, concurrency & boundary cases across all 10 service layers in `tests/stress-10k.test.ts`, 63.23s)**, strict TypeScript compilation across all 8 workspace packages (`contracts`, `storage`, `providers`, `runtime`, `core`, `cli`, `workbench`, `desktop`) and Vite offline renderer bundle (2,688 modules, Monaco workers + xterm.js bundled locally with zero CDN calls) exited `0`.

| Acceptance Area | Verification Check | Suite / Test | Observed Result |
|---|---|---|---|
| **Editor & FS Sandbox** | Reject path traversal outside workspace root (`PATH_OUTSIDE_WORKSPACE`); read/write Windows paths with spaces & Unicode (`café résumé/hello world.ts`); external disk edit to dirty buffer returns `FILE_CONFLICT` | `tests/runtime.test.ts` | **PASS** |
| **Regex Search & Replace** | Project-wide regex search (`foo\\d+`), capture-group replace (`item_$1`), and safe `VALIDATION_ERROR` on invalid regex (`[unclosed`) | `tests/runtime.test.ts` | **PASS** |
| **TS/JS Language Tooling** | Syntactic & semantic TypeScript diagnostics, Hover type info, cross-file Go to Definition (`src/main.ts` → `src/math.ts:2`), Document Symbol Outline (`getDocumentSymbols`), Find All References (`getReferences`), and Format Document (`formatDocument`) | `tests/runtime.test.ts` | **PASS** (2,066ms) |
| **Git & Non-Git Folders** | Folder without `.git` reports `isGitRepo: false` cleanly; Git repo stages `a.txt` and commits it while `b.txt` remains unstaged; Git branch listing, create/checkout (`feature/top5`), invalid branch rejection, and commit log (`getLog`) | `tests/runtime.test.ts` | **PASS** (5,292ms) |
| **Interactive Terminal** | Real ConPTY PowerShell spawn (`@lydell/node-pty`), resize (`110x30`), interactive command output (`HEXWRIGHT_PTY_ALIVE`) | `tests/runtime.test.ts` | **PASS** (1,454ms) |
| **Isolated Task Runner** | Env allowlist hides `OPENAI_API_KEY`; `HEXWRIGHT_NETWORK_DISABLED=1`; captures real exit codes (`0` and `3`); cancels running child process cleanly | `tests/runtime.test.ts` | **PASS** (1,328ms) |
| **Provider Compatibility & Multimodal Matrix** | Custom URL prefix preservation (`/custom/prefix/v1/chat/completions`), Azure `?api-version=` query param preservation, full-URL deduplication, OpenAI streaming & non-streaming, streamed tool calls, missing `/models` fallback, unknown usage reporting, invalid key `PROVIDER_AUTH_ERROR`, pre-response transient 503 retry, mid-stream disconnect `PROVIDER_STREAM_INTERRUPTED` preserving partial output, Anthropic Messages streaming & `tool_use`, custom third-party wire protocol adapter, strict `OFFLINE_BLOCKED`, text-only patch parser, multimodal `imageInput` vision payloads on OpenAI & Anthropic with safe text-only fallback | `tests/providers.test.ts` | **PASS** (11/11, 471ms) |
| **SQLite, Vault & Recovery** | Schema migrations (`v3`), two independent workspaces preserve distinct providers & permissions after restart, API keys & secret headers retained across profile edits, `clearApiKey` removes vault key, zero plaintext secrets in SQLite / chat logs / exported settings JSON, restart recovery marks active runs & tasks `interrupted` without replaying commands | `tests/storage.test.ts` | **PASS** (2/2, 137ms) |
| **Malvek Agent & Two-File Regression** | Seeded two-file regression (`src/pricing.mjs` + `src/invoice.mjs`) fails initially → Ask cites exact file & line ranges → Build fixes both files and runs real Node test (`exitCode: 0`, `ALL_FIXTURE_TESTS_PASSED`) → developer makes later unrelated edit (`EUR-HUMAN-EDIT`) → Selective Undo reverts only Malvek's fix while preserving the unrelated human edit | `tests/core.test.ts` | **PASS** (879ms) |
| **Concurrency, WAL & Policy** | Overlapping user edit opens conflict before writing disk; simulated mid-apply crash rolls back earlier written files from WAL checkpoint; `read-only` mode denies `propose_patch`; duplicate tool calls deduplicated; text-only model generates reviewable patch; local-to-hosted switch requires explicit confirmation after payload preview; Stop cancels active streaming run | `tests/core.test.ts` | **PASS** (3/3, 1,255ms) |
| **Customization, Trust, Hooks & MCP** | Scoped instructions (`.hexwright/INSTRUCTIONS.md`, `AGENTS.md`, `CLAUDE.md`), `.hexwright/skills/*/SKILL.md`, `.hexwright/hooks.json` with persistent disabled state across restart, Workspace Trust gating local stdio JSON-RPC 2.0 MCP server (`APPROVAL_DENIED` untrusted → real `tools/list` + `tools/call` when trusted) | `tests/workflows.test.ts` | **PASS** (1,292ms) |
| **Repeatable Scheduled Jobs** | Durable SQLite scheduler with `skip` / `run-once` / `catch-up` missed-run policies and atomic `UNIQUE(job_id, occurrence_key)` deduplication across two concurrent `HexwrightBackend` instances | `tests/workflows.test.ts` | **PASS** (343ms) |
| **Inline Tab Completion** | Buffer-version-bound inline completion cancels stale requests on rapid typing (`stale: true`, empty suggestion) and returns only the latest buffer version suggestion | `tests/workflows.test.ts` | **PASS** |
| **Malvek CLI ↔ Desktop Shared Sessions** | Shared SQLite session resume between `malvek` CLI (`apps/cli`) and Desktop backend, SQLite session concurrency lock blocking overlapping mutations/commands, and conversation forking at an earlier turn | `tests/workflows.test.ts` | **PASS** (4,068ms) |
| **Orders App Release Demonstration** | End-to-end two-page Orders app with existing uncommitted user edit: Playwright failure before fix → parallel Git worktree CSV export + read-only keyboard review → anchored comment steering Plan v2 → selective apply preserving uncommitted user edit → unit test `exit 0` → Playwright local preview filter (`paid`) + sort (`desc`) + CSV download assertion & screenshot → Walkthrough artifact → rewind preview & undo → `malvek resume` CLI confirmation | `tests/orders-release-demo.test.ts` | **PASS** (6,169ms) |
| **10,000+ Multi-Service Fuzz & Stress Suite** | 10,400+ deterministic cases across all 10 service layers: path sandbox/null-bytes/dot-prefix files (1,000), URL/SSRF loopback/SSE chunking (1,000), universal text patch & `SEARCH/REPLACE` parser (1,000), PatchEngine surgical search-replace/3-way merge/conflicts/selective undo (1,000), credential vault & longest-first prefix-overlap redaction (1,000), Zod IPC & contract validation (1,400), ContextAssembler budget/pinning/exclusions (1,000), SQLite CRUD/dual-instance scheduler dedup/CLI-Desktop session locks (1,000), regex search & TypeScript LanguageRuntime fuzzing (1,000), HTTP error classification & tool argument validation (1,000) | `tests/stress-10k.test.ts` | **PASS** (10/10, 40,921ms) |

---

## 3. Orders Application Release Demonstration Evidence

Executed via `tests/orders-release-demo.test.ts` (`PASS`, 22,874ms) offline against a local HTTP preview server and local Chromium (`chrome.exe`):

1. **Pre-fix Browser Failure**: Clicking `#btn-export-csv` on the Orders page failed the `#export-status` assertion (`status: 'failed'`) and captured console error `CSV export not implemented yet` plus `orders-before-failure.png`.
2. **Parallel Tasks**: Launched Task A (`builder`, isolated Git worktree branch `hexwright/task-*`) and Task B (`reviewer`, read-only with `worktreePath: null`) simultaneously via `Promise.all`.
3. **Anchored Plan Comment**: Commented on Plan v1 anchor `plan-step-1` ("Preserve active sort order (desc/asc) in exported CSV rows"), generating Plan v2 with the comment marked resolved.
4. **Selective Apply Preserving Uncommitted Edit**: Applied only Task A (leaving Task B `completed` / unapplied). Three-way merge against `baseRevision` merged `exportOrdersCsv` while preserving the existing uncommitted line `// UNCOMMITTED USER EDIT: keep warehouse banner note` in `src/orders.mjs`.
5. **Unit Test Verification**: `node test.mjs` exited **`0`** (`ORDERS_CSV_EXPORT_TESTS_PASSED`).
6. **Playwright Filtered & Sorted CSV Download Verification**: Navigated to `/detail.html`, returned to `/`, selected `#status-filter = "paid"` and `#sort-dir = "desc"`, clicked `#btn-export-csv`, captured zero console errors, saved `orders-after-pass.png`, and parsed downloaded `filtered-orders.csv`:
   ```csv
   id,customer,status,amount
   ORD-104,Alan,paid,490
   ORD-103,Ada,paid,320
   ORD-101,Grace,paid,150
   ```
7. **Walkthrough Artifact & Selective Rewind + CLI Resume**: Created a Walkthrough artifact linked to `proposalId`, `taskRunId`, and `browserRunId`, inspected external side effects in `previewRewind`, executed selective undo (restoring original `src/orders.mjs` while keeping `// UNCOMMITTED USER EDIT: keep warehouse banner note`), and reopened the exact session via `malvek resume <sessionId>` (`exitCode: 0`).

---

## 4. Packaged Desktop Application E2E Verification (Playwright + `Hexwright.exe`)

Command executed:
```powershell
$env:HEXWRIGHT_E2E_PACKAGED='1'; node scripts/run-e2e.mjs
```
Observed result: **PASS (exit 0)** against `release/win-unpacked/Hexwright.exe`.

Verified inside the live desktop window:
1. Launched packaged `Hexwright.exe` with `contextIsolation: true`, `nodeIntegration: false`, and Electron `safeStorage` credential vault (`Vault: electron-safe-storage`).
2. Opened a fixture folder containing spaces and Unicode (`fixture repo café`), browsed `src/pricing.mjs`, and verified syntax-highlighted Monaco rendering before configuring any AI provider.
3. Opened **Settings → Models & Providers**, added a custom OpenAI-compatible provider with API key, custom URL prefix (`/custom-auth/v1`), and secret header (`X-Gateway-Secret`), renamed the profile without re-entering secrets, and passed **Test Connection** (`CUSTOM_AUTH_OK`).
4. Added a local server profile (`Local E2E Model`), verified **Test Connection** (`Connection verified`), and switched active providers from Malvek.
5. Ran **Ask** mode about `applyDiscount`, received streamed explanation with clickable `src/pricing.mjs:4-6` citation pill.
6. Ran **Build** mode, reviewed the side-by-side Monaco DiffEditor & hunk selector (`Hunk #1 (L2→L2)`), clicked **Apply Selected Hunks**, verified the fix was written to disk while preserving `TAX_REGION = "US-KEEP"`.
7. Executed `node test.mjs` from the **Agent Task Output** panel inside the packaged desktop UI and observed `DESKTOP_E2E_TEST_PASSED` and `PASSED (exit 0)`.
8. Toggled theme from **Liquid Glass Dark** to **Liquid Glass Light** (`data-theme="glass-light"`), verified instant visual switch across chrome, Monaco DiffEditor, and xterm.js terminal.
9. Clicked **Undo Agent Patch**, verified `src/pricing.mjs` reverted to `subtotal + subtotal` while preserving `TAX_REGION = "US-KEEP"`.
10. Verified **Git** sidebar non-Git folder state (`No Git metadata`), **Settings → Local GGUF Runtime** auto-detected local runtime & weights, **Settings → Appearance** Liquid Glass Dark & Light cards, **Quick Open (`Ctrl+P`)**, **Symbol Outline (`Ctrl+Shift+O`)** listing `applyDiscount`, **Breadcrumbs**, **Inline Edit Bar (`Ctrl+K`)**, **Multi-Terminal Tabs (`Shell 1` + `Shell 2`)**, **Agent Manager Modal** (Inbox, Artifacts, Browser Verify, Automation/Trust/Skills/Hooks/MCP), and **Command Palette (`Ctrl+Shift+P`)**.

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

## 5. Live Model Verification Runs

### 5A. Live Offline Local GGUF Run (`llama.cpp`) — **PASSED**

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

### 5B. Live Hosted Provider Run — **PENDING (Missing Credential)**

- **Status**: **Pending external prerequisite**
- **Reason**: No hosted provider API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.) is configured in the environment. Both the OpenAI-compatible Chat Completions adapter and Anthropic Messages adapter passed full deterministic wire-protocol conformance tests (`tests/providers.test.ts`), and custom API-key + secret-header provider creation/editing/verification passed inside the packaged desktop UI (`scripts/run-e2e.mjs`).
- **How to complete**: Launch Hexwright, open **Settings → Models & Providers**, select any preset or Custom OpenAI-Compatible / Anthropic profile, enter a valid API key, click **Test Connection**, and repeat the Ask → Build → Apply → Test → Undo workflow on a repository.

### 5C. Clean Windows Machine Installation Check — **PENDING (External Machine)**

- **Status**: **Pending external prerequisite**
- **Reason**: `release/Hexwright-Setup-1.0.0-x64.exe` was built and `release/win-unpacked/Hexwright.exe` was verified end-to-end on this Windows 11 host; interactive installation on a separate clean Windows machine remains to be run manually by double-clicking `release/Hexwright-Setup-1.0.0-x64.exe`.
