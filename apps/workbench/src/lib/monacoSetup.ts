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

  // Configure built-in TS/JS workers for modern ESNext + JSX autocomplete while letting
  // Hexwright's backend workspace TypeScript LanguageService own authoritative semantic diagnostics
  const tsCompilerOpts: monaco.languages.typescript.CompilerOptions = {
    target: monaco.languages.typescript.ScriptTarget.ESNext,
    module: monaco.languages.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs,
    jsx: monaco.languages.typescript.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
    esModuleInterop: true,
    strict: true
  };
  monaco.languages.typescript.typescriptDefaults.setCompilerOptions(tsCompilerOpts);
  monaco.languages.typescript.javascriptDefaults.setCompilerOptions(tsCompilerOpts);
  monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: false
  });
  monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: false
  });
  monaco.languages.typescript.typescriptDefaults.setEagerModelSync(true);
  monaco.languages.typescript.javascriptDefaults.setEagerModelSync(true);

  monaco.editor.defineTheme('hexwright-glass-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6f7b90', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'e26e82', fontStyle: 'bold' },
      { token: 'string', foreground: '86d9a8' },
      { token: 'number', foreground: 'ebb86c' },
      { token: 'type', foreground: '86b7ff' },
      { token: 'identifier', foreground: 'f0f3f9' }
    ],
    colors: {
      'editor.background': '#0d1016',
      'editor.foreground': '#f0f3f9',
      'editorLineNumber.foreground': '#4f596b',
      'editorLineNumber.activeForeground': '#cf4b61',
      'editor.selectionBackground': '#a42c4048',
      'editor.lineHighlightBackground': '#ffffff07',
      'editorCursor.foreground': '#df5a70',
      'editorGutter.background': '#0d1016',
      'editorWidget.background': '#161a24',
      'editorWidget.border': '#ffffff1e',
      'scrollbarSlider.background': '#ffffff1a',
      'scrollbarSlider.hoverBackground': '#ffffff2e',
      'diffEditor.insertedTextBackground': '#4cc38a24',
      'diffEditor.removedTextBackground': '#ef4d5624',
      'diffEditor.insertedLineBackground': '#4cc38a12',
      'diffEditor.removedLineBackground': '#ef4d5612'
    }
  });

  monaco.editor.defineTheme('hexwright-glass-light', {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '717d92', fontStyle: 'italic' },
      { token: 'keyword', foreground: '962034', fontStyle: 'bold' },
      { token: 'string', foreground: '156f45' },
      { token: 'number', foreground: 'a15c08' },
      { token: 'type', foreground: '1954bd' },
      { token: 'identifier', foreground: '121722' }
    ],
    colors: {
      'editor.background': '#f9fbfe',
      'editor.foreground': '#121722',
      'editorLineNumber.foreground': '#8c96a8',
      'editorLineNumber.activeForeground': '#8e1f32',
      'editor.selectionBackground': '#8e1f3226',
      'editor.lineHighlightBackground': '#0f172a07',
      'editorCursor.foreground': '#8e1f32',
      'editorGutter.background': '#f9fbfe',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#0f172a1c',
      'scrollbarSlider.background': '#0f172a18',
      'scrollbarSlider.hoverBackground': '#0f172a2c',
      'diffEditor.insertedTextBackground': '#15774a1e',
      'diffEditor.removedTextBackground': '#c823331e',
      'diffEditor.insertedLineBackground': '#15774a0f',
      'diffEditor.removedLineBackground': '#c823330f'
    }
  });
}
