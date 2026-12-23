export interface CatalogViewRow<T> {
  id: string;
  def: T;
  name: string;
}

export interface CatalogRowBuildOptions<T> {
  records: Readonly<Record<string, T>>;
  query: string;
  sortDesc: boolean;
  filter?: (id: string, def: T, name: string) => boolean;
  getSearchText: (id: string, def: T, name: string) => string;
  getName?: (id: string, def: T) => string;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Derive the visible catalog rows after filtering, text search and name/id sorting. */
export function buildCatalogRows<T>({
  records,
  query,
  sortDesc,
  filter,
  getSearchText,
  getName,
}: CatalogRowBuildOptions<T>): CatalogViewRow<T>[] {
  const nameOf =
    getName ?? ((id: string, def: T) => (def as { name?: string } | null | undefined)?.name || id);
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
}

/** Clamp a requested page against the current row count. */
export function catalogPageBounds(
  rowCount: number,
  pageSize: number,
  requestedPage: number,
): { lastPage: number; currentPage: number; pageStart: number } {
  const lastPage = Math.max(0, Math.ceil(rowCount / pageSize) - 1);
  const currentPage = Math.min(lastPage, Math.max(0, requestedPage));
  return { lastPage, currentPage, pageStart: currentPage * pageSize };
}

/**
 * Reconcile selection when the backing collection changes. `reset` clears every selected ID
 * (for example on a catalog group or library-scope change); otherwise only IDs still present
 * in `records` are retained. Returns the original set when no change is required.
 */
export function reconcileSelection(
  selected: Set<string>,
  records: Readonly<Record<string, unknown>>,
  reset = false,
): Set<string> {
  if (reset) return selected.size ? new Set<string>() : selected;

  let removed = false;
  const next = new Set<string>();
  for (const id of selected) {
    if (Object.hasOwn(records, id)) next.add(id);
    else removed = true;
  }
  return removed ? next : selected;
}
