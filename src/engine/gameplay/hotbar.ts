import type { Catalog, Definition, ItemStack, Sheet } from './catalog';

export const HOTBAR_LAYERS = 3;
export const HOTBAR_SLOTS = 12;
export const CONSUMABLE_SLOT_START = 10; // indices 10 ('-') and 11 ('=')

export const HOTBAR_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '='] as const;
export const HOTBAR_CODES = [
  'Digit1',
  'Digit2',
  'Digit3',
  'Digit4',
  'Digit5',
  'Digit6',
  'Digit7',
  'Digit8',
  'Digit9',
  'Digit0',
  'Minus',
  'Equal',
] as const;

export type HotbarEntry =
  | { kind: 'power'; id: string }
  | { kind: 'item'; id: string; uid?: string }
  | { kind: 'action'; id: string; label?: string; icon?: string };

export type HotbarProfile = {
  activeLayer: number;
  layers: (HotbarEntry | null)[][];
};

export type HotbarStoreData = {
  version: 1;
  profiles: Record<string, HotbarProfile>;
};

export type HotbarDragPayload = {
  entry: HotbarEntry;
  from?: { layer: number; slot: number };
};

export const HOTBAR_DRAG_MIME = 'application/x-inkforge-hotbar';

// Reactive in-memory drag tracker so drop targets know the payload during dragover
// (browsers and WebView2 restrict dataTransfer.getData() until the drop event).
let activeDrag: HotbarDragPayload | null = null;
const dragListeners = new Set<() => void>();

export function getActiveHotbarDrag(): HotbarDragPayload | null {
  return activeDrag;
}

export function setActiveHotbarDrag(payload: HotbarDragPayload | null): void {
  activeDrag = payload;
  for (const fn of dragListeners) fn();
}

export function subscribeHotbarDrag(fn: () => void): () => void {
  dragListeners.add(fn);
  return () => {
    dragListeners.delete(fn);
  };
}

export function emptyLayer(): (HotbarEntry | null)[] {
  return Array.from({ length: HOTBAR_SLOTS }, () => null);
}

export function emptyProfile(): HotbarProfile {
  return {
    activeLayer: 0,
    layers: Array.from({ length: HOTBAR_LAYERS }, emptyLayer),
  };
}

export function isWeaponDef(def?: Definition): boolean {
  return def?.equipSlot === 'mainHand';
}

export function findStackForEntry(
  entry: Extract<HotbarEntry, { kind: 'item' }>,
  sheet?: Sheet,
): ItemStack | undefined {
  const items = sheet?.items;
  if (!items?.length) return undefined;
  if (entry.uid) {
    const exact = items.find((i) => i.uid === entry.uid);
    if (exact) return exact;
  }
  return items.find((i) => i.id === entry.id);
}

export function isConsumableItem(id: string, catalog: Catalog, sheet?: Sheet): boolean {
  const def = catalog.items[id];
  if (def?.equipSlot) return false;
  const stack = sheet?.items?.find((i) => i.id === id);
  if (stack?.equipSlot) return false;
  return !!(def?.consume || def?.effect || def?.teaches || stack?.usable);
}

export function canPlaceInSlot(
  slotIndex: number,
  entry: HotbarEntry,
  catalog: Catalog,
  sheet?: Sheet,
): { ok: boolean; reason?: string } {
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= HOTBAR_SLOTS) {
    return { ok: false, reason: 'Invalid hotbar slot' };
  }
  if (slotIndex >= CONSUMABLE_SLOT_START) {
    if (entry.kind !== 'item' || !isConsumableItem(entry.id, catalog, sheet)) {
      return { ok: false, reason: 'Slots - and = are reserved for consumables only' };
    }
  }
  return { ok: true };
}

/** Scroll up (deltaY < 0) increases layer index (0 -> 1 -> 2 -> 0); scroll down decreases. */
export function cycleHotbarLayer(current: number, deltaY: number): number {
  const normalized = ((Math.floor(current) % HOTBAR_LAYERS) + HOTBAR_LAYERS) % HOTBAR_LAYERS;
  if (deltaY < 0) return (normalized + 1) % HOTBAR_LAYERS;
  if (deltaY > 0) return (normalized + HOTBAR_LAYERS - 1) % HOTBAR_LAYERS;
  return normalized;
}

