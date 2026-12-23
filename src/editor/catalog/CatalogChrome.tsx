import type { ReactNode } from 'react';
import { Copy, Plus, Search, SlidersHorizontal, Trash2 } from 'lucide-react';

export function CatalogPageHeader({
  title,
  actionLabel,
  onAction,
}: {
  title: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="rpg-page-header">
      <div>
        <h2>{title}</h2>
      </div>
      {actionLabel && (
        <button type="button" className="rpg-primary" onClick={onAction}>
          <Plus size={15} />
          {actionLabel}
        </button>
      )}
    </div>
  );
}

export function CatalogToolbar({
  searchLabel,
  query,
  onQueryChange,
  placeholder = 'Search catalog…',
  filters,
  activeFilter,
  onFilterChange,
  filterAriaLabel = 'Filter',
}: {
  searchLabel: string;
  query: string;
  onQueryChange: (value: string) => void;
  placeholder?: string;
  filters?: readonly { id: string; label: ReactNode }[];
  activeFilter?: string;
  onFilterChange?: (id: string) => void;
  filterAriaLabel?: string;
}) {
  return (
    <div className="rpg-toolbar">
      <div className="rpg-search-box">
        <Search size={15} />
        <input
          type="search"
          aria-label={searchLabel}
          placeholder={placeholder}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
      </div>
      {filters && filters.length > 0 && (
        <div className="rpg-filter-chips" role="group" aria-label={filterAriaLabel}>
          {filters.map((f) => (
            <button
              type="button"
              key={f.id}
              aria-pressed={activeFilter === f.id}
              onClick={() => onFilterChange?.(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function CatalogBulkBar({
  selectedCount,
  onDuplicate,
  onBulkEdit,
  onDelete,
  onClear,
}: {
  selectedCount: number;
  onDuplicate: () => void;
  onBulkEdit?: () => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  return (
    <div className="rpg-bulk-bar" role="region" aria-label="Bulk actions">
      <strong>{selectedCount} selected</strong>
      <button type="button" onClick={onDuplicate}>
        <Copy size={14} /> Duplicate
      </button>
      {onBulkEdit && (
        <button type="button" onClick={onBulkEdit}>
          <SlidersHorizontal size={14} /> Bulk edit
        </button>
      )}
      <button type="button" className="danger" onClick={onDelete}>
        <Trash2 size={14} /> Delete
      </button>
      <button type="button" className="end" onClick={onClear}>
        Clear
      </button>
    </div>
  );
}

export function CatalogTabBar({
  ariaLabel,
  brand,
  tabs,
  active,
  onSelect,
  trailing,
}: {
  ariaLabel: string;
  brand: ReactNode;
  tabs: readonly { id: string; label: ReactNode; count?: number | null }[];
  active: string;
  onSelect: (id: string) => void;
  trailing?: ReactNode;
}) {
  return (
    <div className="rpg-tabs" role="tablist" aria-label={ariaLabel}>
      <strong>{brand}</strong>
      {tabs.map((tab) => (
        <button
          type="button"
          key={tab.id}
          role="tab"
          aria-selected={active === tab.id}
          aria-pressed={active === tab.id}
          onClick={() => onSelect(tab.id)}
        >
          {tab.label}
          {tab.count != null && <span className="rpg-tab-count">{tab.count}</span>}
        </button>
      ))}
      {trailing}
    </div>
  );
}
