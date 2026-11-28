import React, { useEffect, useMemo, useState } from 'react';
import { FileCode, Hash } from 'lucide-react';
import { DocumentSymbol } from '@hexwright/contracts';

interface QuickOpenModalProps {
  mode: 'files' | 'symbols' | null;
  files: string[];
  recentFiles: string[];
  symbols: DocumentSymbol[];
  activeFile: string | null;
  onSelectFile: (relativePath: string, line?: number) => void;
  onSelectSymbol: (symbol: DocumentSymbol) => void;
  onClose: () => void;
}

function fuzzyScore(text: string, query: string): number {
  if (!query) return 1;
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const exactIdx = hay.indexOf(needle);
  if (exactIdx !== -1) return 1000 - exactIdx - text.length * 0.1;

  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < hay.length && qi < needle.length; i++) {
    if (hay[i] === needle[qi]) {
      qi++;
      streak++;
      score += 10 + streak * 4;
    } else {
      streak = 0;
    }
  }
  return qi === needle.length ? score : -1;
}

export const QuickOpenModal: React.FC<QuickOpenModalProps> = ({
  mode,
  files,
  recentFiles,
  symbols,
  activeFile,
  onSelectFile,
  onSelectSymbol,
  onClose
}) => {
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);

  useEffect(() => {
    if (mode) {
      setQuery('');
      setSelectedIdx(0);
    }
  }, [mode]);

  const parsedFileQuery = useMemo(() => {
    const colon = query.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(query.slice(colon + 1))) {
      return { pathQuery: query.slice(0, colon).trim(), line: Number(query.slice(colon + 1)) };
    }
    return { pathQuery: query.trim(), line: undefined };
  }, [query]);

  const matchedFiles = useMemo(() => {
    if (mode !== 'files') return [];
    const recentSet = new Set(recentFiles);
    return files
      .map((f) => {
        const base = fuzzyScore(f, parsedFileQuery.pathQuery);
        return { path: f, score: base >= 0 ? base + (recentSet.has(f) ? 200 : 0) : -1 };
      })
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 60);
  }, [mode, files, recentFiles, parsedFileQuery.pathQuery]);

  const matchedSymbols = useMemo(() => {
    if (mode !== 'symbols') return [];
    const q = query.trim();
    return symbols
      .map((s) => ({ symbol: s, score: fuzzyScore(`${s.containerName ?? ''} ${s.name}`, q) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 80);
  }, [mode, symbols, query]);

  if (!mode) return null;

  const listLength = mode === 'files' ? matchedFiles.length : matchedSymbols.length;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(Math.max(0, listLength - 1), i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (mode === 'files' && matchedFiles[selectedIdx]) {
        onSelectFile(matchedFiles[selectedIdx]!.path, parsedFileQuery.line);
        onClose();
      } else if (mode === 'symbols' && matchedSymbols[selectedIdx]) {
        onSelectSymbol(matchedSymbols[selectedIdx]!.symbol);
        onClose();
      }
    }
  };

  return (
    <div
      className="hw-modal-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'files' ? 'Quick Open File' : 'Go to Symbol'}
    >
      <div
        className="hw-modal"
        style={{ width: 'min(600px, 92vw)', maxHeight: '64vh' }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        data-testid={mode === 'files' ? 'quick-open-modal' : 'symbol-outline-modal'}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '12px 14px',
            borderBottom: '1px solid var(--hw-border)'
          }}
        >
          {mode === 'files' ? (
            <FileCode size={15} style={{ color: 'var(--hw-accent-bright)' }} />
          ) : (
            <Hash size={15} style={{ color: 'var(--hw-accent-bright)' }} />
          )}
          <input
            className="hw-input"
            autoFocus
            placeholder={
              mode === 'files'
                ? 'Quick open file (supports fuzzy match and file.ts:line)...'
                : `Go to symbol in ${activeFile ?? 'file'}...`
            }
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIdx(0);
            }}
            data-testid={mode === 'files' ? 'input-quick-open' : 'input-symbol-outline'}
          />
        </div>

        <div className="hw-scroll" style={{ padding: 8 }}>
          {mode === 'files' ? (
            matchedFiles.length === 0 ? (
              <div style={{ padding: 12, color: 'var(--hw-text-muted)' }}>No matching files.</div>
            ) : (
              matchedFiles.map((item, idx) => (
                <button
                  key={item.path}
                  type="button"
                  className={`hw-tree-row ${idx === selectedIdx ? 'active' : ''}`}
                  style={{ justifyContent: 'space-between', padding: '7px 10px' }}
                  onClick={() => {
                    onSelectFile(item.path, parsedFileQuery.line);
                    onClose();
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <FileCode size={13} style={{ opacity: 0.72, flexShrink: 0 }} />
                    <span className="hw-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.path}
                    </span>
                  </span>
                  {parsedFileQuery.line && <span className="hw-badge hw-badge-accent">:{parsedFileQuery.line}</span>}
                </button>
              ))
            )
          ) : matchedSymbols.length === 0 ? (
            <div style={{ padding: 12, color: 'var(--hw-text-muted)' }}>No symbols found in active file.</div>
          ) : (
            matchedSymbols.map(({ symbol }, idx) => (
              <button
                key={`${symbol.name}:${symbol.line}:${idx}`}
                type="button"
                className={`hw-tree-row ${idx === selectedIdx ? 'active' : ''}`}
                style={{ justifyContent: 'space-between', padding: '7px 10px' }}
                onClick={() => {
                  onSelectSymbol(symbol);
                  onClose();
                }}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="hw-badge hw-badge-accent">{symbol.kind}</span>
                  <span className="hw-mono" style={{ fontWeight: 600 }}>
                    {symbol.name}
                  </span>
                  {symbol.containerName && (
                    <span style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>in {symbol.containerName}</span>
                  )}
                </span>
                <span className="hw-mono" style={{ fontSize: 11, color: 'var(--hw-text-muted)' }}>
                  L{symbol.line}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
