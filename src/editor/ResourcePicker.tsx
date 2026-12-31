import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Box, ChevronLeft, ChevronRight, Search, X } from 'lucide-react';

export interface PickerItem {
  id: string;
  name: string;
  subtitle?: string;
  group?: string;
  badge?: string;
  previewUrl?: string;
  color?: string;
  disabled?: boolean;
  searchText?: string;
}

/** Derive a namespace or top-level folder group label from a resource/script ID. */
export function groupFromId(id: string, fallback = 'General'): string {
  const colon = id.indexOf(':');
  if (colon > 0) return id.slice(0, colon);
  const slash = id.indexOf('/');
  if (slash > 0) return id.slice(0, slash);
  return fallback;
}

/** Human-friendly display name derived from a resource/script/asset ID. */
export function labelFromId(id: string): string {
  const afterColon = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
  const leaf = afterColon.includes('/') ? afterColon.slice(afterColon.lastIndexOf('/') + 1) : afterColon;
  return leaf.replace(/\.lua$/i, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Build standardized picker items for a zone's model/asset dictionary. */
export function assetPickerItems(assets: Record<string, { kind: string }>): PickerItem[] {
  return Object.entries(assets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, asset]) => ({
      id,
      name: labelFromId(id),
      subtitle: id,
      group: groupFromId(id, 'Zone'),
      badge: asset.kind,
      searchText: `${id} ${asset.kind}`,
    }));
}

