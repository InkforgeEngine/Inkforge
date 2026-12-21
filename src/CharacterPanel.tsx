import { useEffect, useMemo, useState, type CSSProperties, type DragEvent } from 'react';
import {
  Backpack,
  BicepsFlexed,
  BookOpen,
  Box,
  ChevronRight,
  Circle,
  Crown,
  Diamond,
  Footprints,
  GripVertical,
  Hand,
  Package,
  Shield,
  Shirt,
  Sparkles,
  Sword,
  X,
} from 'lucide-react';
import * as T from 'three';
import { useRef } from 'react';
import {
  parseCatalog,
  sourceFor,
  slots,
  type ItemStack,
  type Verb,
  type Stats,
} from './engine/gameplay/catalog';
import { effectiveZone, librariesFor } from './engine/gameplay/library';
import {
  HOTBAR_DRAG_MIME,
  setActiveHotbarDrag,
  type HotbarEntry,
} from './engine/gameplay/hotbar';
import { resolveIconUrl } from './resources/icons';
import type { Session } from './engine/session';
import type { EngineViewport } from './engine/viewport';
import './character.css';

const outlines = {
  head: Crown,
  neck: Diamond,
  chest: Shirt,
  hands: Hand,
  legs: BicepsFlexed,
  feet: Footprints,
  mainHand: Sword,
  offHand: Shield,
  ring: Circle,
  belt: Package,
};
const label = (key: string) =>
  key
    .replace(/([A-Z])/g, ' $1')
    .trim()
    .replace(/^./, (s) => s.toUpperCase());
const identity = (item: ItemStack) => item.uid ?? item.id + '@' + item.index;
function bonuses(stats?: Stats) {
  return Object.entries(stats ?? {}).map(([name, n]) => (
    <span key={name}>
      {n >= 0 ? '+' : ''}
      {n} {name}
    </span>
  ));
}

function startHotbarDrag(e: DragEvent, entry: HotbarEntry) {
  setActiveHotbarDrag({ entry });
  e.dataTransfer.effectAllowed = 'copyMove';
  e.dataTransfer.setData(HOTBAR_DRAG_MIME, JSON.stringify({ entry }));
  e.dataTransfer.setData('text/plain', entry.id);
}

function endHotbarDrag() {
  setActiveHotbarDrag(null);
}

function Preview({ view, model }: { view: EngineViewport; model: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, fail] = useState(false);
  useEffect(() => {
    const obj = view.itemModel(model);
    const bounds = new T.Box3().setFromObject(obj);
    if (bounds.isEmpty()) {
      fail(true);
      return;
    }
    const renderer = new T.WebGLRenderer({ canvas: canvas.current!, alpha: true, antialias: true });
    renderer.setSize(300, 300, false);
    const scene = new T.Scene(),
      pivot = new T.Group(),
      cam = new T.PerspectiveCamera(35, 1, 0.01, 40);
    obj.position.sub(bounds.getCenter(new T.Vector3()));
    pivot.add(obj);
    pivot.scale.setScalar(2 / bounds.getSize(new T.Vector3()).length());
    const light = new T.DirectionalLight(0xffedce, 2);
    light.position.set(2, 4, 3);
    scene.add(pivot, new T.HemisphereLight(0xffffff, 0x9fa8ba, 2), light);
    cam.position.set(0, 1.1, 3.4);
    cam.lookAt(0, 0, 0);
    renderer.setAnimationLoop((t) => {
      pivot.rotation.y = t * 0.00055;
      renderer.render(scene, cam);
    });
    return () => {
      renderer.setAnimationLoop(null);
      renderer.dispose();
    };
  }, [view, model]);
  return error ? <p>Model unavailable</p> : <canvas ref={canvas} aria-label="Item model" />;
}

