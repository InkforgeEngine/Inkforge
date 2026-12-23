import { useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  buildCatalogRows,
  catalogPageBounds,
  reconcileSelection,
  type CatalogViewRow,
} from './catalogView';

export type { CatalogViewRow } from './catalogView';

export function useCatalogView<T>(args: {
  records: Readonly<Record<string, T>>;
  pageSize: number;
  filter?: (id: string, def: T, name: string) => boolean;
  getSearchText: (id: string, def: T, name: string) => string;
  getName?: (id: string, def: T) => string;
  selectionKey?: string;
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
  const { records, pageSize, filter, getSearchText, getName, selectionKey } = args;
  const [query, setQueryState] = useState('');
  const [sortDesc, setSortDesc] = useState(false);
  const [page, setPage] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const previousSelectionKey = useRef(selectionKey);

  const setQuery = (value: string, resetPage = true) => {
    setQueryState(value);
    if (resetPage !== false) setPage(0);
  };

  const toggleSort = () => {
    setSortDesc((v) => !v);
    setPage(0);
  };

  const rows = useMemo<CatalogViewRow<T>[]>(
    () =>
      buildCatalogRows({
        records,
        query,
        sortDesc,
        filter,
        getSearchText,
        getName,
      }),
    [records, filter, getSearchText, getName, query, sortDesc],
  );

  const { lastPage, currentPage } = catalogPageBounds(rows.length, pageSize, page);

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage);
  }, [page, currentPage]);

  useEffect(() => {
    const keyChanged =
      selectionKey !== undefined && previousSelectionKey.current !== selectionKey;
    previousSelectionKey.current = selectionKey;
    setSelectedIds((previous) => {
      const next = reconcileSelection(previous, records, keyChanged);
      return next === previous ? previous : next;
    });
  }, [records, selectionKey]);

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
