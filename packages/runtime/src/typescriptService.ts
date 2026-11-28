import fsSync from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { DiagnosticItem, DocumentSymbol, HoverInfo, SymbolLocation } from '@hexwright/contracts';
import { normalizeRelativePath, resolveWorkspacePath } from './filesystem.js';

interface WorkspaceTsContext {
  rootPath: string;
  service: ts.LanguageService;
  fileVersions: Map<string, number>;
  dirtyOverrides: Map<string, string>;
  trackedFiles: Set<string>;
}

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

export class TypeScriptLanguageRuntime {
  private readonly contexts = new Map<string, WorkspaceTsContext>();

  private getOrCreateContext(workspaceRoot: string): WorkspaceTsContext {
    const resolvedRoot = path.resolve(workspaceRoot);
    const existing = this.contexts.get(resolvedRoot);
    if (existing) {
      this.refreshWorkspaceFiles(existing);
      return existing;
    }

    const fileVersions = new Map<string, number>();
    const dirtyOverrides = new Map<string, string>();
    const trackedFiles = new Set<string>();

    const compilerOptions = this.loadCompilerOptions(resolvedRoot);
    const ctx: WorkspaceTsContext = {
      rootPath: resolvedRoot,
      fileVersions,
      dirtyOverrides,
      trackedFiles,
      service: null as unknown as ts.LanguageService
    };
    this.refreshWorkspaceFiles(ctx);

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...trackedFiles],
      getScriptVersion: (fileName) => String(fileVersions.get(path.resolve(fileName)) ?? 1),
      getScriptSnapshot: (fileName) => {
        const resolved = path.resolve(fileName);
        const override = dirtyOverrides.get(resolved);
        if (override !== undefined) {
          return ts.ScriptSnapshot.fromString(override);
        }
        if (!fsSync.existsSync(resolved)) return undefined;
        return ts.ScriptSnapshot.fromString(fsSync.readFileSync(resolved, 'utf8'));
      },
      getCurrentDirectory: () => resolvedRoot,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories
    };

    ctx.service = ts.createLanguageService(host, ts.createDocumentRegistry());
    this.contexts.set(resolvedRoot, ctx);
    return ctx;
  }

  private loadCompilerOptions(rootPath: string): ts.CompilerOptions {
    const tsconfigPath = ts.findConfigFile(rootPath, ts.sys.fileExists, 'tsconfig.json');
    if (tsconfigPath) {
      const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
      if (!read.error) {
        const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(tsconfigPath));
        return {
          ...parsed.options,
          allowJs: true,
          checkJs: false,
          noEmit: true
        };
      }
    }
    return {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      allowJs: true,
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmit: true
    };
  }

  private refreshWorkspaceFiles(ctx: WorkspaceTsContext): void {
    const walk = (dir: string, depth: number) => {
      if (depth > 6) return;
      let entries: fsSync.Dirent[];
      try {
        entries = fsSync.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'release') {
            continue;
          }
          walk(path.join(dir, entry.name), depth + 1);
        } else if (entry.isFile() && TS_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          const full = path.resolve(dir, entry.name);
          ctx.trackedFiles.add(full);
          if (!ctx.fileVersions.has(full)) ctx.fileVersions.set(full, 1);
        }
      }
    };
    walk(ctx.rootPath, 0);
  }

  private applyDirtyContent(ctx: WorkspaceTsContext, absFile: string, content?: string): void {
    ctx.trackedFiles.add(absFile);
    if (content !== undefined) {
      const prev = ctx.dirtyOverrides.get(absFile);
      if (prev !== content) {
        ctx.dirtyOverrides.set(absFile, content);
        ctx.fileVersions.set(absFile, (ctx.fileVersions.get(absFile) ?? 1) + 1);
      }
    } else if (ctx.dirtyOverrides.has(absFile)) {
      ctx.dirtyOverrides.delete(absFile);
      ctx.fileVersions.set(absFile, (ctx.fileVersions.get(absFile) ?? 1) + 1);
    } else {
      ctx.fileVersions.set(absFile, (ctx.fileVersions.get(absFile) ?? 1) + 1);
    }
  }

  getDiagnostics(workspaceRoot: string, relativePath: string, content?: string): DiagnosticItem[] {
    const absFile = resolveWorkspacePath(workspaceRoot, relativePath);
    if (!TS_EXTENSIONS.has(path.extname(absFile).toLowerCase())) {
      return [];
    }
    const ctx = this.getOrCreateContext(workspaceRoot);
    this.applyDirtyContent(ctx, absFile, content);

    const diagnostics = [
      ...ctx.service.getSyntacticDiagnostics(absFile),
      ...ctx.service.getSemanticDiagnostics(absFile)
    ];

    const program = ctx.service.getProgram();
    const sf = program?.getSourceFile(absFile);

    return diagnostics.map((d) => {
      let startLine = 1;
      let startColumn = 1;
      let endLine = 1;
      let endColumn = 1;
      if (sf && d.start !== undefined) {
        const startPos = sf.getLineAndCharacterOfPosition(d.start);
        const endPos = sf.getLineAndCharacterOfPosition(d.start + (d.length ?? 1));
        startLine = startPos.line + 1;
        startColumn = startPos.character + 1;
        endLine = endPos.line + 1;
        endColumn = endPos.character + 1;
      }
      const severity =
        d.category === ts.DiagnosticCategory.Error
          ? 'error'
          : d.category === ts.DiagnosticCategory.Warning
            ? 'warning'
            : 'info';
      return {
        relativePath: normalizeRelativePath(path.relative(ctx.rootPath, absFile)),
        startLine,
        startColumn,
        endLine,
        endColumn,
        severity,
        code: d.code,
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        source: 'typescript'
      };
    });
  }

  getDefinition(
    workspaceRoot: string,
    relativePath: string,
    line: number,
    column: number,
    content?: string
  ): SymbolLocation[] {
    const absFile = resolveWorkspacePath(workspaceRoot, relativePath);
    if (!TS_EXTENSIONS.has(path.extname(absFile).toLowerCase())) return [];
    const ctx = this.getOrCreateContext(workspaceRoot);
    this.applyDirtyContent(ctx, absFile, content);

    const program = ctx.service.getProgram();
    const sf = program?.getSourceFile(absFile);
    if (!sf) return [];

    const position = sf.getPositionOfLineAndCharacter(Math.max(0, line - 1), Math.max(0, column - 1));
    const defs = ctx.service.getDefinitionAtPosition(absFile, position);
    if (!defs) return [];

    const results: SymbolLocation[] = [];
    for (const def of defs) {
      const targetAbs = path.resolve(def.fileName);
      const rel = path.relative(ctx.rootPath, targetAbs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const targetSf = program?.getSourceFile(targetAbs);
      if (!targetSf) continue;
      const start = targetSf.getLineAndCharacterOfPosition(def.textSpan.start);
      const end = targetSf.getLineAndCharacterOfPosition(def.textSpan.start + def.textSpan.length);
      const lineText = targetSf.text.split(/\r?\n/)[start.line] ?? '';
      results.push({
        relativePath: normalizeRelativePath(rel),
        line: start.line + 1,
        column: start.character + 1,
        endLine: end.line + 1,
        endColumn: end.character + 1,
        preview: lineText.trim()
      });
    }
    return results;
  }

  getHover(
    workspaceRoot: string,
    relativePath: string,
    line: number,
    column: number,
    content?: string
  ): HoverInfo | null {
    const absFile = resolveWorkspacePath(workspaceRoot, relativePath);
    if (!TS_EXTENSIONS.has(path.extname(absFile).toLowerCase())) return null;
    const ctx = this.getOrCreateContext(workspaceRoot);
    this.applyDirtyContent(ctx, absFile, content);

    const program = ctx.service.getProgram();
    const sf = program?.getSourceFile(absFile);
    if (!sf) return null;

    const position = sf.getPositionOfLineAndCharacter(Math.max(0, line - 1), Math.max(0, column - 1));
    const info = ctx.service.getQuickInfoAtPosition(absFile, position);
    if (!info) return null;

    return {
      contents: ts.displayPartsToString(info.displayParts),
      documentation: ts.displayPartsToString(info.documentation) || undefined
    };
  }

  getDocumentSymbols(workspaceRoot: string, relativePath: string, content?: string): DocumentSymbol[] {
    const absFile = resolveWorkspacePath(workspaceRoot, relativePath);
    if (!TS_EXTENSIONS.has(path.extname(absFile).toLowerCase())) return [];
    const ctx = this.getOrCreateContext(workspaceRoot);
    this.applyDirtyContent(ctx, absFile, content);

    const program = ctx.service.getProgram();
    const sf = program?.getSourceFile(absFile);
    if (!sf) return [];

    const navTree = ctx.service.getNavigationTree(absFile);
    const out: DocumentSymbol[] = [];

    const visit = (node: ts.NavigationTree, container?: string) => {
      const isSyntheticRoot =
        !node.text ||
        node.text === '<global>' ||
        node.kind === 'module' ||
        node.kind === 'script';
      if (!isSyntheticRoot && node.spans[0]) {
        const span = node.spans[0];
        const start = sf.getLineAndCharacterOfPosition(span.start);
        const end = sf.getLineAndCharacterOfPosition(span.start + span.length);
        out.push({
          name: node.text,
          kind: node.kind,
          line: start.line + 1,
          column: start.character + 1,
          endLine: end.line + 1,
          containerName: container
        });
      }
      const nextContainer = !isSyntheticRoot ? node.text : container;
      for (const child of node.childItems ?? []) {
        visit(child, nextContainer);
      }
    };

    visit(navTree);
    return out;
  }

  getReferences(
    workspaceRoot: string,
    relativePath: string,
    line: number,
    column: number,
    content?: string
  ): SymbolLocation[] {
    const absFile = resolveWorkspacePath(workspaceRoot, relativePath);
    if (!TS_EXTENSIONS.has(path.extname(absFile).toLowerCase())) return [];
    const ctx = this.getOrCreateContext(workspaceRoot);
    this.applyDirtyContent(ctx, absFile, content);

    const program = ctx.service.getProgram();
    const sf = program?.getSourceFile(absFile);
    if (!sf) return [];

    const position = sf.getPositionOfLineAndCharacter(Math.max(0, line - 1), Math.max(0, column - 1));
    const refs = ctx.service.findReferences(absFile, position);
    if (!refs) return [];

    const results: SymbolLocation[] = [];
    const seen = new Set<string>();
    for (const group of refs) {
      for (const ref of group.references) {
        const targetAbs = path.resolve(ref.fileName);
        const rel = path.relative(ctx.rootPath, targetAbs);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        const targetSf = program?.getSourceFile(targetAbs);
        if (!targetSf) continue;
        const start = targetSf.getLineAndCharacterOfPosition(ref.textSpan.start);
        const end = targetSf.getLineAndCharacterOfPosition(ref.textSpan.start + ref.textSpan.length);
        const normRel = normalizeRelativePath(rel);
        const key = `${normRel}:${start.line}:${start.character}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const lineText = targetSf.text.split(/\r?\n/)[start.line] ?? '';
        results.push({
          relativePath: normRel,
          line: start.line + 1,
          column: start.character + 1,
          endLine: end.line + 1,
          endColumn: end.character + 1,
          preview: lineText.trim()
        });
      }
    }
    return results;
  }

  formatDocument(workspaceRoot: string, relativePath: string, content: string, tabSize = 2): string {
    const absFile = resolveWorkspacePath(workspaceRoot, relativePath);
    const ext = path.extname(absFile).toLowerCase();
    if (ext === '.json') {
      try {
        return JSON.stringify(JSON.parse(content), null, tabSize) + '\n';
      } catch {
        return content;
      }
    }
    if (!TS_EXTENSIONS.has(ext)) return content;

    const ctx = this.getOrCreateContext(workspaceRoot);
    this.applyDirtyContent(ctx, absFile, content);
    const edits = ctx.service.getFormattingEditsForDocument(absFile, {
      indentSize: tabSize,
      tabSize,
      convertTabsToSpaces: true,
      newLineCharacter: '\n',
      indentStyle: ts.IndentStyle.Smart,
      insertSpaceAfterCommaDelimiter: true,
      insertSpaceAfterSemicolonInForStatements: true,
      insertSpaceBeforeAndAfterBinaryOperators: true,
      insertSpaceAfterKeywordsInControlFlowStatements: true,
      insertSpaceAfterFunctionKeywordForAnonymousFunctions: true,
      placeOpenBraceOnNewLineForFunctions: false,
      placeOpenBraceOnNewLineForControlBlocks: false
    });

    if (!edits || edits.length === 0) return content;
    let formatted = content;
    for (const edit of [...edits].sort((a, b) => b.span.start - a.span.start)) {
      formatted =
        formatted.slice(0, edit.span.start) +
        edit.newText +
        formatted.slice(edit.span.start + edit.span.length);
    }
    return formatted;
  }

  disposeWorkspace(workspaceRoot: string): void {
    const resolved = path.resolve(workspaceRoot);
    const ctx = this.contexts.get(resolved);
    if (ctx) {
      ctx.service.dispose();
      this.contexts.delete(resolved);
    }
  }
}