export function CharacterPanel({ s, view }: { s: Session; view: EngineViewport }) {
  const [open, show] = useState(false);
  const [chosen, pick] = useState('');
  const [powers, tab] = useState(false);
  const [preview, inspect] = useState(false);
  const [error, fail] = useState('');

  const remote = s.remote;
  const sheet = s.characterSheet;
  const libs = librariesFor(s.active);
  const eff = useMemo(() => effectiveZone(s.active), [s.active, libs]);
  const source = sourceFor(eff);
  const data = useMemo(() => parseCatalog(source), [source]);
  const items: ItemStack[] = Array.isArray(sheet?.items) ? sheet.items : [];
  const bag = items.filter((i) => !i.equipped);
  const selected =
    items.find((i) => identity(i) === chosen) ??
    items.find((i) => i.equipped === 'mainHand') ??
    bag[0] ??
    items[0];
  const definition = data.items[selected?.id] ?? {};
  const rarity = (item: ItemStack) => data.rarities[item.rarity ?? ''];
  const icon = (item: ItemStack) => {
    const key = data.items[item.id]?.icon ?? item.icon ?? '';
    const url = resolveIconUrl(key, s.active.library.images);
    return url ? <img alt="" src={url} draggable={false} /> : <Package />;
  };

  function request(verb: Verb = 'view', item?: ItemStack, power = '') {
    if (verb !== 'view') fail('');
    s.requestCharacter(verb, item, power);
  }

  useEffect(() => {
    function toggle() {
      if (document.querySelector('dialog[open]')) return;
      show((prev) => {
        const next = !prev;
        if (next) {
          view.releaseInput();
          fail('');
          pick('');
          inspect(false);
          s.refreshCharacter();
        }
        return next;
      });
    }
    s.addEventListener('character', toggle);
    return () => s.removeEventListener('character', toggle);
  }, [s, view]);

  // Capture-phase Escape closes CharacterPanel before Pause Menu or Playtest exit.
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      show(false);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => s.refreshCharacter(), 1000);
    return () => clearInterval(timer);
  }, [open, s]);

  useEffect(() => {
    if (s.characterError) fail(s.characterError);
    else if (sheet?.error) fail(sheet.error);
  }, [s.characterError, sheet?.error]);

  function slot(item?: ItemStack, slotName?: (typeof slots)[number]) {
    const Outline = slotName ? outlines[slotName] : Package;
    const title = item ? `${item.name ?? item.id} — drag to hotbar` : slotName ? label(slotName) : '';
    const select = () => {
      if (!item) return;
      pick(identity(item));
      inspect(false);
      tab(false);
      fail('');
    };
    const dragEntry: HotbarEntry | undefined = item
      ? { kind: 'item', id: item.id, ...(item.uid ? { uid: item.uid } : {}) }
      : undefined;
    return (
      <button
        type="button"
        className="gear-slot"
        aria-label={item ? (item.name ?? item.id) : title}
        aria-pressed={!powers && !!item && item === selected}
        title={title}
        disabled={!item}
        draggable={!!dragEntry}
        onDragStart={(e) => {
          if (dragEntry) startHotbarDrag(e, dragEntry);
        }}
        onDragEnd={endHotbarDrag}
        style={{ '--tint': item ? (rarity(item)?.color ?? '#969e9d') : '#545c5e' } as CSSProperties}
        onClick={select}
        onContextMenu={(e) => {
          e.preventDefault();
          select();
          if (item?.alternate) request('alternate', item);
        }}
      >
        {item ? icon(item) : slotName ? <Outline size={23} /> : null}
        {item && item.count > 1 && <b>{item.count}</b>}
      </button>
    );
  }

  if (!open) return null;

  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-label="Character"
      className="char-dialog char-panel"
    >
      <header>
        <div className="crest">
          <Sword size={25} />
        </div>
        <div>
          <small>{sheet?.class ? (data.classes[sheet.class]?.name ?? sheet.class) : 'Adventurer'}</small>
          <h2>{remote ? s.realm?.account : 'Character'}</h2>
        </div>
        <button aria-label="Close character" onClick={() => show(false)}>
          <X size={19} />
        </button>
      </header>
      {sheet?.items ? (
        <div className="char-body">
          <section className="char-left">
            <h3>Equipment</h3>
            <div className="char-doll">
              {(
                [
                  ['head', 'chest', 'mainHand', 'legs', 'feet'],
                  ['neck', 'hands', 'offHand', 'ring', 'belt'],
                ] as const
              ).map((side, i) => (
                <div key={i} className="gear-side">
                  {side.map((k) => (
                    <div key={k}>
                      {slot(
                        items.find((item) => item.equipped === k),
                        k,
                      )}
                      <small>{label(k)}</small>
                    </div>
                  ))}
                </div>
              ))}
            </div>
            <div className="char-stats">
              {Object.entries(sheet.stats ?? {})
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([name, n]) => (
                  <div key={name}>
                    {name}
                    <strong>{n}</strong>
                  </div>
                ))}
            </div>
            {Object.entries(sheet.active ?? {}).map(([key, t]) => (
              <p key={key} className="buff">
                {data.effects[key]?.name ?? key} · {t}s
              </p>
            ))}
          </section>
          <section className="char-right">
            <nav>
              <button aria-pressed={!powers} onClick={() => tab(false)}>
                <Backpack size={16} />
                Bag
              </button>
              <button aria-pressed={powers} onClick={() => tab(true)}>
                <BookOpen size={16} />
                Skills & feats
              </button>
              <span title="Capacity includes equipped gear">
                {items.length} / {sheet.capacity}
              </span>
            </nav>
            {powers ? (
              <div className="char-powers">
                {Object.entries(sheet.powers ?? {})
                  .sort()
                  .map(([id, sources]) => {
                    const d = data.powers[id];
                    const cd = sheet.cooldowns?.[id];
                    const toggledOn = !!sheet.toggles?.[id];
                    if (!d) return null;
                    const activatable = !!(d.effect || d.script || d.toggle);
                    const powerIcon = resolveIconUrl(d.icon, s.active.library.images);
                    return (
                      <article
                        key={id}
                        draggable={activatable}
                        className={activatable ? 'draggable' : undefined}
                        title={activatable ? 'Drag to hotbar' : undefined}
                        onDragStart={(e) => {
                          if (activatable) startHotbarDrag(e, { kind: 'power', id });
                        }}
                        onDragEnd={endHotbarDrag}
                      >
                        <div className="char-power-lead">
                          {activatable && (
                            <span className="char-drag-grip" aria-hidden="true">
                              <GripVertical size={14} />
                            </span>
                          )}
                          {powerIcon && (
                            <span className="char-power-icon">
                              <img alt="" src={powerIcon} draggable={false} />
                            </span>
                          )}
                          <div>
                            <small>
                              {d.kind}
                              {d.toggle ? ' · toggle' : ''}
                              {toggledOn ? ' · active' : ''}
                            </small>
                            <h4>{d.name ?? id}</h4>
                            <p>{d.description}</p>
                            <div className="char-bonus">
                              {bonuses(d.stats)}
                              {d.effect && (
                                <span>
                                  {data.effects[d.effect]?.name ?? d.effect}
                                  {d.duration ? ` · ${d.duration}s` : ''}
                                </span>
                              )}
                            </div>
                            <p className="char-source">
                              {sources
                                .map((src) => {
                                  const [kind, key] = src.split(':');
                                  return kind === 'class'
                                    ? (data.classes[key]?.name ?? key)
                                    : kind === 'npc'
                                      ? (data.npcs[key]?.name ?? key)
                                      : kind === 'gear'
                                        ? (items.find((i) => i.equipped === key)?.name ?? label(key))
                                        : kind === 'effect'
                                          ? (data.effects[key]?.name ?? key)
                                          : label(src);
                                })
                                .join(' · ')}
                            </p>
                          </div>
                        </div>
                        {activatable && (
                          <button disabled={!!cd && !toggledOn} onClick={() => request('activate', undefined, id)}>
                            {d.toggle ? (toggledOn ? 'Disable' : cd ? cd + 's' : 'Enable') : cd ? cd + 's' : 'Activate'}
                          </button>
                        )}
                      </article>
                    );
                  })}
                {!Object.keys(sheet.powers ?? {}).length && <p>No powers learned or equipped.</p>}
              </div>
            ) : (
              <>
                <div className="bag-grid">
                  {Array.from(
                    { length: Math.max(bag.length, Math.min(1024, sheet.capacity)) },
                    (_, i) => (
                      <div key={i}>
                        {i >= sheet.capacity - (items.length - bag.length) ? (
                          <div className="gear-reserved" title="Reserved for worn gear" />
                        ) : (
                          slot(bag[i])
                        )}
                      </div>
                    ),
                  )}
                </div>
                {selected ? (
                  <div className="char-item" key={identity(selected)}>
                    <div className="char-detail">
                      {preview && definition.model ? (
                        <Preview view={view} model={definition.model} />
                      ) : (
                        <div className="char-icon">{icon(selected)}</div>
                      )}
                      <div>
                        <small style={{ color: rarity(selected)?.color }}>
                          {[
                            rarity(selected)?.name,
                            selected.equipSlot ? label(selected.equipSlot) : 'Item',
                            selected.equipped ? 'Equipped' : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </small>
                        <h4>{selected.name ?? selected.id}</h4>
                        <p>{selected.description}</p>
                        <div className="char-bonus">
                          {bonuses(definition.stats)}
                          {Object.keys(selected.bonus ?? {}).length > 0 && (
                            <span className="char-rolled">Roll {bonuses(selected.bonus)}</span>
                          )}
                        </div>
                        {Array.isArray(selected.effects) && !!selected.effects.length && (
                          <p>
                            {selected.effects.map((id) => data.effects[id]?.name ?? id).join(' · ')}
                          </p>
                        )}
                        {definition.grants?.map((k) => (
                          <button key={k} className="granted" onClick={() => tab(true)}>
                            <Sparkles size={13} />
                            {data.powers[k]?.name ?? k}
                            <ChevronRight size={12} />
                          </button>
                        ))}
                      </div>
                    </div>
                    <footer>
                      {selected.equipSlot && (
                        <button
                          className="primary"
                          onClick={() => request(selected.equipped ? 'unequip' : 'equip', selected)}
                        >
                          {selected.equipped ? 'Unequip' : 'Equip'}
                        </button>
                      )}
                      {selected.usable && (
                        <button className="primary" onClick={() => request('use', selected)}>
                          {definition.teaches ? 'Learn' : 'Use'}
                        </button>
                      )}
                      {selected.alternate && (
                        <button onClick={() => request('alternate', selected)}>
                          Alternate · Right click
                        </button>
                      )}
                      {definition.model && (
                        <button onClick={() => inspect(!preview)}>
                          <Box size={14} />
                          {preview ? 'Icon' : 'View model'}
                        </button>
                      )}
                    </footer>
                  </div>
                ) : (
                  <p>Your bag is empty.</p>
                )}
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <p className="char-hint">Drag items or activatable skills onto the hotbar below.</p>
          </section>
        </div>
      ) : (
        <p className="char-wait">{error || sheet?.error || 'Loading character…'}</p>
      )}
    </section>
  );
}
