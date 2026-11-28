import * as monaco from 'monaco-editor';

export type VimModeState = 'NORMAL' | 'INSERT' | 'VISUAL';

export interface VimControllerHandle {
  dispose(): void;
}

/**
 * Lightweight, zero-dependency modal Vim controller for Monaco Editor.
 * Supports NORMAL / INSERT / VISUAL modes, motions (h/j/k/l, w/b/0/$, gg/G),
 * edits (i/a/I/A/o/O/x/dd/yy/p/u), and :w save callback.
 */
export function attachVimController(
  editor: monaco.editor.IStandaloneCodeEditor,
  callbacks: {
    onModeChange: (mode: VimModeState, pendingCmd: string) => void;
    onSave: () => void;
  }
): VimControllerHandle {
  let mode: VimModeState = 'NORMAL';
  let pendingKey = '';
  let yankRegister = '';
  let visualAnchor: monaco.Position | null = null;

  const setMode = (next: VimModeState, pending = '') => {
    mode = next;
    pendingKey = pending;
    editor.updateOptions({
      cursorStyle: next === 'INSERT' ? 'line' : 'block'
    });
    callbacks.onModeChange(mode, pendingKey);
  };

  setMode('NORMAL');

  const moveCursor = (lineDelta: number, colDelta: number) => {
    const pos = editor.getPosition();
    const model = editor.getModel();
    if (!pos || !model) return;
    const nextLine = Math.max(1, Math.min(model.getLineCount(), pos.lineNumber + lineDelta));
    const maxCol = Math.max(1, model.getLineMaxColumn(nextLine));
    const nextCol = Math.max(1, Math.min(maxCol, pos.column + colDelta));
    if (mode === 'VISUAL' && visualAnchor) {
      editor.setSelection(new monaco.Selection(visualAnchor.lineNumber, visualAnchor.column, nextLine, nextCol));
    } else {
      editor.setPosition({ lineNumber: nextLine, column: nextCol });
    }
    editor.revealPositionInCenterIfOutsideViewport({ lineNumber: nextLine, column: nextCol });
  };

  const disposable = editor.onKeyDown((e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) {
      if (e.ctrlKey && e.browserEvent.key.toLowerCase() === 'r' && mode === 'NORMAL') {
        e.preventDefault();
        e.stopPropagation();
        editor.trigger('vim', 'redo', null);
      }
      return;
    }

    const key = e.browserEvent.key;

    if (key === 'Escape') {
      if (mode !== 'NORMAL' || pendingKey) {
        e.preventDefault();
        e.stopPropagation();
        visualAnchor = null;
        setMode('NORMAL', '');
      }
      return;
    }

    if (mode === 'INSERT') return;

    // Command-line mini-buffer (:w)
    if (pendingKey.startsWith(':')) {
      e.preventDefault();
      e.stopPropagation();
      if (key === 'Enter') {
        if (pendingKey === ':w' || pendingKey === ':wq') {
          callbacks.onSave();
        }
        setMode('NORMAL', '');
      } else if (key === 'Backspace') {
        setMode('NORMAL', pendingKey.length > 1 ? pendingKey.slice(0, -1) : '');
      } else if (key.length === 1) {
        setMode('NORMAL', pendingKey + key);
      }
      return;
    }

    if (key.length !== 1) return;
    e.preventDefault();
    e.stopPropagation();

    const model = editor.getModel();
    const pos = editor.getPosition();
    if (!model || !pos) return;

    if (pendingKey === 'g') {
      if (key === 'g') {
        editor.setPosition({ lineNumber: 1, column: 1 });
        editor.revealLine(1);
      }
      setMode(mode, '');
      return;
    }

    if (pendingKey === 'd') {
      if (key === 'd') {
        const lineContent = model.getLineContent(pos.lineNumber);
        yankRegister = `${lineContent}\n`;
        const lineCount = model.getLineCount();
        const range =
          pos.lineNumber < lineCount
            ? new monaco.Range(pos.lineNumber, 1, pos.lineNumber + 1, 1)
            : new monaco.Range(Math.max(1, pos.lineNumber - 1), model.getLineMaxColumn(Math.max(1, pos.lineNumber - 1)), pos.lineNumber, model.getLineMaxColumn(pos.lineNumber));
        editor.executeEdits('vim-dd', [{ range, text: '' }]);
      }
      setMode('NORMAL', '');
      return;
    }

    if (pendingKey === 'y') {
      if (key === 'y') {
        yankRegister = `${model.getLineContent(pos.lineNumber)}\n`;
      }
      setMode('NORMAL', '');
      return;
    }

    switch (key) {
      case 'h':
        moveCursor(0, -1);
        break;
      case 'j':
        moveCursor(1, 0);
        break;
      case 'k':
        moveCursor(-1, 0);
        break;
      case 'l':
        moveCursor(0, 1);
        break;
      case '0':
        editor.setPosition({ lineNumber: pos.lineNumber, column: 1 });
        break;
      case '$':
        editor.setPosition({ lineNumber: pos.lineNumber, column: model.getLineMaxColumn(pos.lineNumber) });
        break;
      case 'w':
        editor.trigger('vim', 'cursorWordStartRight', null);
        break;
      case 'b':
        editor.trigger('vim', 'cursorWordStartLeft', null);
        break;
      case 'G': {
        const last = model.getLineCount();
        editor.setPosition({ lineNumber: last, column: 1 });
        editor.revealLine(last);
        break;
      }
      case 'g':
        setMode(mode, 'g');
        break;
      case 'd':
        setMode('NORMAL', 'd');
        break;
      case 'y':
        setMode('NORMAL', 'y');
        break;
      case ':':
        setMode('NORMAL', ':');
        break;
      case 'i':
        setMode('INSERT');
        break;
      case 'a':
        moveCursor(0, 1);
        setMode('INSERT');
        break;
      case 'I':
        editor.setPosition({ lineNumber: pos.lineNumber, column: 1 });
        setMode('INSERT');
        break;
      case 'A':
        editor.setPosition({ lineNumber: pos.lineNumber, column: model.getLineMaxColumn(pos.lineNumber) });
        setMode('INSERT');
        break;
      case 'o': {
        const endCol = model.getLineMaxColumn(pos.lineNumber);
        editor.executeEdits('vim-o', [{ range: new monaco.Range(pos.lineNumber, endCol, pos.lineNumber, endCol), text: '\n' }]);
        editor.setPosition({ lineNumber: pos.lineNumber + 1, column: 1 });
        setMode('INSERT');
        break;
      }
      case 'O': {
        editor.executeEdits('vim-O', [{ range: new monaco.Range(pos.lineNumber, 1, pos.lineNumber, 1), text: '\n' }]);
        editor.setPosition({ lineNumber: pos.lineNumber, column: 1 });
        setMode('INSERT');
        break;
      }
      case 'x': {
        const maxCol = model.getLineMaxColumn(pos.lineNumber);
        if (pos.column < maxCol) {
          editor.executeEdits('vim-x', [
            { range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column + 1), text: '' }
          ]);
        }
        break;
      }
      case 'p': {
        if (yankRegister) {
          const endCol = model.getLineMaxColumn(pos.lineNumber);
          const text = yankRegister.endsWith('\n') ? `\n${yankRegister.slice(0, -1)}` : yankRegister;
          editor.executeEdits('vim-p', [{ range: new monaco.Range(pos.lineNumber, endCol, pos.lineNumber, endCol), text }]);
        }
        break;
      }
      case 'u':
        editor.trigger('vim', 'undo', null);
        break;
      case 'v':
        visualAnchor = pos;
        setMode('VISUAL');
        break;
      default:
        break;
    }
  });

  return {
    dispose: () => {
      disposable.dispose();
      editor.updateOptions({ cursorStyle: 'line' });
    }
  };
}
