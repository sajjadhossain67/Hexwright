import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

let initialized = false;

export function initMonacoOffline(): void {
  if (initialized) return;
  initialized = true;

  (self as unknown as { MonacoEnvironment?: { getWorker: (_id: string, label: string) => Worker } }).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === 'json') return new jsonWorker();
      if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
      if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
      if (label === 'typescript' || label === 'javascript') return new tsWorker();
      return new editorWorker();
    }
  };

  monaco.editor.defineTheme('hexwright-glass-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6e788a', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'df6d80', fontStyle: 'bold' },
      { token: 'string', foreground: '8bd5a8' },
      { token: 'number', foreground: 'e8b468' },
      { token: 'type', foreground: '8ab8ff' },
      { token: 'identifier', foreground: 'eef1f7' }
    ],
    colors: {
      'editor.background': '#11141a',
      'editor.foreground': '#eef1f7',
      'editorLineNumber.foreground': '#555e6e',
      'editorLineNumber.activeForeground': '#c9465b',
      'editor.selectionBackground': '#a82e4244',
      'editor.lineHighlightBackground': '#ffffff08',
      'editorCursor.foreground': '#d8556a',
      'editorGutter.background': '#11141a',
      'diffEditor.insertedTextBackground': '#4cc38a22',
      'diffEditor.removedTextBackground': '#ef4d5622'
    }
  });

  monaco.editor.defineTheme('hexwright-glass-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '758094', fontStyle: 'italic' },
      { token: 'keyword', foreground: '962034', fontStyle: 'bold' },
      { token: 'string', foreground: '186e46' },
      { token: 'number', foreground: 'a35e08' },
      { token: 'type', foreground: '1c54b8' },
      { token: 'identifier', foreground: '141821' }
    ],
    colors: {
      'editor.background': '#fbfcfe',
      'editor.foreground': '#141821',
      'editorLineNumber.foreground': '#8e98aa',
      'editorLineNumber.activeForeground': '#8e1f32',
      'editor.selectionBackground': '#8e1f3228',
      'editor.lineHighlightBackground': '#0f172a08',
      'editorCursor.foreground': '#8e1f32',
      'editorGutter.background': '#fbfcfe',
      'diffEditor.insertedTextBackground': '#16794c1d',
      'diffEditor.removedTextBackground': '#c823331d'
    }
  });
}