/** Seed a sensible initial layout for a brand-new profile from the player's current sheet and catalog. */
export function seedDefaultProfile(catalog: Catalog, sheet?: Sheet): HotbarProfile {
  const profile = emptyProfile();
  const layer0 = profile.layers[0];
  let nextMain = 0;

  // 1. Place equipped (or owned) mainHand weapon in slot 0 ('1').
  const weapon =
    sheet?.items?.find((i) => i.equipped === 'mainHand') ??
    sheet?.items?.find((i) => i.equipSlot === 'mainHand' || isWeaponDef(catalog.items[i.id]));
  if (weapon) {
    layer0[nextMain++] = { kind: 'item', id: weapon.id, ...(weapon.uid ? { uid: weapon.uid } : {}) };
  } else {
    const starterWeapon = catalog.player.equip?.find((id) => isWeaponDef(catalog.items[id]));
    if (starterWeapon) {
      layer0[nextMain++] = { kind: 'item', id: starterWeapon };
    }
  }

  // 2. Place owned activatable powers (oneshot, toggleable, or scripted) on subsequent main slots.
  const powerIds = sheet?.powers ? Object.keys(sheet.powers).sort() : Object.keys(catalog.powers).sort();
  for (const id of powerIds) {
    if (nextMain >= CONSUMABLE_SLOT_START) break;
    const def = catalog.powers[id];
    if (!def || !(def.effect || def.script || def.toggle)) continue;
    layer0[nextMain++] = { kind: 'power', id };
  }

  // 3. Place consumables on reserved slots '-' (10) and '=' (11).
  const consumables: HotbarEntry[] = [];
  const seen = new Set<string>();
  const candidates = sheet?.items?.length
    ? sheet.items.map((i) => i.id)
    : Object.keys(catalog.player.items ?? {});
  for (const id of candidates) {
    if (seen.has(id)) continue;
    if (!isConsumableItem(id, catalog, sheet)) continue;
    seen.add(id);
    consumables.push({ kind: 'item', id });
    if (consumables.length >= HOTBAR_SLOTS - CONSUMABLE_SLOT_START) break;
  }
  for (let i = 0; i < consumables.length; i++) {
    layer0[CONSUMABLE_SLOT_START + i] = consumables[i];
  }

  return profile;
}

function sanitizeEntry(raw: unknown): HotbarEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id || obj.id.length > 80) return null;
  if (obj.kind === 'power') return { kind: 'power', id: obj.id };
  if (obj.kind === 'item') {
    const out: HotbarEntry = { kind: 'item', id: obj.id };
    if (typeof obj.uid === 'string' && obj.uid && obj.uid.length <= 100) out.uid = obj.uid;
    return out;
  }
  if (obj.kind === 'action') {
    const out: HotbarEntry = { kind: 'action', id: obj.id };
    if (typeof obj.label === 'string' && obj.label.trim()) out.label = obj.label.trim().slice(0, 64);
    if (typeof obj.icon === 'string' && obj.icon.trim()) out.icon = obj.icon.trim().slice(0, 128);
    return out;
  }
  return null;
}

function sanitizeProfile(raw: unknown): HotbarProfile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyProfile();
  const obj = raw as Record<string, unknown>;
  const activeLayer =
    typeof obj.activeLayer === 'number' && Number.isInteger(obj.activeLayer)
      ? Math.max(0, Math.min(HOTBAR_LAYERS - 1, obj.activeLayer))
      : 0;
  const rawLayers = Array.isArray(obj.layers) ? obj.layers : [];
  const layers = Array.from({ length: HOTBAR_LAYERS }, (_, li) => {
    const src = Array.isArray(rawLayers[li]) ? rawLayers[li] : [];
    return Array.from({ length: HOTBAR_SLOTS }, (_, si) => sanitizeEntry(src[si]));
  });
  return { activeLayer, layers };
}

export function validateHotbarStore(raw: unknown): HotbarStoreData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: 1, profiles: {} };
  }
  const obj = raw as Record<string, unknown>;
  const profiles: Record<string, HotbarProfile> = {};
  if (obj.profiles && typeof obj.profiles === 'object' && !Array.isArray(obj.profiles)) {
    for (const [k, v] of Object.entries(obj.profiles as Record<string, unknown>)) {
      if (!k || k.length > 256 || Object.hasOwn(Object.prototype, k)) continue;
      profiles[k] = sanitizeProfile(v);
    }
  }
  return { version: 1, profiles };
}

export type HotbarBackend = {
  load(): Promise<string | null>;
  save(text: string): Promise<void>;
};

export function browserHotbarBackend(storageKey = 'inkforge.hotbars.v1'): HotbarBackend {
  return {
    async load() {
      try {
        return typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey) : null;
      } catch {
        return null;
      }
    },
    async save(text) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, text);
      } catch {
        // Ignore storage quota errors in browser mode.
      }
    },
  };
}

