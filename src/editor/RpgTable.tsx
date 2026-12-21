import { useRef, useState } from 'react';
import { ArrowDownAZ, ArrowUpAZ, ChevronLeft, ChevronRight, Package, Search } from 'lucide-react';
import { bagSlotCount, type Definition } from '../engine/gameplay/catalog';
import { resolveIconUrl } from '../resources/icons';

export { resolveIconUrl };

export const formatSlot = (slot?: string) => {
  if (!slot) return '';
  return slot
    .replace(/([A-Z])/g, ' $1')
    .trim()
    .replace(/^./, (s) => s.toUpperCase());
};

const PAGE_SIZE = 12;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Single unified loadout table: selection, quantity, and equipment state live on the same row. */
export function LoadoutTable({
  title = 'Inventory',
  itemsCatalog,
  items,
  equip,
  zoneImages,
  onChange,
}: {
  title?: string;
  itemsCatalog: Record<string, Definition>;
  items: Record<string, number>;
  equip: string[];
  zoneImages: Record<string, string>;
  onChange: (items: Record<string, number>, equip: string[]) => void;
}) {
  const [query, search] = useState('');
  const [only, filter] = useState(false);
  const [desc, reverse] = useState(false);
  const [page, jump] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);

  const equippedSet = new Set(equip);
  const includedCount = Object.values(items).filter((n) => n > 0).length;
  const usedSlots = bagSlotCount(items, itemsCatalog);

  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = Object.entries(itemsCatalog)
    .filter(([id]) => !only || (items[id] ?? 0) > 0)
    .map(([id, d]) => ({ id, d, name: d.name || id }))
    .filter(({ id, d, name }) => {
      if (!terms.length) return true;
      const text = [name, id, d.equipSlot ?? '', d.description ?? ''].join(' ').toLowerCase();
      return terms.every((t) => text.includes(t));
    })
    .sort(
      (a, b) =>
        (desc ? -1 : 1) * (collator.compare(a.name, b.name) || collator.compare(a.id, b.id)),
    );

  const last = Math.max(0, Math.ceil(matches.length / PAGE_SIZE) - 1);
  const active = Math.min(last, page);
  const start = active * PAGE_SIZE;
  const visible = matches.slice(start, start + PAGE_SIZE);
  const pageChecked = visible.filter((row) => (items[row.id] ?? 0) > 0).length;

  function move(n = 0) {
    jump(n);
    if (viewport.current) viewport.current.scrollTop = 0;
  }

  function setIncluded(ids: string[], include: boolean) {
    const nextItems = { ...items };
    let nextEquip = [...equip];
    for (const id of ids) {
      if (include) {
        if (!nextItems[id] || nextItems[id] < 1) nextItems[id] = 1;
      } else {
        delete nextItems[id];
        nextEquip = nextEquip.filter((x) => x !== id);
      }
    }
    onChange(nextItems, nextEquip);
  }

  function setQty(id: string, raw: number) {
    const qty = Number.isFinite(raw) ? Math.min(10000, Math.max(0, Math.floor(raw))) : 0;
    const nextItems = { ...items };
    let nextEquip = [...equip];
    if (qty <= 0) {
      delete nextItems[id];
      nextEquip = nextEquip.filter((x) => x !== id);
    } else {
      nextItems[id] = qty;
    }
    onChange(nextItems, nextEquip);
  }

  function setEquipped(id: string, worn: boolean) {
    const slot = itemsCatalog[id]?.equipSlot;
    if (!slot) return;
    const nextItems = { ...items };
    let nextEquip = equip.filter((x) => x !== id);
    if (worn) {
      if (!nextItems[id] || nextItems[id] < 1) nextItems[id] = 1;
      // Swap out any other item currently occupying the same equipment slot.
      nextEquip = nextEquip.filter((x) => itemsCatalog[x]?.equipSlot !== slot);
      nextEquip.push(id);
    }
    onChange(nextItems, nextEquip);
  }

  return (
    <div className="rpg-links rpg-loadout">
      <div className="rpg-loadout-header">
        <strong>{title}</strong>
        <span className={'rpg-slot-badge ' + (usedSlots > 32 ? 'over' : '')}>
          {usedSlots} / 32 slots
        </span>
        <span className="rpg-muted-count">{includedCount} selected</span>
      </div>
      <div className="rpg-search">
        <div>
          <Search size={15} />
          <input
            type="search"
            aria-label={'Search ' + title}
            placeholder="Search items…"
            value={query}
            onChange={(e) => {
              search(e.target.value);
              move();
            }}
          />
        </div>
        <button
          type="button"
          aria-pressed={only}
          onClick={() => {
            filter(!only);
            move();
          }}
        >
          Selected only ({includedCount})
        </button>
      </div>
      <div className="rpg-scroll rpg-scroll-tall" ref={viewport}>
        <table aria-label={title} className="rpg-loadout-table">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Select this page"
                  disabled={!visible.length}
                  checked={!!pageChecked && pageChecked === visible.length}
                  ref={(el) => {
                    if (el) el.indeterminate = pageChecked > 0 && pageChecked < visible.length;
                  }}
                  onChange={(e) =>
                    setIncluded(
                      visible.map((row) => row.id),
                      e.target.checked,
                    )
                  }
                />
              </th>
              <th aria-sort={desc ? 'descending' : 'ascending'}>
                <button
                  type="button"
                  onClick={() => {
                    reverse(!desc);
                    move();
                  }}
                >
                  Item {desc ? <ArrowUpAZ size={14} /> : <ArrowDownAZ size={14} />}
                </button>
              </th>
              <th className="col-qty">Quantity</th>
              <th className="col-eq">Equipped</th>
            </tr>
          </thead>
          <tbody>
            {visible.map(({ id, d, name }) => {
              const qty = items[id] ?? 0;
              const included = qty > 0;
              const isWorn = equippedSet.has(id);
              const iconUrl = resolveIconUrl(d.icon, zoneImages);
              return (
                <tr key={id} data-checked={included}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={name}
                      checked={included}
                      onChange={(e) => setIncluded([id], e.target.checked)}
                    />
                  </td>
                  <td>
                    <div className="rpg-item-cell">
                      <span className="rpg-icon-thumb">
                        {iconUrl ? <img alt="" src={iconUrl} /> : <Package size={15} />}
                      </span>
                      <div className="rpg-item-meta">
                        <strong>{name}</strong>
                        <small>
                          {id}
                          {d.equipSlot ? ` · ${formatSlot(d.equipSlot)}` : d.consume ? ' · Consumable' : ''}
                        </small>
                      </div>
                    </div>
                  </td>
                  <td className="col-qty">
                    <input
                      type="number"
                      min={0}
                      max={10000}
                      aria-label={name + ' quantity'}
                      value={qty}
                      onChange={(e) => setQty(id, Number(e.target.value))}
                    />
                  </td>
                  <td className="col-eq">
                    {d.equipSlot ? (
                      <input
                        type="checkbox"
                        aria-label={'Equip ' + name}
                        title={isWorn ? `Equipped in ${formatSlot(d.equipSlot)}` : `Equip in ${formatSlot(d.equipSlot)}`}
                        checked={isWorn}
                        onChange={(e) => setEquipped(id, e.target.checked)}
                      />
                    ) : (
                      <span className="rpg-na">N/A</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {!visible.length && (
              <tr>
                <td colSpan={4} className="rpg-empty-cell">
                  {query || only ? 'No matching items.' : 'No items defined yet. Add items in the Items tab.'}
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
        <button type="button" disabled={!active} aria-label="Previous page" onClick={() => move(active - 1)}>
          <ChevronLeft size={15} />
        </button>
        <span>
          {active + 1} / {last + 1}
        </span>
        <button type="button" disabled={active === last} aria-label="Next page" onClick={() => move(active + 1)}>
          <ChevronRight size={15} />
        </button>
      </div>
    </div>
  );
}
