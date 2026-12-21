import { RpgLinks } from './RpgTable';
import { useMemo, useRef, useState } from 'react';
import { stringify } from 'yaml';
import { Plus, Trash2, Copy, FileCode2, Swords, X } from 'lucide-react';
import {
  isCallbackModule,
  validateBindings,
  parseCatalog,
  sourceFor,
  slots,
  type Definition,
  type Group,
} from '../engine/gameplay/catalog';
import type { Session } from '../engine/session';
import './rpg.css';

const titles = {
  items: 'Items',
  powers: 'Skills & feats',
  effects: 'Effects & affixes',
  rarities: 'Rarities',
  classes: 'Classes',
  npcs: 'NPCs',
  player: 'Starting loadout',
};
type Page = Group | 'player';
const explanations = {
  items:
    'Equipment adds stats and powers while worn. Use a book or consumable to teach a power permanently.',
  powers:
    'Each power applies passive stats once, even when several sources grant it. Attach an effect or module to make it active.',
  effects:
    'Timed effects apply fixed stats and grants. Affixes also roll their stat ranges once when gear is created.',
  rarities: 'Weight controls relative odds. Rolls draw distinct affixes from the item’s pool.',
  classes: 'Actors inherit the stats and powers of their current class.',
  npcs: 'Choose a scene entity. Its own bonuses combine with class and earned powers.',
  player: 'Applied once to new characters. Playtest starts with a fresh character.',
};
const coreIcons = ['sword', 'shield', 'tome', 'potion', 'helm', 'boots', 'coat', 'pendant', 'shard'].map(
  (n) => '/items/' + n + '.svg',
);
const yaml = (value: unknown) => stringify(value, { lineWidth: 100 });
function Entry({
  value,
  save,
  type = 'text',
  label,
}: {
  value?: string | number;
  save: (v: string) => void;
  type?: string;
  label: string;
}) {
  return (
    <input
      key={String(value)}
      type={type}
      aria-label={label}
      defaultValue={value ?? ''}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
      onBlur={(e) => {
        const next = e.target.value.trim();
        if (next !== String(value ?? '')) save(next);
      }}
    />
  );
}
export function RpgEditor({ s }: { s: Session }) {
  const zone = s.zone,
    src = sourceFor(zone),
    catalog = useMemo(() => parseCatalog(src), [src]);
  const [page, go] = useState<Page>('items'),
    [key, choose] = useState(''),
    [error, fail] = useState('');
  const [newId, identify] = useState(''),
    [filter, search] = useState('');
  const raw = useRef<HTMLDialogElement>(null),
    [text, edit] = useState('');
  const list: Record<string, Definition> =
    page === 'player' ? { player: catalog.player } : catalog[page];
  const id = Object.hasOwn(list, key) ? key : (Object.keys(list)[0] ?? '');
  const d = list[id];
  const name = (id: string) => zone.entities.find((e) => e.id === id)?.name ?? id;
  const modules = Object.keys(zone.scripts).filter((key) => isCallbackModule(zone, key));
  function commit(source: string) {
    try {
      const remote = s.remoteAuthor;
      if (remote && (!remote.permissions.edit || !remote.permissions['scripts.server'] || remote.space))
        throw Error('Missing RPG editing permission');
      const data = parseCatalog(source);
      validateBindings(data, zone);
      if (source !== src) s.change('rpg', source, 'editor.scripts');
      fail('');
      return true;
    } catch (e) {
      fail((e as Error).message);
      return false;
    }
  }
  function update(changes: Definition) {
    const next = { ...d, ...changes };
    commit(yaml({ ...catalog, [page]: page === 'player' ? next : { ...list, [id]: next } }));
  }
  function create(copy = false) {
    const k = newId.trim();
    if (!k || Object.hasOwn(list, k)) {
      fail('Choose a unique ID');
      return;
    }
    const initial = copy
      ? d
      : { name: page === 'npcs' ? name(k) : k, ...(page === 'powers' ? { kind: 'skill' } : {}) };
    if (commit(yaml({ ...catalog, [page]: { ...list, [k]: initial } }))) {
      choose(k);
      identify('');
      search('');
    }
  }
  function field(k: keyof Definition, title: string, type = 'text') {
    return (
      <label>
        {title}
        <Entry
          value={d[k] as string | number}
          label={title}
          type={type}
          save={(v) => update({ [k]: v === '' ? undefined : type === 'number' ? Number(v) : v })}
        />
      </label>
    );
  }
  function select(
    k: keyof Definition,
    title: string,
    values: readonly string[],
    defs?: Record<string, Definition>,
  ) {
    return (
      <label>
        {title}
        <select
          value={String(d[k] ?? '')}
          onChange={(e) => update({ [k]: e.target.value || undefined })}
        >
          {k !== 'kind' && <option value="">None</option>}
          {values.map((v) => (
            <option key={v} value={v}>
              {defs?.[v]?.name ?? v}
            </option>
          ))}
        </select>
      </label>
    );
  }
  function numbers(k: 'stats' | 'ranges' | 'items', title: string) {
    const map = d[k] ?? {};
    const change = (key: string, value: number | number[] | undefined) =>
      update({ [k]: { ...map, [key]: value } });
    return (
      <fieldset className="rpg-values">
        <legend>{title}</legend>
        {Object.entries(map).map(([key, v]) => (
          <div key={key}>
            <span>{k === 'items' ? (catalog.items[key]?.name ?? key) : key}</span>
            {Array.isArray(v) ? (
              v.map((n, i) => (
                <Entry
                  key={i}
                  label={key + (i ? ' max' : ' min')}
                  type="number"
                  value={n}
                  save={(x) => change(key, i ? [v[0], Number(x)] : [Number(x), v[1]])}
                />
              ))
            ) : (
              <Entry value={v} label={key} type="number" save={(x) => change(key, Number(x))} />
            )}
            {k !== 'items' && (
              <button title={'Remove ' + key} onClick={() => change(key, undefined)}>
                <X size={14} />
              </button>
            )}
          </div>
        ))}
        {k !== 'items' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const el = e.currentTarget.elements.namedItem('stat') as HTMLInputElement;
              const v = el.value.trim();
              if (v && !Object.hasOwn(map, v)) change(v, k === 'ranges' ? [1, 5] : 1);
              el.value = '';
            }}
          >
            <input name="stat" placeholder="Stat ID" aria-label={'New ' + title} />
            <button>
              <Plus size={14} />
              Add
            </button>
          </form>
        )}
        {k === 'items' && !Object.keys(map).length && <small>Tick items to set quantities.</small>}
      </fieldset>
    );
  }
  return (
    <div className="rpg-editor">
      <div className="rpg-tabs">
        <strong>
          <Swords size={17} /> RPG
        </strong>
        {(Object.keys(titles) as Page[]).map((p) => (
          <button
            key={p}
            aria-pressed={page === p}
            onClick={() => {
              go(p);
              choose('');
              search('');
              identify('');
              fail('');
            }}
          >
            {titles[p]}
          </button>
        ))}
        <button
          onClick={() => {
            edit(src);
            fail('');
            raw.current?.showModal();
          }}
        >
          <FileCode2 size={15} />
          YAML
        </button>
      </div>
      <div className="rpg-list">
        <h3>{titles[page]}</h3>
        {page !== 'player' && (
          <>
            <input placeholder="Search…" value={filter} onChange={(e) => search(e.target.value)} />
            <div>
              {Object.entries(list)
                .filter(([k, v]) => (k + ' ' + v.name).toLowerCase().includes(filter.toLowerCase()))
                .map(([k, v]) => (
                  <button
                    key={k}
                    aria-pressed={k === id}
                    onClick={() => {
                      choose(k);
                      fail('');
                    }}
                  >
                    {v.icon && (
                      <img
                        alt=""
                        src={
                          zone.library.images[v.icon] ??
                          (coreIcons.includes(v.icon) ? v.icon : undefined)
                        }
                      />
                    )}
                    <span>
                      {v.name ?? k}
                      <small>{v.kind ?? k}</small>
                    </span>
                  </button>
                ))}
            </div>
            {page === 'npcs' ? (
              <select value={newId} onChange={(e) => identify(e.target.value)}>
                <option value="">Scene entity…</option>
                {zone.entities
                  .filter((e) => !list[e.id])
                  .map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
              </select>
            ) : (
              <input placeholder="New ID" value={newId} onChange={(e) => identify(e.target.value)} />
            )}
            <div className="rpg-create">
              <button onClick={() => create()}>
                <Plus size={14} />
                New
              </button>
              {d && (
                <button onClick={() => create(true)}>
                  <Copy size={14} />
                  Duplicate
                </button>
              )}
            </div>
          </>
        )}
        <p>{explanations[page]}</p>
      </div>
      <div className="rpg-edit" key={page + ':' + id}>
        {error && <p role="alert">{error}</p>}
        {d ? (
          <>
            <div className="rpg-title">
              <h2>{page === 'player' ? 'New character' : (d.name ?? id)}</h2>
              <code>{id}</code>
              {page !== 'player' && (
                <button
                  title="Delete definition"
                  onClick={() => {
                    const next = { ...list };
                    delete next[id];
                    commit(yaml({ ...catalog, [page]: next }));
                  }}
                >
                  <Trash2 size={15} />
                </button>
              )}
            </div>
            <div className="rpg-fields">
              {page !== 'player' && field('name', 'Name')}
              {page === 'powers' && select('kind', 'Power type', ['skill', 'feat', 'ability'])}
              {page !== 'player' && field('description', 'Short description')}
              {page === 'items' && (
                <>
                  <label>
                    Icon image
                    <input
                      list="rpg-images"
                      key={d.icon}
                      defaultValue={d.icon}
                      onBlur={(e) => update({ icon: e.target.value.trim() || undefined })}
                    />
                  </label>
                  <datalist id="rpg-images">
                    {[...coreIcons, ...Object.keys(zone.library.images)].map((v) => (
                      <option key={v} value={v} />
                    ))}
                  </datalist>
                  {select('model', 'Model', Object.keys(zone.assets))}
                  {select('equipSlot', 'Equipment slot', slots)}
                  {!d.equipSlot && (
                    <>
                      {field('maxStack', 'Stack limit', 'number')}
                      {select('teaches', 'Teaches', Object.keys(catalog.powers), catalog.powers)}
                      <label className="rpg-check">
                        <input
                          type="checkbox"
                          checked={!!d.consume}
                          onChange={(e) => update({ consume: e.target.checked })}
                        />
                        Consume on use
                      </label>
                    </>
                  )}
                </>
              )}
              {page === 'rarities' && (
                <>
                  {field('color', 'Frame color', 'color')}
                  {field('weight', 'Weight', 'number')}
                  {field('rolls', 'Affix rolls', 'number')}
                </>
              )}
              {(page === 'npcs' || page === 'player') &&
                select('class', 'Class', Object.keys(catalog.classes), catalog.classes)}
              {page === 'powers' && field('cooldown', 'Cooldown (seconds)', 'number')}
              {(page === 'items' || page === 'powers') && (
                <>
                  <label>
                    Timed effect
                    <select
                      value={d.effect ?? ''}
                      onChange={(e) =>
                        update({
                          effect: e.target.value || undefined,
                          duration: e.target.value ? (d.duration ?? 10) : undefined,
                        })
                      }
                    >
                      <option value="">None</option>
                      {Object.entries(catalog.effects).map(([key, spec]) => (
                        <option key={key} value={key}>
                          {spec.name ?? key}
                        </option>
                      ))}
                    </select>
                  </label>
                  {d.effect && field('duration', 'Duration (seconds)', 'number')}
                </>
              )}
              {['items', 'powers', 'effects'].includes(page) && select('script', 'Lua module', modules)}
            </div>
            <div className={'rpg-groups ' + (page === 'effects' ? 'with-ranges' : '')}>
              {page !== 'player' &&
                (page !== 'items' || d.equipSlot) &&
                numbers('stats', 'Stat bonuses')}
              {page === 'effects' && numbers('ranges', 'Affix rolls · min / max')}
              {page === 'player' && numbers('items', 'Quantities')}
              {page === 'player' ? (
                <RpgLinks fields={['items', 'equip']} d={d} data={catalog} update={update} />
              ) : page === 'items' && d.equipSlot ? (
                <RpgLinks
                  fields={['grants', 'rarities', 'affixes']}
                  d={d}
                  data={catalog}
                  update={update}
                />
              ) : (
                ['classes', 'npcs', 'effects'].includes(page) && (
                  <RpgLinks fields={['grants']} d={d} data={catalog} update={update} />
                )
              )}
            </div>
            {['items', 'effects', 'powers'].includes(page) && (
              <p>
                Optional Lua callbacks ·{' '}
                {page === 'items' ? 'onUse, onAlternate' : page === 'powers' ? 'onActivate' : 'onApply'}{' '}
                (actor, context) · Choose a server or shared project module.
              </p>
            )}
          </>
        ) : (
          <p>Create your first definition from the list.</p>
        )}
      </div>
      <dialog className="cache-dialog" ref={raw}>
        <h2>RPG catalog · YAML</h2>
        <textarea
          aria-label="RPG YAML"
          spellCheck={false}
          value={text}
          onChange={(e) => edit(e.target.value)}
        />
        {error && <p role="alert">{error}</p>}
        <button
          className="confirm"
          onClick={() => {
            if (commit(text)) raw.current?.close();
          }}
        >
          Apply YAML
        </button>
        <button
          onClick={() => {
            fail('');
            raw.current?.close();
          }}
        >
          Cancel
        </button>
      </dialog>
    </div>
  );
}
