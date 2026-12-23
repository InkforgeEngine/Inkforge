import { useEffect, useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

export interface CatalogViewRow<T> {
  id: string;
  def: T;
  name: string;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function useCatalogView<T>(args: {
  records: Readonly<Record<string, T>>;
  pageSize: number;
  filter?: (id: string, def: T, name: string) => boolean;
  getSearchText: (id: string, def: T, name: string) => string;
  getName?: (id: string, def: T) => string;
}): {
  query: string;
  setQuery: (value: string, resetPage?: boolean) => void;
  sortDesc: boolean;
  toggleSort: () => void;
  page: number;
  setPage: Dispatch<SetStateAction<number>>;
  selectedIds: Set<string>;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  rows: CatalogViewRow<T>[];
  currentPage: number;
  lastPage: number;
} {
  const { records, pageSize, filter, getSearchText, getName } = args;
  const [query, setQueryState] = useState('');
  const [sortDesc, setSortDesc] = useState(false);
  const [page, setPage] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const setQuery = (value: string, resetPage = true) => {
    setQueryState(value);
    if (resetPage !== false) setPage(0);
  };

  const toggleSort = () => {
    setSortDesc((v) => !v);
    setPage(0);
  };

  const rows = useMemo<CatalogViewRow<T>[]>(() => {
    const nameOf =
      getName ??
      ((id: string, def: T) => (def as { name?: string } | null | undefined)?.name || id);
    const terms = query
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    let result: CatalogViewRow<T>[] = Object.entries(records).map(([id, def]) => ({
      id,
      def,
      name: nameOf(id, def),
    }));

    if (filter) {
      result = result.filter(({ id, def, name }) => filter(id, def, name));
    }

    if (terms.length) {
      result = result.filter(({ id, def, name }) => {
        const text = getSearchText(id, def, name).toLowerCase();
        return terms.every((term) => text.includes(term));
      });
    }

    result.sort(
      (a, b) =>
        (sortDesc ? -1 : 1) * (collator.compare(a.name, b.name) || collator.compare(a.id, b.id)),
    );

    return result;
  }, [records, filter, getSearchText, getName, query, sortDesc]);

  const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
  const currentPage = Math.min(lastPage, Math.max(0, page));

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage);
  }, [page, currentPage]);

  return {
    query,
    setQuery,
    sortDesc,
    toggleSort,
    page: currentPage,
    setPage,
    selectedIds,
    setSelectedIds,
    rows,
    currentPage,
    lastPage,
  };
}
