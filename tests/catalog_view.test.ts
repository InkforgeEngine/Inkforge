import { test, expect } from 'bun:test';
import {
  buildCatalogRows,
  catalogPageBounds,
  reconcileSelection,
} from '../src/editor/catalog/catalogView';

type Row = { name?: string; kind: string; note?: string };

const records: Record<string, Row> = {
  arrow2: { name: 'Arrow 2', kind: 'consumable' },
  arrow10: { name: 'Arrow 10', kind: 'consumable' },
  iron_sword: { name: 'Iron Sword', kind: 'equipment', note: 'Heavy blade' },
  oak_shield: { name: 'Oak Shield', kind: 'equipment' },
};

const searchText = (id: string, def: Row, name: string) =>
  [name, id, def.kind, def.note ?? ''].join(' ');

test('catalog rows combine filtering, multi-term search and numeric-aware sorting', () => {
  const equipment = buildCatalogRows({
    records,
    query: '',
    sortDesc: false,
    filter: (_id, def) => def.kind === 'equipment',
    getSearchText: searchText,
  });
  expect(equipment.map((r) => r.id)).toEqual(['iron_sword', 'oak_shield']);

  const arrowsDesc = buildCatalogRows({
    records,
    query: 'consumable arrow',
    sortDesc: true,
    getSearchText: searchText,
  });
  expect(arrowsDesc.map((r) => r.id)).toEqual(['arrow10', 'arrow2']);

  const byNote = buildCatalogRows({
    records,
    query: 'heavy sword',
    sortDesc: false,
    getSearchText: searchText,
  });
  expect(byNote.map((r) => r.id)).toEqual(['iron_sword']);
});

test('catalog page bounds clamp empty, negative, overflowing and shrinking collections', () => {
  expect(catalogPageBounds(0, 15, 4)).toEqual({ lastPage: 0, currentPage: 0, pageStart: 0 });
  expect(catalogPageBounds(31, 15, -2)).toEqual({ lastPage: 2, currentPage: 0, pageStart: 0 });
  expect(catalogPageBounds(31, 15, 5)).toEqual({ lastPage: 2, currentPage: 2, pageStart: 30 });
  expect(catalogPageBounds(16, 15, 2)).toEqual({ lastPage: 1, currentPage: 1, pageStart: 15 });
});

test('selection reconciliation drops deleted records and resets across collection keys', () => {
  const selected = new Set(['iron_sword', 'missing']);
  const pruned = reconcileSelection(selected, records);
  expect([...pruned]).toEqual(['iron_sword']);

  const unchanged = new Set(['iron_sword', 'oak_shield']);
  expect(reconcileSelection(unchanged, records)).toBe(unchanged);

  const emptied = reconcileSelection(unchanged, records, true);
  expect(emptied.size).toBe(0);
  expect(emptied).not.toBe(unchanged);
  const alreadyEmpty = new Set<string>();
  expect(reconcileSelection(alreadyEmpty, records, true)).toBe(alreadyEmpty);
});
