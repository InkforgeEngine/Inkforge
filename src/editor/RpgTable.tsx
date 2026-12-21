import { useRef, useState } from 'react';
import { ArrowDownAZ, ArrowUpAZ, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import type { Catalog, Definition } from '../engine/gameplay/catalog';

type LinkKey = 'grants' | 'rarities' | 'affixes' | 'equip' | 'items';
const links = {
  items: { title: 'Starting inventory', group: 'items' },
  grants: { title: 'Granted powers', group: 'powers' },
  rarities: { title: 'Possible rarities', group: 'rarities' },
  affixes: { title: 'Affix pool', group: 'effects' },
  equip: { title: 'Start equipped', group: 'items' },
} as const;
const size = 12;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function describe(d: Definition) {
  const stats = Object.entries(d.stats ?? {}).map(([key, n]) => (n > 0 ? '+' : '') + n + ' ' + key);
  const ranges = Object.entries(d.ranges ?? {}).map(([key, [a, b]]) => key + ' ' + a + '–' + b);
  return (
    d.description ||
    [
      d.kind,
      d.equipSlot,
      d.effect,
      ...stats,
      ...ranges,
      d.weight !== undefined ? 'Weight ' + d.weight : null,
      d.rolls !== undefined ? d.rolls + ' affix rolls' : null,
      d.grants?.join(', '),
    ]
      .filter(Boolean)
      .join(' · ') ||
    '—'
  );
}

export function RpgTable({
  title,
  entries,
  selected,
  onChange,
  bulk = true,
}: {
  title: string;
  entries: Record<string, Definition>;
  selected: string[];
  onChange: (ids: string[]) => void;
  bulk?: boolean;
}) {
  const [query, search] = useState(''),
    [only, filter] = useState(false),
    [desc, reverse] = useState(false),
    [page, jump] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const checked = new Set(selected);
  const terms = query.toLowerCase().trim().split(/\s+/);
  const matches = Object.entries(entries)
    .filter(([id]) => !only || checked.has(id))
    .map(([id, d]) => ({
      id,
      name: d.name || id,
      description: describe(d),
      kind: d.kind ?? '',
    }))
    .filter((row) => {
      const text = [row.name, row.id, row.kind, row.description].join(' ').toLowerCase();
      return terms.every((term) => text.includes(term));
    })
    .sort(
      (a, b) => (desc ? -1 : 1) * (collator.compare(a.name, b.name) || collator.compare(a.id, b.id)),
    );
  const last = Math.max(0, Math.ceil(matches.length / size) - 1);
  const active = Math.min(last, page),
    start = active * size;
  const visible = matches.slice(start, start + size);
  const count = visible.filter((row) => checked.has(row.id)).length;
  function move(n = 0) {
    jump(n);
    if (viewport.current) viewport.current.scrollTop = 0;
  }
  function toggle(ids: string[], value: boolean) {
    const next = new Set(checked);
    for (const id of ids)
      if (value) next.add(id);
      else next.delete(id);
    onChange([...next]);
  }
  return (
    <div className="rpg-table">
      <div className="rpg-search">
        <div>
          <Search size={15} />
          <input
            type="search"
            aria-label={'Search ' + title}
            placeholder="Search title, description or ID…"
            value={query}
            onChange={(e) => {
              search(e.target.value);
              move();
            }}
          />
        </div>
        <button
          aria-pressed={only}
          onClick={() => {
            filter(!only);
            move();
          }}
        >
          Selected only ({checked.size})
        </button>
      </div>
      <div className="rpg-scroll" ref={viewport}>
        <table aria-label={title}>
          <thead>
            <tr>
              <th>
                {bulk ? (
                  <input
                    type="checkbox"
                    aria-label="Select this page"
                    title="Select this page"
                    disabled={!visible.length}
                    checked={!!count && count === visible.length}
                    ref={(el) => {
                      if (el) el.indeterminate = count > 0 && count < visible.length;
                    }}
                    onChange={(e) =>
                      toggle(
                        visible.map((row) => row.id),
                        e.target.checked,
                      )
                    }
                  />
                ) : null}
              </th>
              <th aria-sort={desc ? 'descending' : 'ascending'}>
                <button
                  onClick={() => {
                    reverse(!desc);
                    move();
                  }}
                >
                  Title {desc ? <ArrowUpAZ size={14} /> : <ArrowDownAZ size={14} />}
                </button>
              </th>
              <th>Short description</th>
            </tr>
          </thead>
          <tbody>
            {visible.map(({ id, name, description }) => (
              <tr key={id} data-checked={checked.has(id)} onClick={() => toggle([id], !checked.has(id))}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={name}
                    checked={checked.has(id)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => toggle([id], e.target.checked)}
                  />
                </td>
                <td title={id}>
                  <strong>{name}</strong>
                  {name !== id && <small>{id}</small>}
                </td>
                <td title={description}>
                  <span>{description}</span>
                </td>
              </tr>
            ))}
            {!visible.length && (
              <tr>
                <td colSpan={3}>
                  {query || only ? 'No matches. Change the search or filter.' : 'No entries available.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="rpg-pages">
        <span>
          {matches.length ? start + 1 : 0}–{start + visible.length} of {matches.length}
        </span>
        <button disabled={!active} aria-label="Previous page" onClick={() => move(active - 1)}>
          <ChevronLeft size={15} />
        </button>
        <span>
          {active + 1} / {last + 1}
        </span>
        <button disabled={active === last} aria-label="Next page" onClick={() => move(active + 1)}>
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}

export function RpgLinks({
  fields,
  data,
  d,
  update,
}: {
  fields: LinkKey[];
  data: Catalog;
  d: Definition;
  update: (changes: Definition) => void;
}) {
  const [field, pick] = useState(fields[0]);
  const key = fields.includes(field) ? field : fields[0];
  const { title, group } = links[key];
  const selection = (f: LinkKey) => (f === 'items' ? Object.keys(d.items ?? {}) : (d[f] ?? []));
  function change(ids: string[]) {
    if (key !== 'items') return update({ [key]: ids });
    const items = Object.fromEntries(ids.map((id) => [id, d.items?.[id] ?? 1]));
    update({ items, equip: d.equip?.filter((id) => Object.hasOwn(items, id)) });
  }
  const entries =
    key === 'equip'
      ? Object.fromEntries(
          Object.entries(data.items).filter(([id, item]) => item.equipSlot && d.items?.[id]),
        )
      : data[group];
  return (
    <div className="rpg-links">
      <div className="rpg-relations">
        {fields.map((f) => (
          <button key={f} aria-pressed={key === f} onClick={() => pick(f)}>
            {links[f].title}
            <span>{selection(f).length}</span>
          </button>
        ))}
      </div>
      <RpgTable
        key={key}
        title={title}
        entries={entries}
        selected={selection(key)}
        onChange={change}
        bulk={key !== 'equip'}
      />
    </div>
  );
}
