import path from 'node:path';
import chokidar, { FSWatcher } from 'chokidar';
import { normalizeRelativePath } from './filesystem.js';

export type FileChangeCallback = (event: {
  workspaceId: string;
  relativePath: string;
  event: 'add' | 'change' | 'unlink';
}) => void;

export class WorkspaceWatcher {
  private readonly watchers = new Map<string, FSWatcher>();

  watch(workspaceId: string, workspaceRoot: string, onChange: FileChangeCallback): void {
    this.unwatch(workspaceId);
    const resolvedRoot = path.resolve(workspaceRoot);
    const watcher = chokidar.watch(resolvedRoot, {
      ignored: (p: string) => {
        const norm = p.replace(/\\/g, '/');
        return (
          norm.includes('/.git/') ||
          norm.endsWith('/.git') ||
          norm.includes('/node_modules/') ||
          norm.includes('.hexwright-tmp-')
        );
      },
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 50 }
    });

    const emit = (ev: 'add' | 'change' | 'unlink', filePath: string) => {
      const rel = normalizeRelativePath(path.relative(resolvedRoot, filePath));
      if (!rel || rel.startsWith('..')) return;
      onChange({ workspaceId, relativePath: rel, event: ev });
    };

    watcher.on('add', (p) => emit('add', p));
    watcher.on('change', (p) => emit('change', p));
    watcher.on('unlink', (p) => emit('unlink', p));
    this.watchers.set(workspaceId, watcher);
  }

  unwatch(workspaceId: string): void {
    const existing = this.watchers.get(workspaceId);
    if (existing) {
      void existing.close();
      this.watchers.delete(workspaceId);
    }
  }

  closeAll(): void {
    for (const id of this.watchers.keys()) {
      this.unwatch(id);
    }
  }
}
