import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, WorkbenchEvent } from '@hexwright/contracts';

const ALLOWED_INVOKE_CHANNELS = new Set<string>(
  Object.values(IPC_CHANNELS).filter((ch) => ch !== IPC_CHANNELS.EVENT_STREAM)
);

const api = {
  invoke: async <T = unknown>(channel: string, payload?: unknown): Promise<T> => {
    if (!ALLOWED_INVOKE_CHANNELS.has(channel)) {
      throw new Error(`Blocked unauthorized IPC channel: ${channel}`);
    }
    const response = (await ipcRenderer.invoke(channel, payload)) as
      | { ok: true; data: T }
      | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };
    if (!response.ok) {
      const err = new Error(response.error.message) as Error & {
        code?: string;
        details?: Record<string, unknown>;
      };
      err.code = response.error.code;
      err.details = response.error.details;
      throw err;
    }
    return response.data;
  },
  onEvent: (listener: (event: WorkbenchEvent) => void): (() => void) => {
    const wrapped = (_ipcEvent: Electron.IpcRendererEvent, data: WorkbenchEvent) => {
      listener(data);
    };
    ipcRenderer.on(IPC_CHANNELS.EVENT_STREAM, wrapped);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_STREAM, wrapped);
    };
  }
};

contextBridge.exposeInMainWorld('hexwright', api);
