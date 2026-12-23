import type { ReactNode } from 'react';
import { ArrowDownAZ, ArrowUpAZ, ChevronLeft, ChevronRight } from 'lucide-react';

export interface CatalogTableProps<Row extends { id: string; name: string }> {
  ariaLabel: string;
  rows: readonly Row[];
  page: number;
  pageSize: number;
  onPageChange: (next: number) => void;
  selectedIds: ReadonlySet<string>;
  onSelectedChange: (next: Set<string>) => void;
  sortDesc: boolean;
  onToggleSort: () => void;
  renderHeaders: () => ReactNode;
  renderName: (row: Row) => ReactNode;
  renderCells: (row: Row) => ReactNode;
  columnCount: number;
  emptyMessage: string;
  onEdit: (row: Row) => void;
  hint?: string;
}

export function CatalogTable<Row extends { id: string; name: string }>({
  ariaLabel,
  rows,
  page,
  pageSize,
  onPageChange,
  selectedIds,
  onSelectedChange,
  sortDesc,
  onToggleSort,
  renderHeaders,
  renderName,
  renderCells,
  columnCount,
  emptyMessage,
  onEdit,
  hint = 'Double-click a row to edit',
}: CatalogTableProps<Row>) {
  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const currentPage = Math.min(lastPage, Math.max(0, page));
  const pageStart = currentPage * pageSize;
  const visibleRows = rows.slice(pageStart, pageStart + pageSize);
  const pageCheckedCount = visibleRows.filter((r) => selectedIds.has(r.id)).length;

  return (
    <div className="rpg-catalog-card">
      <div className="rpg-catalog-scroll">
        <table className="rpg-catalog-table" aria-label={ariaLabel}>
          <thead>
            <tr>
              <th className="col-check">
                <input
                  type="checkbox"
                  aria-label="Select this page"
                  disabled={!visibleRows.length}
                  checked={!!pageCheckedCount && pageCheckedCount === visibleRows.length}
                  ref={(el) => {
                    if (el) {
                      el.indeterminate =
                        pageCheckedCount > 0 && pageCheckedCount < visibleRows.length;
                    }
                  }}
                  onChange={(e) => {
                    const next = new Set(selectedIds);
                    for (const r of visibleRows) {
                      if (e.target.checked) next.add(r.id);
                      else next.delete(r.id);
                    }
                    onSelectedChange(next);
                  }}
                />
              </th>
              <th aria-sort={sortDesc ? 'descending' : 'ascending'}>
                <button type="button" onClick={onToggleSort}>
                  Name {sortDesc ? <ArrowUpAZ size={14} /> : <ArrowDownAZ size={14} />}
                </button>
              </th>
              {renderHeaders()}
              <th className="col-actions" />
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => {
              const checked = selectedIds.has(row.id);
              return (
                <tr
                  key={row.id}
                  data-checked={checked}
                  onDoubleClick={() => onEdit(row)}
                >
                  <td className="col-check">
                    <input
                      type="checkbox"
                      aria-label={`Select ${row.name}`}
                      checked={checked}
                      onChange={(e) => {
                        const next = new Set(selectedIds);
                        if (e.target.checked) next.add(row.id);
                        else next.delete(row.id);
                        onSelectedChange(next);
                      }}
                    />
                  </td>
                  <td>{renderName(row)}</td>
                  {renderCells(row)}
                  <td className="col-actions">
                    <button
                      type="button"
                      aria-label={`Edit ${row.name}`}
                      onClick={() => onEdit(row)}
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              );
            })}
            {!visibleRows.length && (
              <tr>
                <td colSpan={columnCount + 3} className="rpg-empty-cell">
                  {emptyMessage}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="rpg-pages">
        <span>
          {rows.length ? pageStart + 1 : 0}–{pageStart + visibleRows.length} of {rows.length}
        </span>
        <span className="rpg-hint-inline">{hint}</span>
        <button
          type="button"
          disabled={!currentPage}
          aria-label="Previous page"
          onClick={() => onPageChange(currentPage - 1)}
        >
          <ChevronLeft size={15} />
        </button>
        <span>
          {currentPage + 1} / {lastPage + 1}
        </span>
        <button
          type="button"
          disabled={currentPage >= lastPage}
          aria-label="Next page"
          onClick={() => onPageChange(currentPage + 1)}
        >
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}
