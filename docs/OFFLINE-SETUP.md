# Hexwright Offline & Local GGUF Setup Guide

Hexwright bundles all UI assets (React, Monaco Editor workers, and xterm.js) locally inside the desktop application so no CDN or external network access is needed at runtime.

## Option A: Managed Local GGUF Model File (`llama.cpp`)

Prepare the runtime and model weights **before** disabling external network access:

1. **Install a verified `llama.cpp` server binary** (`llama-server.exe` on Windows):
   - Download an official release archive from the `ggml-org/llama.cpp` releases matching your hardware (CPU/Vulkan/CUDA/SYCL) and verify its SHA-256 checksum.
   - Extract `llama-server.exe` and its companion DLLs into one of the auto-detected locations (or any folder of your choice):
     - `%USERPROFILE%\.hexwright\runtime\`
     - `%LOCALAPPDATA%\Hexwright\runtime\`
     - Or set `HEXWRIGHT_LLAMA_SERVER=C:\path\to\llama-server.exe`

2. **Download a compatible `.gguf` model file**:
   - Place the quantized GGUF weights (for example `Qwen3-4B-Q4_K_M.gguf`) in `%USERPROFILE%\.hexwright\models\` or any local directory.

3. **Configure in Hexwright**:
   - Open **Settings → Models & Providers → + GGUF**.
   - Select **Managed Local GGUF File (llama.cpp)**.
   - Choose your `llama-server.exe` path and `.gguf` file path (or pick from the auto-detected list under **Settings → Local GGUF Runtime**).
   - Set **Context Size** (e.g. `4096` or `8192`), **CPU Threads**, and **Prefer GPU acceleration** (Hexwright automatically falls back to CPU `-ngl 0` if GPU VRAM allocation fails and surfaces readable memory diagnostics).
   - Save the profile and click **Load Model** (or **Test Connection**).

4. **Enable Strict Offline Mode**:
   - Open **Settings → Appearance & General** and enable **Strict Offline Mode**.
   - While Offline Mode is enabled, Hexwright refuses all non-loopback network requests (`OFFLINE_BLOCKED`) while keeping `127.0.0.1` local inference, file editing, diagnostics, Git, terminal, patching, undo, and local tests fully operational.

## Option B: Running Local Model Server (Ollama, LM Studio, llama.cpp server)

1. Start your local server on loopback (e.g. `http://127.0.0.1:11434/v1` for Ollama or `http://127.0.0.1:1234/v1` for LM Studio).
2. In **Settings → Models & Providers → New Profile**, select **Running Local Server**.
3. Enter the loopback Base URL and exact Model ID (manual entry works even if `/models` discovery is unavailable). Leave the API Key blank for keyless local operation.
4. Click **Save** and **Test Connection**.
