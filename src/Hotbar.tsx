import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  FlaskConical,
  Lock,
  Package,
  Shield,
  Sparkles,
  Sword,
  Swords,
  Unlock,
  UserRound,
  Zap,
} from 'lucide-react';
import { parseCatalog, sourceFor } from './engine/gameplay/catalog';
import { effectiveZone, librariesFor } from './engine/gameplay/library';
import {
  CONSUMABLE_SLOT_START,
  HOTBAR_CODES,
  HOTBAR_DRAG_MIME,
  HOTBAR_KEYS,
  HOTBAR_LAYERS,
  canPlaceInSlot,
  cycleHotbarLayer,
  findStackForEntry,
  getActiveHotbarDrag,
  isConsumableItem,
  isWeaponDef,
  setActiveHotbarDrag,
  subscribeHotbarDrag,
  type HotbarDragPayload,
  type HotbarEntry,
} from './engine/gameplay/hotbar';
import type { Session } from './engine/session';
import { hotbarManager, settingsManager } from './host';
import { resolveIconUrl } from './resources/icons';
import { inputArbiter } from './ui/inputArbiter';
import './hotbar.css';

function parseDragPayload(e: DragEvent): HotbarDragPayload | null {
  try {
    const raw = e.dataTransfer.getData(HOTBAR_DRAG_MIME);
    if (raw) {
      const parsed = JSON.parse(raw) as HotbarDragPayload;
      if (parsed?.entry?.kind && parsed?.entry?.id) return parsed;
    }
  } catch {
    // Fall back to in-memory active drag state.
  }
  return getActiveHotbarDrag();
}

