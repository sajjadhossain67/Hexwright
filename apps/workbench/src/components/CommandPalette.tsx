import React, { useEffect, useState } from 'react';
import { Command } from 'lucide-react';

export interface PaletteAction {
  id: string;
  label: string;
  shortcut?: string;
  category: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  actions: PaletteAction[];
  onClose: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({ open, actions, onClose }) => {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
    }
  }, [open]);

  if (!open) return null;

  const filtered = actions.filter((a) =>
    `${a.category} ${a.label}`.toLowerCase().includes(query.trim().toLowerCase())
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && filtered[selectedIndex]) {
      e.preventDefault();
      filtered[selectedIndex]!.run();
      onClose();
    }
  };

  return (
    <div className="hw-modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Command Palette">
      <div
        className="hw-modal"
        style={{ width: 'min(580px, 92vw)', maxHeight: '64vh' }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        data-testid="command-palette"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', borderBottom: '1px solid var(--hw-border)' }}>
          <Command size={15} style={{ color: 'var(--hw-accent-bright)' }} />
          <input
            className="hw-input"
            autoFocus
            placeholder="Type a command..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            data-testid="input-command-palette"
          />
        </div>
        <div className="hw-scroll" style={{ padding: 8 }}>
          {filtered.length === 0 ? (
            <div style={{ padding: 12, color: 'var(--hw-text-muted)' }}>No matching commands.</div>
          ) : (
            filtered.map((a, idx) => (
              <button
                key={a.id}
                type="button"
                className={`hw-tree-row ${idx === selectedIndex ? 'active' : ''}`}
                style={{ justifyContent: 'space-between', padding: '8px 10px' }}
                onClick={() => {
                  a.run();
                  onClose();
                }}
              >
                <span>
                  <span style={{ color: 'var(--hw-text-muted)', marginRight: 6 }}>{a.category}:</span>
                  {a.label}
                </span>
                {a.shortcut && <kbd className="hw-badge">{a.shortcut}</kbd>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
