import type { ReactNode } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';

export type Column<T> = {
  key: string;
  label: string;
  sortable?: boolean;
  align?: 'left' | 'right' | 'center';
  width?: string;
  render: (row: T) => ReactNode;
};

export function DataTable<T>({
  rows,
  rowKey,
  columns,
  sortKey,
  sortDir,
  onSort,
  selected,
  onToggleSelect,
  onToggleAll,
  page,
  pageSize,
  total,
  onPageChange,
  empty = 'No records found.',
  activeKey,
  onRowClick,
}: {
  rows: T[];
  rowKey: (row: T) => string;
  columns: Column<T>[];
  sortKey?: string;
  sortDir?: 'asc' | 'desc';
  onSort?: (key: string) => void;
  selected?: Set<string>;
  onToggleSelect?: (key: string) => void;
  onToggleAll?: (checked: boolean) => void;
  page?: number;
  pageSize?: number;
  total?: number;
  onPageChange?: (nextPage: number) => void;
  empty?: string;
  activeKey?: string;
  onRowClick?: (row: T) => void;
}) {
  const allSelected =
    Boolean(selected && rows.length > 0 && rows.every((r) => selected.has(rowKey(r))));
  const showPager = page !== undefined && pageSize !== undefined && total !== undefined && onPageChange;
  const pageCount = showPager ? Math.max(1, Math.ceil(total / pageSize)) : 1;

  return (
    <div className="adm-table-wrap">
      <div className="adm-table-scroll">
        <table className="adm-table">
          <thead>
            <tr>
              {selected && onToggleAll && (
                <th className="adm-check-col">
                  <input
                    type="checkbox"
                    aria-label="Select all visible rows"
                    checked={allSelected}
                    onChange={(e) => onToggleAll(e.target.checked)}
                  />
                </th>
              )}
              {columns.map((c) => {
                const isSorted = sortKey === c.key;
                return (
                  <th
                    key={c.key}
                    style={{ textAlign: c.align ?? 'left', width: c.width }}
                    className={c.sortable && onSort ? 'sortable' : undefined}
                    onClick={c.sortable && onSort ? () => onSort(c.key) : undefined}
                  >
                    <span className="adm-th-inner">
                      {c.label}
                      {c.sortable && isSorted && (sortDir === 'desc' ? <ChevronDown size={12} /> : <ChevronUp size={12} />)}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length + (selected ? 1 : 0)} className="adm-empty-row">
                  {empty}
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const k = rowKey(row);
                const isSel = selected?.has(k);
                const isActive = activeKey === k;
                return (
                  <tr
                    key={k}
                    className={`${isSel ? 'selected' : ''} ${isActive ? 'active' : ''} ${onRowClick ? 'clickable' : ''}`}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                  >
                    {selected && onToggleSelect && (
                      <td className="adm-check-col" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${k}`}
                          checked={Boolean(isSel)}
                          onChange={() => onToggleSelect(k)}
                        />
                      </td>
                    )}
                    {columns.map((c) => (
                      <td key={c.key} style={{ textAlign: c.align ?? 'left' }}>
                        {c.render(row)}
                      </td>
                    ))}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {showPager && (
        <div className="adm-pager">
          <span>
            {total === 0
              ? '0 records'
              : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total}`}
          </span>
          <div className="adm-pager-controls">
            <button type="button" disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
              <ChevronLeft size={13} /> Prev
            </button>
            <span>
              Page {page} / {pageCount}
            </span>
            <button type="button" disabled={page >= pageCount} onClick={() => onPageChange(page + 1)}>
              Next <ChevronRight size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