export class HotbarManager extends EventTarget {
  private data: HotbarStoreData = { version: 1, profiles: {} };
  version = 0;
  loaded = false;

  constructor(private readonly backend: HotbarBackend) {
    super();
  }

  subscribe = (fn: () => void) => {
    this.addEventListener('change', fn);
    return () => this.removeEventListener('change', fn);
  };

  private emit() {
    this.version++;
    this.dispatchEvent(new Event('change'));
  }

  private persist() {
    const text = JSON.stringify(this.data, null, 2);
    void this.backend.save(text).catch(() => undefined);
    this.emit();
  }

  async load(): Promise<HotbarStoreData> {
    try {
      const text = await this.backend.load();
      if (text && text.trim()) {
        this.data = validateHotbarStore(JSON.parse(text));
      } else {
        this.data = { version: 1, profiles: {} };
      }
    } catch {
      this.data = { version: 1, profiles: {} };
    } finally {
      this.loaded = true;
      this.emit();
    }
    return this.data;
  }

  getProfile(profileKey: string, catalog: Catalog, sheet?: Sheet): HotbarProfile {
    if (!Object.hasOwn(this.data.profiles, profileKey)) {
      this.data.profiles[profileKey] = seedDefaultProfile(catalog, sheet);
      // Persist asynchronously so seeded defaults stay stable across restarts.
      if (this.loaded) void this.backend.save(JSON.stringify(this.data, null, 2)).catch(() => undefined);
    }
    return this.data.profiles[profileKey];
  }

  setLayer(profileKey: string, layer: number): void {
    const profile = this.data.profiles[profileKey] ?? emptyProfile();
    const clamped = ((Math.floor(layer) % HOTBAR_LAYERS) + HOTBAR_LAYERS) % HOTBAR_LAYERS;
    if (profile.activeLayer === clamped && Object.hasOwn(this.data.profiles, profileKey)) return;
    profile.activeLayer = clamped;
    this.data.profiles[profileKey] = profile;
    this.persist();
  }

  setSlot(
    profileKey: string,
    layer: number,
    slot: number,
    entry: HotbarEntry | null,
    catalog: Catalog,
    sheet?: Sheet,
  ): { ok: boolean; reason?: string } {
    if (layer < 0 || layer >= HOTBAR_LAYERS || slot < 0 || slot >= HOTBAR_SLOTS) {
      return { ok: false, reason: 'Invalid hotbar position' };
    }
    if (entry) {
      const check = canPlaceInSlot(slot, entry, catalog, sheet);
      if (!check.ok) return check;
    }
    const profile = this.getProfile(profileKey, catalog, sheet);
    profile.layers[layer][slot] = entry ? { ...entry } : null;
    this.persist();
    return { ok: true };
  }

  moveSlot(
    profileKey: string,
    fromLayer: number,
    fromSlot: number,
    toLayer: number,
    toSlot: number,
    catalog: Catalog,
    sheet?: Sheet,
  ): { ok: boolean; reason?: string } {
    if (
      fromLayer < 0 ||
      fromLayer >= HOTBAR_LAYERS ||
      fromSlot < 0 ||
      fromSlot >= HOTBAR_SLOTS ||
      toLayer < 0 ||
      toLayer >= HOTBAR_LAYERS ||
      toSlot < 0 ||
      toSlot >= HOTBAR_SLOTS
    ) {
      return { ok: false, reason: 'Invalid hotbar position' };
    }
    if (fromLayer === toLayer && fromSlot === toSlot) return { ok: true };
    const profile = this.getProfile(profileKey, catalog, sheet);
    const src = profile.layers[fromLayer][fromSlot];
    const dst = profile.layers[toLayer][toSlot];
    if (!src) return { ok: true };
    const checkDst = canPlaceInSlot(toSlot, src, catalog, sheet);
    if (!checkDst.ok) return checkDst;
    if (dst) {
      const checkSrc = canPlaceInSlot(fromSlot, dst, catalog, sheet);
      if (!checkSrc.ok) return checkSrc;
    }
    profile.layers[toLayer][toSlot] = src;
    profile.layers[fromLayer][fromSlot] = dst;
    this.persist();
    return { ok: true };
  }

  clearSlot(profileKey: string, layer: number, slot: number): void {
    if (layer < 0 || layer >= HOTBAR_LAYERS || slot < 0 || slot >= HOTBAR_SLOTS) return;
    const profile = this.data.profiles[profileKey];
    if (!profile || !profile.layers[layer][slot]) return;
    profile.layers[layer][slot] = null;
    this.persist();
  }
}