export function ResourcePicker({
  label,
  value,
  placeholder = 'None',
  items,
  mode = 'list',
  clearable = true,
  disabled = false,
  compact = false,
  title,
  emptyText = 'No matching entries.',
  missingLabel,
  onChange,
  renderTrigger,
  headerAction,
}: {
  label?: string;
  value?: string;
  placeholder?: string;
  items: readonly PickerItem[];
  mode?: 'list' | 'grid';
  clearable?: boolean;
  disabled?: boolean;
  compact?: boolean;
  title?: string;
  emptyText?: string;
  missingLabel?: (value: string) => string;
  onChange: (id: string | undefined) => void;
  renderTrigger?: (ctx: { open: () => void; selected?: PickerItem }) => ReactNode;
  headerAction?: (ctx: { close: () => void; query: string }) => ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState('__all__');
  const [page, setPage] = useState(0);
  const [highlight, setHighlight] = useState(0);

  const selected = useMemo(
    () => (value ? items.find((item) => item.id === value) : undefined),
    [items, value],
  );

  const groups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of items) {
      if (!item.group) continue;
      counts.set(item.group, (counts.get(item.group) ?? 0) + 1);
    }
    return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [items]);

  const pageSize = mode === 'grid' ? 48 : 40;

  const filtered = useMemo(() => {
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      if (group !== '__all__' && item.group !== group) return false;
      if (!terms.length) return true;
      const hay = [item.name, item.id, item.subtitle ?? '', item.group ?? '', item.badge ?? '', item.searchText ?? '']
        .join(' ')
        .toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [items, query, group]);

  const lastPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const activePage = Math.min(lastPage, page);
  const start = activePage * pageSize;
  const visible = filtered.slice(start, start + pageSize);

  const openModal = () => {
    if (disabled) return;
    setQuery('');
    setGroup('__all__');
    setPage(0);
    setHighlight(0);
    setOpen(true);
    dialogRef.current?.showModal();
  };

  const closeModal = () => {
    dialogRef.current?.close();
    setOpen(false);
  };

  const choose = (item: PickerItem) => {
    if (item.disabled) return;
    onChange(item.id);
    closeModal();
  };

  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  }, [open]);

  const modalTitle = title ?? (label ? `Choose ${label}` : 'Choose resource');

  return (
    <div className={'obj-picker' + (compact ? ' compact' : '')}>
      {label && !renderTrigger && <span className="obj-picker-label">{label}</span>}

      {renderTrigger ? (
        renderTrigger({ open: openModal, selected })
      ) : (
        <div className={'obj-field' + (disabled ? ' disabled' : '')}>
          <button
            type="button"
            className="obj-field-main"
            disabled={disabled}
            aria-label={label ? `${label}: ${selected?.name ?? value ?? placeholder}` : undefined}
            onClick={openModal}
            title={value ? `${selected?.name ?? value} (${value})` : `Choose ${label ?? 'resource'}`}
          >
            {selected?.previewUrl ? (
              <span className="obj-thumb">
                <img alt="" src={selected.previewUrl} />
              </span>
            ) : selected?.color ? (
              <span className="obj-swatch" style={{ background: selected.color }} />
            ) : value ? (
              <span className="obj-thumb placeholder">
                <Box size={13} />
              </span>
            ) : null}
            <span className="obj-text">
              <strong className={value ? '' : 'empty'}>
                {selected
                  ? selected.name
                  : value
                    ? missingLabel
                      ? missingLabel(value)
                      : `${value} (missing)`
                    : placeholder}
              </strong>
              {!compact && value && (selected?.subtitle ?? value) !== (selected?.name ?? value) && (
                <small>{selected?.subtitle ?? value}</small>
              )}
            </span>
          </button>
          {clearable && value && !disabled && (
            <button
              type="button"
              className="obj-field-btn"
              title={`Clear ${label ?? 'selection'}`}
              aria-label={`Clear ${label ?? 'selection'}`}
              onClick={() => onChange(undefined)}
            >
              <X size={13} />
            </button>
          )}
          <button
            type="button"
            className="obj-field-btn browse"
            disabled={disabled}
            title={`Browse ${label ?? 'resources'}`}
            aria-label={`Browse ${label ?? 'resources'}`}
            onClick={openModal}
          >
            <Search size={13} />
          </button>
        </div>
      )}

      {createPortal(
        <dialog
          ref={dialogRef}
          className={'picker-dialog ' + (mode === 'grid' ? 'grid-mode' : 'list-mode')}
          aria-label={modalTitle}
          onClose={() => setOpen(false)}
          onClick={(e) => {
            if (e.target === dialogRef.current) closeModal();
          }}
        >
          <header className="picker-head">
            <div>
              <h3>{modalTitle}</h3>
              <small>
                {filtered.length} {filtered.length === 1 ? 'item' : 'items'}
                {items.length !== filtered.length ? ` of ${items.length}` : ''}
              </small>
            </div>
            <div className="picker-head-actions">
              {headerAction?.({ close: closeModal, query })}
              <button type="button" aria-label="Close picker" onClick={closeModal}>
                <X size={16} />
              </button>
            </div>
          </header>

          <div className="picker-search">
            <Search size={15} />
            <input
              ref={searchRef}
              type="search"
              placeholder={`Search ${items.length} entries…`}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
                setHighlight(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHighlight((h) => Math.min(visible.length - 1, h + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHighlight((h) => Math.max(0, h - 1));
                } else if (e.key === 'Enter' && visible[highlight]) {
                  e.preventDefault();
                  choose(visible[highlight]);
                }
              }}
            />
          </div>

          {groups.length > 1 && (
            <div className="picker-groups" role="group" aria-label="Filter by group">
              <button
                type="button"
                aria-pressed={group === '__all__'}
                onClick={() => {
                  setGroup('__all__');
                  setPage(0);
                  setHighlight(0);
                }}
              >
                All <span>{items.length}</span>
              </button>
              {groups.map(([g, count]) => (
                <button
                  type="button"
                  key={g}
                  aria-pressed={group === g}
                  onClick={() => {
                    setGroup(g);
                    setPage(0);
                    setHighlight(0);
                  }}
                >
                  {g} <span>{count}</span>
                </button>
              ))}
            </div>
          )}

          <div className={'picker-body ' + mode} role="listbox" aria-label={modalTitle}>
            {visible.map((item, idx) => {
              const isSelected = item.id === value;
              const isActive = idx === highlight;
              return (
                <button
                  type="button"
                  key={item.id}
                  role="option"
                  aria-selected={isSelected}
                  disabled={item.disabled}
                  className={
                    'picker-option' +
                    (isSelected ? ' selected' : '') +
                    (isActive ? ' active' : '')
                  }
                  onMouseEnter={() => setHighlight(idx)}
                  onClick={() => choose(item)}
                  title={`${item.name} — ${item.id}`}
                >
                  {item.previewUrl ? (
                    <span className="picker-thumb">
                      <img alt="" src={item.previewUrl} />
                    </span>
                  ) : item.color ? (
                    <span className="picker-swatch" style={{ background: item.color }} />
                  ) : mode === 'grid' ? (
                    <span className="picker-thumb placeholder">
                      <Box size={18} />
                    </span>
                  ) : null}
                  <span className="picker-option-meta">
                    <strong>{item.name}</strong>
                    {item.subtitle && <small>{item.subtitle}</small>}
                  </span>
                  {item.badge && <span className="picker-badge">{item.badge}</span>}
                </button>
              );
            })}
            {!visible.length && <p className="picker-empty">{emptyText}</p>}
          </div>

          <footer className="picker-foot">
            {clearable && value && (
              <button
                type="button"
                className="picker-clear"
                onClick={() => {
                  onChange(undefined);
                  closeModal();
                }}
              >
                Clear selection
              </button>
            )}
            <div className="picker-pages">
              <span>
                {filtered.length ? start + 1 : 0}–{start + visible.length} of {filtered.length}
              </span>
              <button
                type="button"
                disabled={activePage <= 0}
                aria-label="Previous page"
                onClick={() => {
                  setPage(activePage - 1);
                  setHighlight(0);
                }}
              >
                <ChevronLeft size={14} />
              </button>
              <span>
                {activePage + 1} / {lastPage + 1}
              </span>
              <button
                type="button"
                disabled={activePage >= lastPage}
                aria-label="Next page"
                onClick={() => {
                  setPage(activePage + 1);
                  setHighlight(0);
                }}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </footer>
        </dialog>,
        document.body,
      )}
    </div>
  );
}