export function Hotbar({ s }: { s: Session }) {
  useSyncExternalStore(s.subscribe, () => s.version);
  useSyncExternalStore(hotbarManager.subscribe, () => hotbarManager.version);
  useSyncExternalStore(settingsManager.subscribe, () => settingsManager.version);
  useSyncExternalStore(subscribeHotbarDrag, () => getActiveHotbarDrag());

  const [locked, setLocked] = useState(false);
  const [overSlot, setOverSlot] = useState<number | null>(null);
  const [flashSlot, setFlashSlot] = useState<number | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastWheel = useRef(0);
  const droppedInside = useRef(false);

  const zone = s.active;
  const libs = librariesFor(zone);
  const eff = useMemo(() => effectiveZone(zone), [zone, libs]);
  const source = sourceFor(eff);
  const catalog = useMemo(() => parseCatalog(source), [source]);
  const sheet = s.characterSheet;
  const profileKey = s.realm
    ? `realm:${s.realm.gateway.url}:${s.realm.account}`
    : `local:${zone.metadata.project || zone.id}`;

  const profile = hotbarManager.getProfile(profileKey, catalog, sheet);
  const activeLayer = profile.activeLayer;
  const slots = profile.layers[activeLayer];
  const activeDrag = getActiveHotbarDrag();
  const showHints = settingsManager.current.gameplay.showHudHints;

  const selectedWeaponStack = useMemo(() => {
    if (!s.selectedWeapon || !sheet?.items) return undefined;
    return sheet.items.find(
      (i) =>
        i.equipped === 'mainHand' &&
        i.id === s.selectedWeapon!.id &&
        (!s.selectedWeapon!.uid || i.uid === s.selectedWeapon!.uid),
    );
  }, [s.selectedWeapon, sheet?.items]);

  // Keep character sheet fresh while any cooldown or timed effect is ticking.
  const hasTimers =
    Object.keys(sheet?.cooldowns ?? {}).length > 0 || Object.keys(sheet?.active ?? {}).length > 0;
  useEffect(() => {
    if (!hasTimers) return;
    const timer = setInterval(() => s.refreshCharacter(), 1000);
    return () => clearInterval(timer);
  }, [hasTimers, s]);

  useEffect(() => () => clearTimeout(flashTimer.current), []);

  const flash = useCallback((idx: number) => {
    setFlashSlot(idx);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashSlot(null), 180);
  }, []);

  const activateSlot = useCallback(
    (index: number) => {
      const entry = slots[index];
      if (!entry) return;
      flash(index);

      if (entry.kind === 'action') {
        s.dispatchHotbarAction(entry.id);
        return;
      }

      if (entry.kind === 'power') {
        const def = catalog.powers[entry.id];
        if (!def || !(def.effect || def.script || def.toggle)) return;
        if (!sheet?.powers?.[entry.id]) {
          s.toast(`${def.name ?? entry.id} is not available`);
          return;
        }
        s.requestCharacter('activate', undefined, entry.id);
        return;
      }

      // Item binding: weapon -> select/equip, non-weapon gear -> equip/unequip, consumable -> use
      const def = catalog.items[entry.id];
      const stack = findStackForEntry(entry, sheet);
      if (!stack) {
        s.toast(`Out of ${def?.name ?? entry.id}`);
        return;
      }

      if (isWeaponDef(def) || stack.equipSlot === 'mainHand') {
        const alreadySelected =
          !!s.selectedWeapon &&
          s.selectedWeapon.id === stack.id &&
          (!s.selectedWeapon.uid || s.selectedWeapon.uid === stack.uid);
        if (alreadySelected) {
          s.selectWeapon(undefined);
        } else {
          if (!stack.equipped) s.requestCharacter('equip', stack);
          s.selectWeapon(stack);
        }
        return;
      }

      if (def?.equipSlot || stack.equipSlot) {
        s.requestCharacter(stack.equipped ? 'unequip' : 'equip', stack);
        return;
      }

      if (stack.usable || def?.consume || def?.effect || def?.teaches) {
        if (def?.spawnable && def.deployPrefab) {
          s.beginRuntimePlacement(stack, def.deployPrefab, def.deployRange ?? 8);
          return;
        }
        s.requestCharacter('use', stack);
        return;
      }

      if (stack.alternate) {
        s.requestCharacter('alternate', stack);
      }
    },
    [slots, catalog, sheet, s, flash],
  );

  // Number keys 1–= activate slots on the active layer; Ctrl+Scroll cycles layers 1–3.
  const hudVisible = s.hudConfig.hotbar !== false;
  useEffect(() => {
    if (!hudVisible) return;
    function onKey(e: KeyboardEvent) {
      if (e.repeat || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (inputArbiter.blocksHotbar(e.target)) return;
      const idx = (HOTBAR_CODES as readonly string[]).indexOf(e.code);
      if (idx < 0) return;
      e.preventDefault();
      activateSlot(idx);
    }

    function onWheel(e: WheelEvent) {
      if (!e.ctrlKey) return;
      if (inputArbiter.hasModal()) return;
      e.preventDefault();
      const now = performance.now();
      if (now - lastWheel.current < 80) return;
      lastWheel.current = now;
      const next = cycleHotbarLayer(activeLayer, e.deltaY);
      hotbarManager.setLayer(profileKey, next);
    }

    window.addEventListener('keydown', onKey);
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('wheel', onWheel);
    };
  }, [activateSlot, activeLayer, profileKey, hudVisible]);

  const activeBuffs = Object.entries(sheet?.active ?? {})
    .filter(([, sec]) => sec > 0)
    .sort(([a], [b]) => a.localeCompare(b));

  function handleDrop(e: DragEvent, targetSlot: number) {
    e.preventDefault();
    setOverSlot(null);
    if (locked) {
      setActiveHotbarDrag(null);
      return;
    }
    const payload = parseDragPayload(e);
    setActiveHotbarDrag(null);
    if (!payload) return;
    droppedInside.current = true;

    const result = payload.from
      ? hotbarManager.moveSlot(
          profileKey,
          payload.from.layer,
          payload.from.slot,
          activeLayer,
          targetSlot,
          catalog,
          sheet,
        )
      : hotbarManager.setSlot(profileKey, activeLayer, targetSlot, payload.entry, catalog, sheet);

    if (!result.ok && result.reason) {
      s.toast(result.reason);
    }
  }

  function renderSlotContent(entry: HotbarEntry | null, idx: number) {
    const isConsumableSlot = idx >= CONSUMABLE_SLOT_START;
    const keyLabel = HOTBAR_KEYS[idx];
    const invalidDrop =
      !!activeDrag && !locked && !canPlaceInSlot(idx, activeDrag.entry, catalog, sheet).ok;

    let label = isConsumableSlot ? `Consumable slot ${keyLabel}` : `Hotbar slot ${keyLabel}`;
    let iconNode = isConsumableSlot ? <FlaskConical className="hb-watermark" size={18} /> : null;
    let bottomRight = '';
    let bottomRightKind: 'cd' | 'count' | 'zero' = 'count';
    let isToggleActive = false;
    let isEquipped = false;
    let isSelectedWeapon = false;
    let isBuffActive = false;
    let onCooldown = false;
    let isDepleted = false;
    let rarityColor: string | undefined;

    if (entry?.kind === 'power') {
      const def = catalog.powers[entry.id];
      const url = resolveIconUrl(def?.icon, zone.library.images);
      const cd = sheet?.cooldowns?.[entry.id] ?? 0;
      const owned = !!sheet?.powers?.[entry.id];
      isToggleActive = !!sheet?.toggles?.[entry.id];
      isBuffActive = !!(def?.effect && (sheet?.active?.[def.effect] ?? 0) > 0);
      onCooldown = cd > 0;
      isDepleted = !owned;
      label = `${def?.name ?? entry.id} (${keyLabel})${def?.toggle ? ' · toggle' : ''}`;
      if (url) {
        iconNode = <img alt="" src={url} draggable={false} />;
      } else if (def?.toggle) {
        iconNode = <Shield size={20} />;
      } else if (def?.kind === 'ability') {
        iconNode = <Zap size={20} />;
      } else if (def?.kind === 'feat') {
        iconNode = <Sparkles size={20} />;
      } else {
        iconNode = <Swords size={20} />;
      }
      if (cd > 0) {
        bottomRight = `${cd}s`;
        bottomRightKind = 'cd';
      } else if (def?.effect && (sheet?.active?.[def.effect] ?? 0) > 0 && !isToggleActive) {
        bottomRight = `${sheet!.active[def.effect]}s`;
        bottomRightKind = 'cd';
      }
    } else if (entry?.kind === 'item') {
      const def = catalog.items[entry.id];
      const stack = findStackForEntry(entry, sheet);
      const url = resolveIconUrl(def?.icon ?? stack?.icon, zone.library.images);
      const consumable = isConsumableItem(entry.id, catalog, sheet);
      const weapon = isWeaponDef(def) || stack?.equipSlot === 'mainHand';
      label = `${def?.name ?? stack?.name ?? entry.id} (${keyLabel})`;
      iconNode = url ? <img alt="" src={url} draggable={false} /> : <Package size={20} />;
      rarityColor = stack?.rarity ? catalog.rarities[stack.rarity]?.color : undefined;

      if (!stack) {
        isDepleted = true;
        if (consumable || isConsumableSlot) {
          bottomRight = '0';
          bottomRightKind = 'zero';
        }
      } else if (weapon) {
        isSelectedWeapon =
          !!s.selectedWeapon &&
          s.selectedWeapon.id === stack.id &&
          (!s.selectedWeapon.uid || s.selectedWeapon.uid === stack.uid);
        isEquipped = !!stack.equipped && !isSelectedWeapon;
        label += isSelectedWeapon ? ' · LMB Primary / RMB Secondary' : ' · Select weapon';
      } else if (def?.equipSlot || stack.equipSlot) {
        isEquipped = !!stack.equipped;
        label += isEquipped ? ' · Equipped' : ' · Equip';
      } else {
        if (def?.effect && (sheet?.active?.[def.effect] ?? 0) > 0) {
          isBuffActive = true;
          bottomRight = `${sheet!.active[def.effect]}s`;
          bottomRightKind = 'cd';
        } else if (stack.count > 1 || consumable) {
          bottomRight = String(stack.count);
          bottomRightKind = 'count';
        }
      }
    } else if (entry?.kind === 'action') {
      const url = resolveIconUrl(entry.icon, zone.library.images);
      label = `${entry.label ?? entry.id} (${keyLabel})`;
      iconNode = url ? <img alt="" src={url} draggable={false} /> : <Zap size={18} />;
    }

    const classes = [
      'hb-slot',
      isConsumableSlot ? 'consumable' : '',
      entry ? 'filled' : 'empty',
      isToggleActive ? 'toggle-on' : '',
      isEquipped ? 'equipped' : '',
      isSelectedWeapon ? 'weapon-selected' : '',
      isBuffActive ? 'buff-on' : '',
      onCooldown ? 'cooldown' : '',
      isDepleted ? 'depleted' : '',
      flashSlot === idx ? 'flash' : '',
      overSlot === idx ? (invalidDrop ? 'drop-invalid' : 'drop-valid') : '',
      invalidDrop && overSlot !== idx ? 'drop-blocked' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <button
        key={idx}
        type="button"
        className={classes}
        aria-label={label}
        aria-pressed={isToggleActive || isSelectedWeapon || isEquipped}
        title={locked ? label : entry ? `${label} · Right-click to clear` : label}
        draggable={!!entry && !locked}
        style={rarityColor ? ({ '--hb-rarity': rarityColor } as React.CSSProperties) : undefined}
        onClick={() => activateSlot(idx)}
        onContextMenu={(e) => {
          e.preventDefault();
          if (locked || !entry) return;
          if (entry.kind === 'item' && s.selectedWeapon?.id === entry.id) {
            s.selectWeapon(undefined);
          }
          hotbarManager.clearSlot(profileKey, activeLayer, idx);
        }}
        onDragStart={(e) => {
          if (!entry || locked) {
            e.preventDefault();
            return;
          }
          droppedInside.current = false;
          const payload: HotbarDragPayload = { entry, from: { layer: activeLayer, slot: idx } };
          setActiveHotbarDrag(payload);
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData(HOTBAR_DRAG_MIME, JSON.stringify(payload));
          e.dataTransfer.setData('text/plain', entry.id);
        }}
        onDragEnd={(e) => {
          const dropEffect = e.dataTransfer.dropEffect;
          setActiveHotbarDrag(null);
          setOverSlot(null);
          if (!locked && !droppedInside.current && dropEffect === 'none') {
            hotbarManager.clearSlot(profileKey, activeLayer, idx);
          }
        }}
        onDragOver={(e) => {
          if (locked) return;
          e.preventDefault();
          const payload = getActiveHotbarDrag();
          const ok = !payload || canPlaceInSlot(idx, payload.entry, catalog, sheet).ok;
          e.dataTransfer.dropEffect = ok ? (payload?.from ? 'move' : 'copy') : 'none';
          if (overSlot !== idx) setOverSlot(idx);
        }}
        onDragLeave={() => {
          if (overSlot === idx) setOverSlot(null);
        }}
        onDrop={(e) => handleDrop(e, idx)}
      >
        <span className="hb-icon">{iconNode}</span>
        {onCooldown && <span className="hb-cd-overlay" aria-hidden="true" />}
        {(isToggleActive || isEquipped) && <span className="hb-status-pip" aria-hidden="true" />}
        {isSelectedWeapon && (
          <span className="hb-weapon-pip" aria-hidden="true">
            <Sword size={10} />
          </span>
        )}
        <span className="hb-corner-key">{keyLabel}</span>
        {bottomRight && (
          <span className={'hb-corner-val ' + bottomRightKind}>{bottomRight}</span>
        )}
      </button>
    );
  }

  if (!hudVisible) return null;

  return (
    <div className="hb-anchor" role="region" aria-label="Action hotbar">
      {(activeBuffs.length > 0 || selectedWeaponStack) && (
        <div className="hb-status-strip">
          {activeBuffs.map(([id, sec]) => (
            <span key={id} className="hb-buff-pill">
              <Sparkles size={12} />
              {catalog.effects[id]?.name ?? id}
              <strong>{sec}s</strong>
            </span>
          ))}
          {selectedWeaponStack && (
            <span className="hb-weapon-pill">
              <Sword size={12} />
              <strong>{selectedWeaponStack.name ?? selectedWeaponStack.id}</strong>
              <span className="hb-weapon-binds">
                <kbd>LMB</kbd> Primary · <kbd>RMB</kbd> Secondary
              </span>
              <button
                type="button"
                aria-label="Deselect weapon"
                onClick={() => s.selectWeapon(undefined)}
              >
                Sheathe
              </button>
            </span>
          )}
        </div>
      )}

      <div className="hb-bar">
        <div className="hb-slots">
          {slots.slice(0, CONSUMABLE_SLOT_START).map((entry, idx) => renderSlotContent(entry, idx))}
        </div>

        <span className="hb-divider" aria-hidden="true" />

        <div className="hb-slots hb-consumables" title="Consumables only (- and =)">
          {slots.slice(CONSUMABLE_SLOT_START).map((entry, i) =>
            renderSlotContent(entry, CONSUMABLE_SLOT_START + i),
          )}
        </div>

        <span className="hb-divider" aria-hidden="true" />

        <div className="hb-controls">
          <div className="hb-layer" title="Hotbar layer (Ctrl + Scroll)">
            <button
              type="button"
              aria-label="Next hotbar layer"
              onClick={() => hotbarManager.setLayer(profileKey, (activeLayer + 1) % HOTBAR_LAYERS)}
            >
              <ChevronUp size={13} />
            </button>
            <span aria-label={`Layer ${activeLayer + 1} of ${HOTBAR_LAYERS}`}>
              {activeLayer + 1}
            </span>
            <button
              type="button"
              aria-label="Previous hotbar layer"
              onClick={() =>
                hotbarManager.setLayer(profileKey, (activeLayer + HOTBAR_LAYERS - 1) % HOTBAR_LAYERS)
              }
            >
              <ChevronDown size={13} />
            </button>
          </div>

          <button
            type="button"
            className={'hb-tool' + (locked ? ' active' : '')}
            aria-label={locked ? 'Unlock hotbar' : 'Lock hotbar'}
            aria-pressed={locked}
            title={locked ? 'Hotbar locked' : 'Lock hotbar'}
            onClick={() => setLocked((v) => !v)}
          >
            {locked ? <Lock size={14} /> : <Unlock size={14} />}
          </button>

          <button
            type="button"
            className={'hb-tool' + (s.journalOpen ? ' active' : '')}
            aria-label="Journal"
            title="Journal (J)"
            onClick={() => s.toggleJournal()}
          >
            <BookOpen size={14} />
          </button>

          <button
            type="button"
            className="hb-tool"
            aria-label="Character"
            title="Character (C)"
            onClick={() => s.dispatchEvent(new Event('character'))}
          >
            <UserRound size={14} />
          </button>
        </div>
      </div>

      {showHints && (
        <div className="hb-hints">
          {s.mode === 'runtime' && (
            <span>
              <kbd>Esc</kbd> Menu
            </span>
          )}
          <span>
            <kbd>C</kbd> Character
          </span>
          <span>
            <kbd>J</kbd> Journal
          </span>
          <span>
            <kbd>Tab</kbd> Target
          </span>
          <span>
            <kbd>Ctrl+Scroll</kbd> Layer
          </span>
          <span>Right-drag Orbit</span>
        </div>
      )}
    </div>
  );
}
