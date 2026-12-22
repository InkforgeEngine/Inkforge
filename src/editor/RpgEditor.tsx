import { useEffect, useMemo, useRef, useState } from 'react';
import { stringify } from 'yaml';
import {
  ArrowDownAZ,
  ArrowLeft,
  ArrowUpAZ,
  Bot,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  Image as ImageIcon,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Swords,
  Trash2,
  X,
} from 'lucide-react';
import {
  collectKnownStats,
  computeEffectiveProfile,
  findReferences,
  isCallbackModule,
  parseCatalog,
  removeAndCleanReferences,
  renameRecordId,
  slots,
  sourceFor,
  validateBindings,
  type Catalog,
  type Definition,
  type Group,
} from '../engine/gameplay/catalog';
import {
  effectiveZone as resolveEffectiveZone,
  librariesFor,
  libraryResourceText,
  parseLibrary,
  rememberLibraries,
  type ConversationDef,
  type EncounterDef,
  type GameLibrary,
  type NarrativeDef,
} from '../engine/gameplay/library';
import type { NpcAiSpec } from '../engine/ai/types';
import type { Session } from '../engine/session';
import { storage } from '../host';
import { listIconOptions, resolveIconUrl } from '../resources/icons';
import { LuaModuleField } from './LuaModuleField';
import { DialogueTab, EncountersTab, NarrativeTab } from './NarrativeTabs';
import {
  assetPickerItems,
  groupFromId,
  labelFromId,
  ResourcePicker,
  type PickerItem,
} from './ResourcePicker';
import { formatSlot, LoadoutTable } from './RpgTable';
import { AssignedList, RecordPreviewPane } from './RpgPreviews';
import './rpg.css';

const PAGE_SIZE = 15;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const TRAIT_KEYS = ['greed', 'curiosity', 'industrious', 'courage', 'patience', 'teamwork'] as const;

type Page = Group | 'player' | 'dialogue' | 'narrative' | 'encounters';
type ItemType = 'equipment' | 'consumable' | 'material';

const TAB_LABELS: Record<Page, string> = {
  items: 'Items',
  powers: 'Skills & feats',
  effects: 'Effects',
  rarities: 'Rarities',
  classes: 'Classes',
  npcs: 'NPC archetypes',
  player: 'Starting loadout',
  dialogue: 'Dialogue',
  narrative: 'Narrative',
  encounters: 'Encounters',
};

const SINGULAR_LABELS: Record<Group, string> = {
  items: 'item',
  powers: 'power',
  effects: 'effect',
  rarities: 'rarity',
  classes: 'class',
  npcs: 'NPC archetype',
};

const FILTER_CHIPS: Partial<Record<Group, { id: string; label: string }[]>> = {
  items: [
    { id: 'all', label: 'All' },
    { id: 'equipment', label: 'Equipment' },
    { id: 'consumable', label: 'Consumable' },
    { id: 'material', label: 'Material' },
  ],
  powers: [
    { id: 'all', label: 'All' },
    { id: 'skill', label: 'Skill' },
    { id: 'feat', label: 'Feat' },
    { id: 'ability', label: 'Ability' },
  ],
  effects: [
    { id: 'all', label: 'All' },
    { id: 'fixed', label: 'Fixed' },
    { id: 'rolled', label: 'Rolled' },
  ],
};

const toYaml = (value: unknown) => stringify(value, { lineWidth: 100 });

function slugifyId(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'entry';
}

function itemTypeOf(d: Definition): ItemType {
  if (d.equipSlot) return 'equipment';
  if (d.consume || d.teaches || d.effect) return 'consumable';
  return 'material';
}

function summarizeStats(stats?: Record<string, number>, ranges?: Record<string, [number, number]>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(stats ?? {})) parts.push(`${v >= 0 ? '+' : ''}${v} ${k}`);
  for (const [k, [a, b]] of Object.entries(ranges ?? {})) parts.push(`${k} ${a}–${b}`);
  return parts.join(', ') || '—';
}

function Entry({
  value,
  save,
  type = 'text',
  label,
  min,
  max,
  step,
  placeholder,
}: {
  value?: string | number;
  save: (v: string) => void;
  type?: string;
  label: string;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
}) {
  return (
    <input
      key={String(value ?? '')}
      type={type}
      aria-label={label}
      placeholder={placeholder}
      min={min}
      max={max}
      step={step}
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

function DescriptionField({
  value,
  save,
}: {
  value?: string;
  save: (v: string) => void;
}) {
  return (
    <label className="rpg-desc-field">
      Description
      <textarea
        key={value ?? ''}
        aria-label="Description"
        rows={3}
        placeholder="Describe this entry for players and designers…"
        defaultValue={value ?? ''}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const next = e.target.value.trim();
          if (next !== (value ?? '')) save(next);
        }}
      />
    </label>
  );
}

function DerivedPreview({
  title,
  data,
  spec,
  baseSource,
}: {
  title: string;
  data: Catalog;
  spec: { class?: string; stats?: Record<string, number>; grants?: string[]; items?: Record<string, number>; equip?: string[] };
  baseSource?: string;
}) {
  const { stats, powers } = computeEffectiveProfile(data, spec, baseSource);
  const statEntries = Object.entries(stats).sort(([a], [b]) => a.localeCompare(b));
  return (
    <div className="rpg-preview-strip">
      <span className="rpg-preview-label">{title}</span>
      <div className="rpg-preview-stats">
        {statEntries.length ? (
          statEntries.map(([k, v]) => (
            <span key={k} className="rpg-stat-chip">
              <small>{k}</small>
              <strong>{v}</strong>
            </span>
          ))
        ) : (
          <small>No stats yet</small>
        )}
      </div>
      {powers.length > 0 && (
        <div className="rpg-preview-powers">
          {powers.map(({ id, sources }) => (
            <span
              key={id}
              className="rpg-power-chip"
              title={`Granted by: ${sources.join(', ')}`}
            >
              {data.powers[id]?.name ?? id}
              {sources.length > 1 && <small>×{sources.length}</small>}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function RpgEditor({
  s,
  onOpenScript,
  initialTarget,
  onConsumeTarget,
}: {
  s: Session;
  onOpenScript?: (key: string) => void;
  initialTarget?: { page: string; id: string };
  onConsumeTarget?: () => void;
}) {
  const zone = s.zone;
  const attachedRefs = zone.libraryRefs ?? [];
  const [scope, setScope] = useState<'local' | string>(() => zone.libraryRefs?.[0] ?? 'local');
  const [sharedLib, setSharedLib] = useState<GameLibrary | undefined>();
  const [sharedImpact, setSharedImpact] = useState<{ id: string; state: string }[]>([]);
  const [sharedWarning, setSharedWarning] = useState('');
  const [sharedBusy, setSharedBusy] = useState(false);

  useEffect(() => {
    setScope(zone.libraryRefs?.[0] ?? 'local');
  }, [zone.id]);

  const activeScope = scope !== 'local' && attachedRefs.includes(scope) ? scope : 'local';

  useEffect(() => {
    if (activeScope === 'local') {
      setSharedLib(undefined);
      setSharedImpact([]);
      setSharedWarning('');
      return;
    }
    let alive = true;
    setSharedBusy(true);
    setSharedWarning('');
    const loadShared = async () => {
      try {
        if (s.remoteAuthor) {
          const res = await fetch(
            new URL(`/libraries/${encodeURIComponent(activeScope)}`, s.remoteAuthor.gateway.url),
            { headers: { Authorization: 'Bearer ' + s.remoteAuthor.token } },
          );
          if (!res.ok) throw Error('Could not load shared library ' + activeScope);
          const data = (await res.json()) as {
            raw: string;
            affectedZones?: { id: string; state: string }[];
          };
          if (!alive) return;
          setSharedLib(parseLibrary(data.raw));
          setSharedImpact(data.affectedZones ?? []);
        } else {
          let lib = await storage.loadLibrary(activeScope);
          if (!lib) {
            const desc = s.resources.list().find((d) => d.kind === 'library' && d.id === activeScope);
            if (desc) lib = parseLibrary(await (await s.resources.read(desc)).text());
          }
          if (!alive) return;
          setSharedLib(lib ?? { version: 1, id: activeScope, name: activeScope, rpg: '{}' });
          setSharedImpact([]);
        }
      } catch (e) {
        if (alive) setError((e as Error).message);
      } finally {
        if (alive) setSharedBusy(false);
      }
    };
    void loadShared();
    return () => {
      alive = false;
    };
  }, [activeScope, s.remoteAuthor, s.resources]);

  const zoneLibs = librariesFor(zone);
  const effectiveZone = useMemo(() => resolveEffectiveZone(zone), [zone, zoneLibs]);
  const src = activeScope === 'local' ? sourceFor(zone) : (sharedLib?.rpg ?? '{}');
  const catalog = useMemo(() => parseCatalog(src), [src]);
  const knownStats = useMemo(() => collectKnownStats(catalog), [catalog]);
  const itemOptions = useMemo<PickerItem[]>(
    () =>
      Object.entries(catalog.items)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, def]) => ({
          id,
          name: def.name ?? id,
          subtitle: id,
          badge: def.equipSlot ? formatSlot(def.equipSlot) : 'item',
        })),
    [catalog.items],
  );
  const activeConversations: Record<string, ConversationDef> =
    activeScope === 'local'
      ? (zone.dialogue?.conversations ?? {})
      : (sharedLib?.dialogue?.conversations ?? {});
  const activeNarrative: Record<string, NarrativeDef> =
    activeScope === 'local'
      ? (zone.narrative?.entries ?? {})
      : (sharedLib?.narrative?.entries ?? {});
  const activeEncounters: Record<string, EncounterDef> =
    activeScope === 'local' ? (zone.encounters ?? {}) : (sharedLib?.encounters ?? {});
  const activePrefabs = activeScope === 'local' ? effectiveZone.prefabs : (sharedLib?.prefabs ?? effectiveZone.prefabs);

  const iconOptions = useMemo(() => listIconOptions(zone.library.images), [zone.library.images]);
  const modelOptions = useMemo(() => assetPickerItems(zone.assets), [zone.assets]);
  const powerOptions = useMemo<PickerItem[]>(
    () =>
      Object.entries(catalog.powers)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, def]) => ({
          id,
          name: def.name ?? id,
          subtitle: summarizeStats(def.stats) !== '—' ? `${id} · ${summarizeStats(def.stats)}` : id,
          group: def.kind ?? 'skill',
          badge: def.kind ?? 'skill',
          searchText: def.description,
        })),
    [catalog.powers],
  );
  const effectOptions = useMemo<PickerItem[]>(
    () =>
      Object.entries(catalog.effects)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, def]) => {
          const hasRanges = !!def.ranges && Object.keys(def.ranges).length > 0;
          const summary = summarizeStats(def.stats, def.ranges);
          return {
            id,
            name: def.name ?? id,
            subtitle: summary !== '—' ? `${id} · ${summary}` : id,
            group: hasRanges ? 'Rolled' : 'Fixed',
            badge: hasRanges ? 'rolled' : 'fixed',
            searchText: def.description,
          };
        }),
    [catalog.effects],
  );
  const rarityOptions = useMemo<PickerItem[]>(
    () =>
      Object.entries(catalog.rarities)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, def]) => ({
          id,
          name: def.name ?? id,
          subtitle: `${id} · weight ${def.weight ?? 1}`,
          color: def.color ?? '#9aa4b2',
          badge: `${def.rolls ?? 0} rolls`,
        })),
    [catalog.rarities],
  );
  const classOptions = useMemo<PickerItem[]>(
    () =>
      Object.entries(catalog.classes)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, def]) => {
          const summary = summarizeStats(def.stats);
          return {
            id,
            name: def.name ?? id,
            subtitle: summary !== '—' ? `${id} · ${summary}` : id,
            badge: `${def.grants?.length ?? 0} powers`,
            searchText: def.description,
          };
        }),
    [catalog.classes],
  );
  const moduleOptions = useMemo<PickerItem[]>(
    () =>
      Object.keys(zone.scripts)
        .filter((k) => isCallbackModule(zone, k))
        .sort((a, b) => a.localeCompare(b))
        .map((key) => ({
          id: key,
          name: labelFromId(key),
          subtitle: key,
          group: groupFromId(key, 'root'),
          badge: zone.scripts[key]?.audience ?? 'server',
        })),
    [zone.scripts, zone.imports],
  );

  const npcUsage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of zone.entities) {
      if (e.npc) counts.set(e.npc, (counts.get(e.npc) ?? 0) + 1);
    }
    return counts;
  }, [zone.entities]);
  const totalRarityWeight = useMemo(
    () => Object.values(catalog.rarities).reduce((sum, r) => sum + (r.weight ?? 1), 0),
    [catalog.rarities],
  );

  const [page, setPage] = useState<Page>('items');
  const [editingId, setEditingId] = useState<string>('');
  const [npcSubTab, setNpcSubTab] = useState<'profile' | 'loadout' | 'ai' | 'scripting'>('profile');
  const [query, setQuery] = useState('');
  const [chip, setChip] = useState('all');
  const [sortDesc, setSortDesc] = useState(false);
  const [tablePage, setTablePage] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState('');

  // Dialog states
  const newDialogRef = useRef<HTMLDialogElement>(null);
  const [newName, setNewName] = useState('');
  const [newId, setNewId] = useState('');
  const [newIdTouched, setNewIdTouched] = useState(false);
  const [newSubKind, setNewSubKind] = useState('equipment');

  const renameDialogRef = useRef<HTMLDialogElement>(null);
  const [renameValue, setRenameValue] = useState('');

  const bulkDialogRef = useRef<HTMLDialogElement>(null);
  const [bulkPatch, setBulkPatch] = useState<{
    equipSlot?: string;
    kind?: 'skill' | 'feat' | 'ability';
    script?: string;
    clearScript?: boolean;
    classId?: string;
    clearClass?: boolean;
    aiRole?: string;
    weight?: string;
    rolls?: string;
    addRarity?: string;
    addEffect?: string;
    addPower?: string;
  }>({});

  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const [deleteIds, setDeleteIds] = useState<string[]>([]);
  const [deleteRefs, setDeleteRefs] = useState<string[]>([]);

  const rawDialogRef = useRef<HTMLDialogElement>(null);
  const [rawText, setRawText] = useState('');

  // Jump directly into a specific record when navigated from Scene Inspector.
  useEffect(() => {
    if (!initialTarget) return;
    if (Object.hasOwn(TAB_LABELS, initialTarget.page)) {
      const targetPage = initialTarget.page as Page;
      const targetId = initialTarget.id;
      if (targetPage !== 'player' && targetPage !== 'dialogue' && targetPage !== 'narrative' && targetPage !== 'encounters') {
        const localCat = parseCatalog(sourceFor(zone));
        if (!Object.hasOwn(localCat[targetPage], targetId) && attachedRefs.length > 0) {
          const owner = (librariesFor(zone) ?? []).find(
            (lib) => !!lib.id && attachedRefs.includes(lib.id) && Object.hasOwn(parseCatalog(lib.rpg ?? '{}')[targetPage], targetId),
          );
          setScope(owner?.id ?? attachedRefs[0]);
        }
      }
      setPage(targetPage);
      setEditingId(targetId);
      setNpcSubTab('profile');
      setSelectedIds(new Set());
      setQuery('');
      setChip('all');
      setError('');
    }
    onConsumeTarget?.();
  }, [initialTarget, onConsumeTarget]);

  // Escape returns from Detail view to Catalog table when no modal dialog is open.
  useEffect(() => {
    if (!editingId || page === 'player') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if ((e.target as HTMLElement)?.closest('input,textarea,select')) return;
      e.preventDefault();
      setEditingId('');
      setError('');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editingId, page]);

  const group: Group | undefined =
    page === 'player' || page === 'dialogue' || page === 'narrative' || page === 'encounters'
      ? undefined
      : page;
  const list: Record<string, Definition> = group ? catalog[group] : {};
  const d: Definition | undefined =
    page === 'player' ? catalog.player : editingId && Object.hasOwn(list, editingId) ? list[editingId] : undefined;

  async function saveSharedLibrary(nextLib: GameLibrary) {
    setSharedLib(nextLib);
    setSharedWarning('');
    if (s.remoteAuthor) {
      const res = await fetch(
        new URL(`/libraries/${encodeURIComponent(activeScope)}`, s.remoteAuthor.gateway.url),
        {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + s.remoteAuthor.token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ raw: libraryResourceText(nextLib) }),
        },
      );
      const data = (await res.json()) as {
        error?: string;
        affectedZones?: { id: string; state: string }[];
        warning?: string;
      };
      if (!res.ok) throw Error(data.error || 'Failed to save shared library');
      if (data.affectedZones) setSharedImpact(data.affectedZones);
      if (data.warning) setSharedWarning(data.warning);
    } else {
      await storage.saveLibrary(activeScope, nextLib);
    }
    const existing = librariesFor(zone) ?? [];
    const replaced = existing.some((lib) => lib.id === activeScope)
      ? existing.map((lib) => (lib.id === activeScope ? nextLib : lib))
      : [...existing, nextLib];
    rememberLibraries(zone, replaced);
    s.notify();
    s.toast(`Saved shared library ${activeScope}`);
  }

  function updateSharedSection(patch: Partial<GameLibrary>) {
    if (!sharedLib) return;
    const nextLib: GameLibrary = { ...sharedLib, ...patch };
    void saveSharedLibrary(nextLib).catch((e) => setError((e as Error).message));
  }

  function commitCatalog(next: Catalog): boolean {
    return commitYaml(toYaml(next));
  }

  function commitYaml(source: string): boolean {
    try {
      const data = parseCatalog(source);
      if (activeScope !== 'local') {
        if (!sharedLib) throw Error('Shared library is still loading');
        void saveSharedLibrary({ ...sharedLib, rpg: source }).catch((e) =>
          setError((e as Error).message),
        );
        setError('');
        return true;
      }
      const remote = s.remoteAuthor;
      if (remote && (!remote.permissions.edit || !remote.permissions['scripts.server'] || remote.space)) {
        throw Error('Missing RPG editing permission');
      }
      validateBindings(data, effectiveZone);
      if (source !== src) s.change('rpg', source, 'editor.scripts');
      setError('');
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  function updateRecord(changes: Definition) {
    if (page === 'player') {
      commitCatalog({ ...catalog, player: { ...catalog.player, ...changes } });
      return;
    }
    if (!group || !editingId || !list[editingId]) return;
    const merged: Definition = { ...list[editingId], ...changes };
    for (const k of Object.keys(merged) as (keyof Definition)[]) {
      if (merged[k] === undefined) delete merged[k];
    }
    commitCatalog({ ...catalog, [group]: { ...list, [editingId]: merged } });
  }

  function switchTab(next: Page) {
    setPage(next);
    setEditingId('');
    setNpcSubTab('profile');
    setQuery('');
    setChip('all');
    setTablePage(0);
    setSelectedIds(new Set());
    setError('');
  }

  function jumpTo(targetPage: Page, targetId = '') {
    setPage(targetPage);
    setEditingId(targetPage === 'player' ? '' : targetId);
    setNpcSubTab('profile');
    setQuery('');
    setChip('all');
    setSelectedIds(new Set());
    setError('');
  }

  const filteredRows = useMemo(() => {
    if (!group) return [];
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return Object.entries(list)
      .filter(([, def]) => {
        if (chip === 'all') return true;
        if (group === 'items') return itemTypeOf(def) === chip;
        if (group === 'powers') return def.kind === chip;
        if (group === 'effects') {
          const hasRanges = !!def.ranges && Object.keys(def.ranges).length > 0;
          return chip === 'rolled' ? hasRanges : !hasRanges;
        }
        return true;
      })
      .map(([id, def]) => ({ id, def, name: def.name || id }))
      .filter(({ id, def, name }) => {
        if (!terms.length) return true;
        const text = [
          name,
          id,
          def.description ?? '',
          def.kind ?? '',
          def.equipSlot ?? '',
          def.script ?? '',
          def.class ?? '',
          def.ai?.role ?? '',
        ]
          .join(' ')
          .toLowerCase();
        return terms.every((t) => text.includes(t));
      })
      .sort(
        (a, b) =>
          (sortDesc ? -1 : 1) * (collator.compare(a.name, b.name) || collator.compare(a.id, b.id)),
      );
  }, [group, list, query, chip, sortDesc]);

  const lastPage = Math.max(0, Math.ceil(filteredRows.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(lastPage, tablePage);
  const pageStart = currentPage * PAGE_SIZE;
  const visibleRows = filteredRows.slice(pageStart, pageStart + PAGE_SIZE);
  const pageCheckedCount = visibleRows.filter((r) => selectedIds.has(r.id)).length;
  const editingIndex = editingId ? filteredRows.findIndex((r) => r.id === editingId) : -1;

  function openNewDialog() {
    if (!group) return;
    setNewName('');
    setNewId('');
    setNewIdTouched(false);
    setNewSubKind(group === 'items' ? 'equipment' : group === 'powers' ? 'skill' : 'fixed');
    setError('');
    newDialogRef.current?.showModal();
  }

  function submitNew() {
    if (!group) return;
    const id = (newIdTouched ? newId : slugifyId(newName)).trim();
    const displayName = newName.trim() || id;
    if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
      setError('ID must be 1–80 letters, numbers, underscores, or hyphens.');
      return;
    }
    if (Object.hasOwn(list, id)) {
      setError(`ID "${id}" already exists.`);
      return;
    }
    let initial: Definition = { name: displayName };
    if (group === 'items') {
      if (newSubKind === 'equipment') initial = { ...initial, equipSlot: 'mainHand' };
      else if (newSubKind === 'consumable') initial = { ...initial, consume: true, maxStack: 10 };
      else initial = { ...initial, maxStack: 64 };
    } else if (group === 'powers') {
      initial = { ...initial, kind: newSubKind as 'skill' | 'feat' | 'ability' };
    } else if (group === 'effects' && newSubKind === 'rolled') {
      initial = { ...initial, ranges: { Might: [1, 4] } };
    } else if (group === 'rarities') {
      initial = { ...initial, color: '#9aa4b2', weight: 10, rolls: 1 };
    } else if (group === 'npcs') {
      initial = {
        ...initial,
        ai: {
          enabled: true,
          role: 'npc',
          dialogueRole: 'any',
          sightRadius: 18,
          hearingRadius: 28,
          moveSpeed: 3.4,
          decisionCooldown: 1.8,
          useBuiltInLocomotion: true,
        },
      };
    }
    if (commitCatalog({ ...catalog, [group]: { ...list, [id]: initial } })) {
      newDialogRef.current?.close();
      setEditingId(id);
      setSelectedIds(new Set());
    }
  }

  function duplicateRecords(ids: string[]) {
    if (!group || !ids.length) return;
    const nextGroup = { ...list };
    const created: string[] = [];
    for (const srcId of ids) {
      const base = list[srcId];
      if (!base) continue;
      let copyId = `${srcId}_copy`;
      let n = 2;
      while (Object.hasOwn(nextGroup, copyId)) copyId = `${srcId}_copy${n++}`;
      nextGroup[copyId] = { ...structuredClone(base), name: `${base.name ?? srcId} (copy)` };
      created.push(copyId);
    }
    if (commitCatalog({ ...catalog, [group]: nextGroup })) {
      if (ids.length === 1 && editingId) setEditingId(created[0]);
      else setSelectedIds(new Set(created));
    }
  }

  function requestDelete(ids: string[]) {
    if (!group || !ids.length) return;
    const refs: string[] = [];
    for (const id of ids) {
      for (const r of findReferences(catalog, group, id, zone.entities)) {
        if (!refs.includes(r)) refs.push(r);
      }
    }
    setDeleteIds(ids);
    setDeleteRefs(refs);
    deleteDialogRef.current?.showModal();
  }

  function confirmDelete() {
    if (!group || !deleteIds.length) return;
    const cleaned = removeAndCleanReferences(catalog, group, deleteIds);
    if (commitCatalog(cleaned)) {
      if (group === 'npcs') {
        const drop = new Set(deleteIds);
        for (const e of zone.entities.filter((x) => x.npc && drop.has(x.npc))) {
          s.select(e.id);
          s.edit({ npc: undefined });
        }
      }
      if (deleteIds.includes(editingId)) setEditingId('');
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of deleteIds) next.delete(id);
        return next;
      });
      deleteDialogRef.current?.close();
    }
  }

  function submitRename() {
    if (!group || !editingId) return;
    const nextId = renameValue.trim();
    try {
      const updated = renameRecordId(catalog, group, editingId, nextId);
      if (commitCatalog(updated)) {
        if (group === 'npcs' && nextId !== editingId) {
          for (const e of zone.entities.filter((x) => x.npc === editingId)) {
            s.select(e.id);
            s.edit({ npc: nextId });
          }
        }
        setEditingId(nextId);
        renameDialogRef.current?.close();
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function submitBulkEdit() {
    if (!group || !selectedIds.size) return;
    const nextGroup = { ...list };
    for (const id of selectedIds) {
      const cur = structuredClone(nextGroup[id]);
      if (!cur) continue;
      if (group === 'items') {
        if (bulkPatch.equipSlot === '__clear__') {
          delete cur.equipSlot;
          delete cur.rarities;
          delete cur.grants;
          delete cur.effects;
        } else if (bulkPatch.equipSlot) {
          cur.equipSlot = bulkPatch.equipSlot;
          delete cur.consume;
        }
        if (bulkPatch.addRarity && cur.equipSlot) {
          cur.rarities = [...new Set([...(cur.rarities ?? []), bulkPatch.addRarity])];
        }
        if (bulkPatch.addEffect && cur.equipSlot) {
          cur.effects = [...new Set([...(cur.effects ?? []), bulkPatch.addEffect])];
        }
        if (bulkPatch.addPower && cur.equipSlot) {
          cur.grants = [...new Set([...(cur.grants ?? []), bulkPatch.addPower])];
        }
      }
      if (group === 'powers' && bulkPatch.kind) cur.kind = bulkPatch.kind;
      if (group === 'rarities') {
        if (bulkPatch.weight !== undefined && bulkPatch.weight !== '') cur.weight = Number(bulkPatch.weight);
        if (bulkPatch.rolls !== undefined && bulkPatch.rolls !== '') cur.rolls = Number(bulkPatch.rolls);
      }
      if (group === 'classes' && bulkPatch.addPower) {
        cur.grants = [...new Set([...(cur.grants ?? []), bulkPatch.addPower])];
      }
      if (group === 'npcs') {
        if (bulkPatch.clearClass) delete cur.class;
        else if (bulkPatch.classId) cur.class = bulkPatch.classId;
        if (bulkPatch.aiRole) cur.ai = { enabled: true, ...(cur.ai ?? {}), role: bulkPatch.aiRole };
        if (bulkPatch.addPower) cur.grants = [...new Set([...(cur.grants ?? []), bulkPatch.addPower])];
      }
      if (['items', 'powers', 'effects', 'npcs'].includes(group)) {
        if (bulkPatch.clearScript) delete cur.script;
        else if (bulkPatch.script) cur.script = bulkPatch.script;
      }
      nextGroup[id] = cur;
    }
    if (commitCatalog({ ...catalog, [group]: nextGroup })) {
      bulkDialogRef.current?.close();
      setBulkPatch({});
    }
  }

  function renderNumberMap(field: 'stats' | 'ranges', title: string) {
    if (!d) return null;
    const map = d[field] ?? {};
    const setEntry = (k: string, value: number | [number, number] | undefined) => {
      const next = { ...map };
      if (value === undefined) delete next[k];
      else (next as Record<string, unknown>)[k] = value;
      updateRecord({ [field]: Object.keys(next).length ? next : undefined });
    };
    const entries = Object.entries(map);
    return (
      <div className="rpg-section">
        <h3 className="rpg-section-title">{title}</h3>
        {entries.length > 0 && (
          <div className="rpg-stat-list">
            {entries.map(([stat, v]) => (
              <div key={stat} className="rpg-value-row">
                <span className="rpg-value-key">{stat}</span>
                {Array.isArray(v) ? (
                  <div className="rpg-range-inputs">
                    <Entry
                      label={`${stat} min`}
                      type="number"
                      value={v[0]}
                      save={(x) => setEntry(stat, [Number(x), v[1]])}
                    />
                    <span className="rpg-dash">–</span>
                    <Entry
                      label={`${stat} max`}
                      type="number"
                      value={v[1]}
                      save={(x) => setEntry(stat, [v[0], Number(x)])}
                    />
                  </div>
                ) : (
                  <Entry value={v} label={stat} type="number" save={(x) => setEntry(stat, Number(x))} />
                )}
                <button
                  type="button"
                  className="rpg-icon-btn"
                  title={'Remove ' + stat}
                  aria-label={'Remove ' + stat}
                  onClick={() => setEntry(stat, undefined)}
                >
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <form
          className="rpg-stat-add-form"
          onSubmit={(e) => {
            e.preventDefault();
            const el = e.currentTarget.elements.namedItem('stat') as HTMLInputElement;
            const stat = el.value.trim();
            if (stat && !Object.hasOwn(map, stat)) {
              setEntry(stat, field === 'ranges' ? [1, 5] : 1);
            }
            el.value = '';
          }}
        >
          <input
            name="stat"
            list="rpg-known-stats"
            placeholder={field === 'ranges' ? 'Stat ID (e.g. Might)' : 'Add stat (e.g. Guard)'}
            aria-label={'Add ' + title}
          />
          <button type="submit">
            <Plus size={14} />
            Add
          </button>
        </form>
      </div>
    );
  }

  function renderTableHeaders(g: Group) {
    switch (g) {
      case 'items':
        return (
          <>
            <th>Slot / Type</th>
            <th>Stats</th>
            <th className="col-num">Powers</th>
            <th className="col-num">Rarities</th>
            <th>Module</th>
          </>
        );
      case 'powers':
        return (
          <>
            <th>Type</th>
            <th>Effect</th>
            <th className="col-num">Cooldown</th>
            <th>Stats</th>
            <th>Module</th>
          </>
        );
      case 'effects':
        return (
          <>
            <th>Kind</th>
            <th>Fixed stats</th>
            <th>Rolled ranges</th>
            <th className="col-num">Powers</th>
            <th>Module</th>
          </>
        );
      case 'rarities':
        return (
          <>
            <th>Weight</th>
            <th className="col-num">Drop %</th>
            <th className="col-num">Effect rolls</th>
            <th>Stats</th>
          </>
        );
      case 'classes':
        return (
          <>
            <th>Stat bonuses</th>
            <th className="col-num">Powers</th>
          </>
        );
      case 'npcs':
        return (
          <>
            <th>Class</th>
            <th>AI Role</th>
            <th className="col-num">Powers</th>
            <th className="col-num">In scene</th>
          </>
        );
    }
  }

  function renderTableCells(g: Group, id: string, def: Definition) {
    switch (g) {
      case 'items': {
        const type = itemTypeOf(def);
        return (
          <>
            <td>
              <span className={'rpg-badge ' + type}>
                {def.equipSlot ? formatSlot(def.equipSlot) : type === 'consumable' ? 'Consumable' : 'Material'}
              </span>
            </td>
            <td className="rpg-cell-muted">{summarizeStats(def.stats)}</td>
            <td className="col-num">{def.grants?.length ?? 0}</td>
            <td className="col-num">{def.rarities?.length ?? 0}</td>
            <td className="rpg-cell-muted">{def.script ? def.script.split('/').pop() : '—'}</td>
          </>
        );
      }
      case 'powers':
        return (
          <>
            <td>
              <span className={'rpg-badge ' + (def.kind ?? 'skill')}>{def.kind ?? 'skill'}</span>
            </td>
            <td className="rpg-cell-muted">
              {def.effect
                ? `${catalog.effects[def.effect]?.name ?? def.effect} · ${def.duration ?? 0}s`
                : 'Passive'}
            </td>
            <td className="col-num">{def.cooldown ? `${def.cooldown}s` : '—'}</td>
            <td className="rpg-cell-muted">{summarizeStats(def.stats)}</td>
            <td className="rpg-cell-muted">{def.script ? def.script.split('/').pop() : '—'}</td>
          </>
        );
      case 'effects': {
        const hasRanges = !!def.ranges && Object.keys(def.ranges).length > 0;
        const hasStats = !!def.stats && Object.keys(def.stats).length > 0;
        return (
          <>
            <td>
              <span className={'rpg-badge ' + (hasRanges ? 'rolled' : 'fixed')}>
                {hasRanges && hasStats ? 'Fixed + Rolled' : hasRanges ? 'Rolled' : 'Fixed'}
              </span>
            </td>
            <td className="rpg-cell-muted">{summarizeStats(def.stats)}</td>
            <td className="rpg-cell-muted">{summarizeStats(undefined, def.ranges)}</td>
            <td className="col-num">{def.grants?.length ?? 0}</td>
            <td className="rpg-cell-muted">{def.script ? def.script.split('/').pop() : '—'}</td>
          </>
        );
      }
      case 'rarities': {
        const weight = def.weight ?? 1;
        const pct = totalRarityWeight > 0 ? ((weight / totalRarityWeight) * 100).toFixed(1) : '0.0';
        return (
          <>
            <td>{weight}</td>
            <td className="col-num">{pct}%</td>
            <td className="col-num">{def.rolls ?? 0}</td>
            <td className="rpg-cell-muted">{summarizeStats(def.stats)}</td>
          </>
        );
      }
      case 'classes':
        return (
          <>
            <td className="rpg-cell-muted">{summarizeStats(def.stats)}</td>
            <td className="col-num">{def.grants?.length ?? 0}</td>
          </>
        );
      case 'npcs': {
        const count = npcUsage.get(id) ?? 0;
        return (
          <>
            <td className="rpg-cell-muted">
              {def.class ? (catalog.classes[def.class]?.name ?? def.class) : '—'}
            </td>
            <td>
              {def.ai?.enabled ? (
                <span className="rpg-badge ai">
                  <Bot size={12} /> {def.ai.role ?? 'enabled'}
                </span>
              ) : (
                <span className="rpg-cell-muted">Static</span>
              )}
            </td>
            <td className="col-num">{def.grants?.length ?? 0}</td>
            <td className="col-num">{count}</td>
          </>
        );
      }
    }
  }

  const currentIconUrl = d ? resolveIconUrl(d.icon, zone.library.images) : undefined;

  return (
    <div className="rpg-editor">
      <datalist id="rpg-known-stats">
        {knownStats.map((st) => (
          <option key={st} value={st} />
        ))}
      </datalist>

      <div className="rpg-scope-bar">
        <span className="rpg-scope-label">Scope:</span>
        <button
          type="button"
          className={activeScope === 'local' ? 'active' : ''}
          onClick={() => {
            setScope('local');
            setEditingId('');
          }}
        >
          This Zone (Local)
        </button>
        {attachedRefs.map((refId) => (
          <button
            type="button"
            key={refId}
            className={activeScope === refId ? 'active' : ''}
            onClick={() => {
              setScope(refId);
              setEditingId('');
            }}
          >
            {refId}
          </button>
        ))}
        <button
          type="button"
          className="rpg-scope-new"
          disabled={!s.access.can('editor.scripts')}
          onClick={() => {
            const raw = prompt('New shared library ID (e.g. game:shared/library):', `${zone.id}:shared/library`);
            const id = raw?.trim();
            if (!id) return;
            const nextRefs = attachedRefs.includes(id) ? attachedRefs : [...attachedRefs, id];
            const empty: GameLibrary = { version: 1, id, name: id, rpg: '{}' };
            void storage
              .saveLibrary(id, empty)
              .then(() => {
                s.change('libraryRefs', nextRefs, 'editor.scripts');
                setScope(id);
                setSharedLib(empty);
                s.toast('Created shared library ' + id);
              })
              .catch((e) => setError((e as Error).message));
          }}
        >
          <Plus size={12} /> New shared library
        </button>
        {activeScope !== 'local' && sharedImpact.length > 0 && (
          <span
            className="rpg-impact-badge"
            title={sharedImpact.map((z) => `${z.id} (${z.state})`).join(', ')}
          >
            Used by {sharedImpact.length} zone{sharedImpact.length === 1 ? '' : 's'}
          </span>
        )}
        {sharedBusy && <span className="rpg-impact-badge">Loading…</span>}
      </div>
      {sharedWarning && <p role="status" className="rpg-warn">{sharedWarning}</p>}

      <div className="rpg-tabs" role="tablist" aria-label="RPG catalog sections">
        <strong>
          <Swords size={17} /> RPG
        </strong>
        {(Object.keys(TAB_LABELS) as Page[]).map((p) => {
          const count =
            p === 'player'
              ? null
              : p === 'dialogue'
                ? Object.keys(activeConversations).length
                : p === 'narrative'
                  ? Object.keys(activeNarrative).length
                  : p === 'encounters'
                    ? Object.keys(activeEncounters).length
                    : Object.keys(catalog[p]).length;
          return (
            <button
              type="button"
              key={p}
              role="tab"
              aria-selected={page === p}
              aria-pressed={page === p}
              onClick={() => switchTab(p)}
            >
              {TAB_LABELS[p]}
              {count !== null && <span className="rpg-tab-count">{count}</span>}
            </button>
          );
        })}
        <button
          type="button"
          className="rpg-yaml-btn"
          onClick={() => {
            setRawText(src);
            setError('');
            rawDialogRef.current?.showModal();
          }}
        >
          <FileCode2 size={15} />
          YAML
        </button>
      </div>

      <div className="rpg-workspace">
        {error && <p role="alert" className="rpg-alert">{error}</p>}

        {/* ---------- STARTING LOADOUT ---------- */}
        {page === 'player' && (
          <div className="rpg-page-body rpg-doc-body">
            <div className="rpg-page-header">
              <div>
                <h2>Starting loadout</h2>
                <p>Applied once to new characters. Playtest always starts with a fresh character.</p>
              </div>
              <div className="rpg-header-class">
                <ResourcePicker
                  compact
                  label="Default class"
                  value={catalog.player.class}
                  placeholder="None"
                  items={classOptions}
                  onChange={(classId) => updateRecord({ class: classId })}
                />
              </div>
            </div>
            <DerivedPreview
              title="Preview"
              data={catalog}
              spec={catalog.player}
              baseSource="player"
            />
            <LoadoutTable
              title="Starting inventory"
              itemsCatalog={catalog.items}
              items={catalog.player.items ?? {}}
              equip={catalog.player.equip ?? []}
              zoneImages={zone.library.images}
              onChange={(nextItems, nextEquip) =>
                updateRecord({
                  items: Object.keys(nextItems).length ? nextItems : undefined,
                  equip: nextEquip.length ? nextEquip : undefined,
                })
              }
            />
          </div>
        )}

        {/* ---------- DIALOGUE / NARRATIVE / ENCOUNTERS ---------- */}
        {page === 'dialogue' && (
          <div className="rpg-page-body">
            <DialogueTab
              conversations={activeConversations}
              itemOptions={itemOptions}
              onChange={(conversations) => {
                if (activeScope !== 'local') updateSharedSection({ dialogue: { conversations } });
                else s.change('dialogue', { conversations }, 'editor.scripts');
              }}
            />
          </div>
        )}
        {page === 'narrative' && (
          <div className="rpg-page-body">
            <NarrativeTab
              entries={activeNarrative}
              itemOptions={itemOptions}
              onChange={(entries) => {
                if (activeScope !== 'local') updateSharedSection({ narrative: { entries } });
                else s.change('narrative', { entries }, 'editor.scripts');
              }}
            />
          </div>
        )}
        {page === 'encounters' && (
          <div className="rpg-page-body">
            <EncountersTab
              encounters={activeEncounters}
              prefabs={activePrefabs}
              onChange={(encounters) => {
                if (activeScope !== 'local') updateSharedSection({ encounters });
                else s.change('encounters', encounters, 'editor.scripts');
              }}
            />
          </div>
        )}

        {/* ---------- CATALOG TABLE BROWSER ---------- */}
        {group && !editingId && (
          <div className="rpg-page-body">
            <div className="rpg-page-header">
              <div>
                <h2>
                  {TAB_LABELS[group]}{' '}
                  <span className="rpg-count-pill">{Object.keys(list).length}</span>
                </h2>
              </div>
              <button type="button" className="rpg-primary" onClick={openNewDialog}>
                <Plus size={15} />
                New {SINGULAR_LABELS[group]}
              </button>
            </div>

            <div className="rpg-toolbar">
              <div className="rpg-search-box">
                <Search size={15} />
                <input
                  type="search"
                  aria-label={'Search ' + TAB_LABELS[group]}
                  placeholder="Search catalog…"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setTablePage(0);
                  }}
                />
              </div>
              {FILTER_CHIPS[group] && (
                <div className="rpg-filter-chips" role="group" aria-label="Filter">
                  {FILTER_CHIPS[group]!.map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      aria-pressed={chip === c.id}
                      onClick={() => {
                        setChip(c.id);
                        setTablePage(0);
                      }}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {selectedIds.size > 0 && (
              <div className="rpg-bulk-bar" role="region" aria-label="Bulk actions">
                <strong>{selectedIds.size} selected</strong>
                <button type="button" onClick={() => duplicateRecords([...selectedIds])}>
                  <Copy size={14} /> Duplicate
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBulkPatch({});
                    bulkDialogRef.current?.showModal();
                  }}
                >
                  <SlidersHorizontal size={14} /> Bulk edit
                </button>
                <button
                  type="button"
                  className="danger"
                  onClick={() => requestDelete([...selectedIds])}
                >
                  <Trash2 size={14} /> Delete
                </button>
                <button type="button" className="end" onClick={() => setSelectedIds(new Set())}>
                  Clear
                </button>
              </div>
            )}

            <div className="rpg-catalog-card">
              <div className="rpg-catalog-scroll">
                <table className="rpg-catalog-table" aria-label={TAB_LABELS[group]}>
                  <thead>
                    <tr>
                      <th className="col-check">
                        <input
                          type="checkbox"
                          aria-label="Select this page"
                          disabled={!visibleRows.length}
                          checked={!!pageCheckedCount && pageCheckedCount === visibleRows.length}
                          ref={(el) => {
                            if (el) el.indeterminate = pageCheckedCount > 0 && pageCheckedCount < visibleRows.length;
                          }}
                          onChange={(e) => {
                            const next = new Set(selectedIds);
                            for (const r of visibleRows) {
                              if (e.target.checked) next.add(r.id);
                              else next.delete(r.id);
                            }
                            setSelectedIds(next);
                          }}
                        />
                      </th>
                      <th aria-sort={sortDesc ? 'descending' : 'ascending'}>
                        <button
                          type="button"
                          onClick={() => {
                            setSortDesc((v) => !v);
                            setTablePage(0);
                          }}
                        >
                          Name {sortDesc ? <ArrowUpAZ size={14} /> : <ArrowDownAZ size={14} />}
                        </button>
                      </th>
                      {renderTableHeaders(group)}
                      <th className="col-actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map(({ id, def, name }) => {
                      const checked = selectedIds.has(id);
                      const iconUrl = group === 'items' ? resolveIconUrl(def.icon, zone.library.images) : undefined;
                      return (
                        <tr
                          key={id}
                          data-checked={checked}
                          onDoubleClick={() => {
                            setEditingId(id);
                            setError('');
                          }}
                        >
                          <td className="col-check">
                            <input
                              type="checkbox"
                              aria-label={'Select ' + name}
                              checked={checked}
                              onChange={(e) => {
                                const next = new Set(selectedIds);
                                if (e.target.checked) next.add(id);
                                else next.delete(id);
                                setSelectedIds(next);
                              }}
                            />
                          </td>
                          <td>
                            <div className="rpg-item-cell">
                              {group === 'items' && (
                                <span className="rpg-icon-thumb">
                                  {iconUrl ? <img alt="" src={iconUrl} /> : <Swords size={14} />}
                                </span>
                              )}
                              {group === 'rarities' && (
                                <span
                                  className="rpg-swatch"
                                  style={{ background: def.color ?? '#9aa4b2' }}
                                />
                              )}
                              <div className="rpg-item-meta">
                                <strong>{name}</strong>
                                <small>{id}</small>
                              </div>
                            </div>
                          </td>
                          {renderTableCells(group, id, def)}
                          <td className="col-actions">
                            <button
                              type="button"
                              aria-label={'Edit ' + name}
                              onClick={() => {
                                setEditingId(id);
                                setError('');
                              }}
                            >
                              Edit
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {!visibleRows.length && (
                      <tr>
                        <td colSpan={8} className="rpg-empty-cell">
                          {query || chip !== 'all'
                            ? 'No records match your search or filter.'
                            : `No ${TAB_LABELS[group].toLowerCase()} yet. Click "+ New ${SINGULAR_LABELS[group]}" to create one.`}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <div className="rpg-pages">
                <span>
                  {filteredRows.length ? pageStart + 1 : 0}–{pageStart + visibleRows.length} of{' '}
                  {filteredRows.length}
                </span>
                <span className="rpg-hint-inline">Double-click a row to edit</span>
                <button
                  type="button"
                  disabled={!currentPage}
                  aria-label="Previous page"
                  onClick={() => setTablePage(currentPage - 1)}
                >
                  <ChevronLeft size={15} />
                </button>
                <span>
                  {currentPage + 1} / {lastPage + 1}
                </span>
                <button
                  type="button"
                  disabled={currentPage >= lastPage}
                  aria-label="Next page"
                  onClick={() => setTablePage(currentPage + 1)}
                >
                  <ChevronRight size={15} />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ---------- TWO-ZONE RECORD DETAIL VIEW (Flat Sheet + Live Preview) ---------- */}
        {group && editingId && d && (
          <div className="rpg-page-body" key={`${group}:${editingId}`}>
            <div className="rpg-detail-header">
              <button
                type="button"
                className="rpg-back-btn"
                onClick={() => {
                  setEditingId('');
                  setNpcSubTab('profile');
                  setError('');
                }}
              >
                <ArrowLeft size={15} />
                Back to {TAB_LABELS[group]}
              </button>
              <div className="rpg-detail-title">
                <h2>{d.name ?? editingId}</h2>
                <button
                  type="button"
                  className="rpg-id-chip"
                  title="Rename ID (updates all references)"
                  onClick={() => {
                    setRenameValue(editingId);
                    setError('');
                    renameDialogRef.current?.showModal();
                  }}
                >
                  <code>{editingId}</code>
                  <Pencil size={12} />
                </button>
              </div>
              <div className="rpg-detail-actions">
                {editingIndex >= 0 && (
                  <div className="rpg-pager-mini">
                    <button
                      type="button"
                      disabled={editingIndex <= 0}
                      title="Previous record"
                      onClick={() => {
                        setEditingId(filteredRows[editingIndex - 1].id);
                        setNpcSubTab('profile');
                      }}
                    >
                      <ChevronLeft size={15} />
                    </button>
                    <span>
                      {editingIndex + 1} / {filteredRows.length}
                    </span>
                    <button
                      type="button"
                      disabled={editingIndex >= filteredRows.length - 1}
                      title="Next record"
                      onClick={() => {
                        setEditingId(filteredRows[editingIndex + 1].id);
                        setNpcSubTab('profile');
                      }}
                    >
                      <ChevronRight size={15} />
                    </button>
                  </div>
                )}
                <button type="button" onClick={() => duplicateRecords([editingId])}>
                  <Copy size={14} /> Duplicate
                </button>
                <button type="button" className="danger" onClick={() => requestDelete([editingId])}>
                  <Trash2 size={14} /> Delete
                </button>
              </div>
            </div>

            <div className="rpg-sheet-layout">
              {/* LEFT (~68%): ONE calm flat property sheet */}
              <div className="rpg-sheet">
                {group === 'npcs' ? (
                  <>
                    <div className="rpg-subtabs" role="tablist" aria-label="NPC archetype sections">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={npcSubTab === 'profile'}
                        aria-pressed={npcSubTab === 'profile'}
                        onClick={() => setNpcSubTab('profile')}
                      >
                        Profile
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={npcSubTab === 'loadout'}
                        aria-pressed={npcSubTab === 'loadout'}
                        onClick={() => setNpcSubTab('loadout')}
                      >
                        Loadout
                        <span className="rpg-tab-count">{Object.keys(d.items ?? {}).length}</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={npcSubTab === 'ai'}
                        aria-pressed={npcSubTab === 'ai'}
                        onClick={() => setNpcSubTab('ai')}
                      >
                        AI &amp; Personality
                        {d.ai?.enabled && <span className="rpg-ai-dot" title="AI enabled" />}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={npcSubTab === 'scripting'}
                        aria-pressed={npcSubTab === 'scripting'}
                        onClick={() => setNpcSubTab('scripting')}
                      >
                        Scripting
                        <span className="rpg-tab-count">{npcUsage.get(editingId) ?? 0}</span>
                      </button>
                    </div>

                    {npcSubTab === 'profile' && (
                      <div className="rpg-sheet-body">
                        <div className="rpg-identity-fields">
                          <div className="rpg-identity-row">
                            <label className="rpg-grow">
                              Name
                              <Entry
                                value={d.name}
                                label="Name"
                                save={(v) => updateRecord({ name: v || undefined })}
                              />
                            </label>
                            <div className="rpg-field-class">
                              <ResourcePicker
                                label="Class"
                                value={d.class}
                                placeholder="None"
                                items={classOptions}
                                onChange={(classId) => updateRecord({ class: classId })}
                              />
                            </div>
                          </div>
                          <DescriptionField
                            value={d.description}
                            save={(v) => updateRecord({ description: v || undefined })}
                          />
                        </div>

                        <div className="rpg-tags-inline">
                          <span className="obj-picker-label">Default tags</span>
                          <div className="rpg-tag-row">
                            {(d.tags ?? []).map((tag) => (
                              <button
                                type="button"
                                key={tag}
                                className="rpg-tag-chip"
                                title={'Remove ' + tag}
                                onClick={() => {
                                  const next = (d.tags ?? []).filter((t) => t !== tag);
                                  updateRecord({ tags: next.length ? next : undefined });
                                }}
                              >
                                {tag} ×
                              </button>
                            ))}
                            <form
                              className="rpg-tag-form"
                              onSubmit={(e) => {
                                e.preventDefault();
                                const el = e.currentTarget.elements.namedItem('tag') as HTMLInputElement;
                                const tag = el.value.trim();
                                if (tag && !(d.tags ?? []).includes(tag)) {
                                  updateRecord({ tags: [...(d.tags ?? []), tag] });
                                }
                                el.value = '';
                              }}
                            >
                              <input name="tag" placeholder="Add tag (Enter)" aria-label="Add default tag" />
                              <button type="submit">
                                <Plus size={14} /> Add
                              </button>
                            </form>
                          </div>
                        </div>

                        <hr className="rpg-divider" />
                        {renderNumberMap('stats', 'Stat bonuses')}

                        <hr className="rpg-divider" />
                        <AssignedList
                          label="Granted powers"
                          addLabel="Add granted power"
                          assignedIds={d.grants ?? []}
                          items={powerOptions}
                          pickerTitle="Add granted power"
                          onChange={(ids) => updateRecord({ grants: ids.length ? ids : undefined })}
                          onJump={(id) => jumpTo('powers', id)}
                        />
                      </div>
                    )}

                    {npcSubTab === 'loadout' && (
                      <div className="rpg-sheet-body">
                        <LoadoutTable
                          title="NPC loadout"
                          itemsCatalog={catalog.items}
                          items={d.items ?? {}}
                          equip={d.equip ?? []}
                          zoneImages={zone.library.images}
                          onChange={(nextItems, nextEquip) =>
                            updateRecord({
                              items: Object.keys(nextItems).length ? nextItems : undefined,
                              equip: nextEquip.length ? nextEquip : undefined,
                            })
                          }
                        />
                      </div>
                    )}

                    {npcSubTab === 'ai' && (
                      <div className="rpg-sheet-body">
                        <label className="rpg-check">
                          <input
                            type="checkbox"
                            checked={!!d.ai?.enabled}
                            onChange={(e) => {
                              const enabled = e.target.checked;
                              updateRecord({
                                ai: enabled
                                  ? {
                                      role: 'npc',
                                      dialogueRole: 'any',
                                      sightRadius: 18,
                                      hearingRadius: 28,
                                      moveSpeed: 3.4,
                                      decisionCooldown: 1.8,
                                      useBuiltInLocomotion: true,
                                      ...(d.ai ?? {}),
                                      enabled: true,
                                    }
                                  : undefined,
                              });
                            }}
                          />
                          Enable autonomous AI for entities using this archetype
                        </label>

                        {d.ai?.enabled ? (
                          <>
                            <div className="rpg-prop-grid">
                              <label>
                                Role
                                <Entry
                                  label="AI role"
                                  value={d.ai.role ?? 'npc'}
                                  save={(role) => updateRecord({ ai: { ...d.ai!, role: role || 'npc' } })}
                                />
                              </label>
                              <label>
                                Dialogue role
                                <Entry
                                  label="Dialogue role"
                                  value={d.ai.dialogueRole ?? 'any'}
                                  save={(dialogueRole) =>
                                    updateRecord({ ai: { ...d.ai!, dialogueRole: dialogueRole || 'any' } })
                                  }
                                />
                              </label>
                              <label>
                                Sight radius
                                <Entry
                                  label="Sight radius"
                                  type="number"
                                  min={1}
                                  value={d.ai.sightRadius ?? 18}
                                  save={(v) => updateRecord({ ai: { ...d.ai!, sightRadius: Number(v) || 18 } })}
                                />
                              </label>
                              <label>
                                Hearing radius
                                <Entry
                                  label="Hearing radius"
                                  type="number"
                                  min={1}
                                  value={d.ai.hearingRadius ?? 28}
                                  save={(v) =>
                                    updateRecord({ ai: { ...d.ai!, hearingRadius: Number(v) || 28 } })
                                  }
                                />
                              </label>
                              <label>
                                Move speed
                                <Entry
                                  label="Move speed"
                                  type="number"
                                  min={0.1}
                                  step={0.1}
                                  value={d.ai.moveSpeed ?? 3.4}
                                  save={(v) => updateRecord({ ai: { ...d.ai!, moveSpeed: Number(v) || 3.4 } })}
                                />
                              </label>
                              <label>
                                Decision cooldown (s)
                                <Entry
                                  label="Decision cooldown"
                                  type="number"
                                  min={0.2}
                                  step={0.1}
                                  value={d.ai.decisionCooldown ?? 1.8}
                                  save={(v) =>
                                    updateRecord({ ai: { ...d.ai!, decisionCooldown: Number(v) || 1.8 } })
                                  }
                                />
                              </label>
                            </div>
                            <div className="rpg-ai-checks">
                              <label className="rpg-check">
                                <input
                                  type="checkbox"
                                  checked={d.ai.useBuiltInLocomotion ?? true}
                                  onChange={(e) =>
                                    updateRecord({
                                      ai: { ...d.ai!, useBuiltInLocomotion: e.target.checked } as Partial<NpcAiSpec>,
                                    })
                                  }
                                />
                                Built-in locomotion
                              </label>
                              <label className="rpg-check">
                                <input
                                  type="checkbox"
                                  checked={d.ai.conspicuous ?? false}
                                  onChange={(e) =>
                                    updateRecord({
                                      ai: { ...d.ai!, conspicuous: e.target.checked } as Partial<NpcAiSpec>,
                                    })
                                  }
                                />
                                Conspicuous
                              </label>
                            </div>

                            <hr className="rpg-divider" />
                            <div className="rpg-section">
                              <h3 className="rpg-section-title">Personality trait biases (−50 to +50)</h3>
                              <div className="rpg-trait-grid">
                                {TRAIT_KEYS.map((trait) => {
                                  const val = d.ai?.traitBiases?.[trait] ?? 0;
                                  return (
                                    <div key={trait} className="rpg-trait-row">
                                      <span className="rpg-trait-name">
                                        {trait[0].toUpperCase() + trait.slice(1)}
                                      </span>
                                      <input
                                        type="range"
                                        className="rpg-trait-slider"
                                        aria-label={trait + ' bias'}
                                        min={-50}
                                        max={50}
                                        step={5}
                                        value={val}
                                        onChange={(e) =>
                                          updateRecord({
                                            ai: {
                                              ...d.ai!,
                                              traitBiases: {
                                                ...(d.ai?.traitBiases ?? {}),
                                                [trait]: Number(e.target.value),
                                              },
                                            },
                                          })
                                        }
                                      />
                                      <span className={'rpg-trait-val ' + (val > 0 ? 'pos' : val < 0 ? 'neg' : '')}>
                                        {val > 0 ? `+${val}` : val}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </>
                        ) : (
                          <p className="rpg-assigned-empty">
                            This archetype is static. Enable AI to configure perception, movement, and personality trait biases.
                          </p>
                        )}
                      </div>
                    )}

                    {npcSubTab === 'scripting' && (
                      <div className="rpg-sheet-body">
                        <LuaModuleField
                          s={s}
                          kind="npcs"
                          recordId={editingId}
                          value={d.script}
                          onChange={(script) => updateRecord({ script })}
                          onOpenScript={onOpenScript}
                        />
                        <hr className="rpg-divider" />
                        <div className="rpg-section">
                          <h3 className="rpg-section-title">
                            Scene entities using this archetype
                            <span className="rpg-tab-count">
                              {zone.entities.filter((e) => e.npc === editingId).length}
                            </span>
                          </h3>
                          {(() => {
                            const matches = zone.entities.filter((e) => e.npc === editingId);
                            if (!matches.length) {
                              return (
                                <p className="rpg-assigned-empty">
                                  No scene entities reference this archetype yet. Assign it in the Scene Inspector or call{' '}
                                  <code>entity:SetNpcArchetype("{editingId}")</code> in Lua.
                                </p>
                              );
                            }
                            return (
                              <div className="rpg-npc-placements">
                                {matches.map((e) => (
                                  <div key={e.id} className="rpg-npc-placement-row">
                                    <Bot size={14} />
                                    <strong>{e.name}</strong>
                                    <code>{e.id}</code>
                                  </div>
                                ))}
                              </div>
                            );
                          })()}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="rpg-sheet-body">
                    {/* Top block: clickable Icon tile (Items) + Name + Type + multi-line Description */}
                    <div className="rpg-identity-block">
                      {(group === 'items' || group === 'powers') && (
                        <div className="rpg-icon-col">
                          <ResourcePicker
                            mode="grid"
                            value={d.icon}
                            items={iconOptions}
                            title="Choose icon"
                            onChange={(icon) => updateRecord({ icon })}
                            renderTrigger={({ open }) => (
                              <div className="rpg-icon-tile-wrap">
                                <button
                                  type="button"
                                  className="rpg-icon-tile"
                                  title={d.icon ? `Change icon (${d.icon})` : 'Choose icon'}
                                  aria-label="Icon"
                                  onClick={open}
                                >
                                  {currentIconUrl ? (
                                    <img alt="" src={currentIconUrl} />
                                  ) : (
                                    <ImageIcon size={26} />
                                  )}
                                  <span className="rpg-icon-tile-hint">
                                    {d.icon ? 'Change' : 'Set icon'}
                                  </span>
                                </button>
                                {d.icon && (
                                  <button
                                    type="button"
                                    className="rpg-icon-clear"
                                    title="Clear icon"
                                    aria-label="Clear icon"
                                    onClick={() => updateRecord({ icon: undefined })}
                                  >
                                    <X size={11} />
                                  </button>
                                )}
                              </div>
                            )}
                          />
                          {d.icon && (
                            <small className="rpg-icon-caption" title={d.icon}>
                              {d.icon}
                            </small>
                          )}
                        </div>
                      )}

                      <div className="rpg-identity-fields">
                        <div className="rpg-identity-row">
                          <label className="rpg-grow">
                            Name
                            <Entry
                              value={d.name}
                              label="Name"
                              save={(v) => updateRecord({ name: v || undefined })}
                            />
                          </label>
                          {group === 'items' && (
                            <div className="rpg-field-stack">
                              <span className="obj-picker-label">Item type</span>
                              <div className="segmented" role="group" aria-label="Item type">
                                {(['equipment', 'consumable', 'material'] as const).map((t) => (
                                  <button
                                    type="button"
                                    key={t}
                                    className={itemTypeOf(d) === t ? 'chosen' : ''}
                                    onClick={() => {
                                      if (t === 'equipment') {
                                        updateRecord({
                                          equipSlot: d.equipSlot ?? 'mainHand',
                                          consume: undefined,
                                          maxStack: undefined,
                                          teaches: undefined,
                                        });
                                      } else if (t === 'consumable') {
                                        updateRecord({
                                          equipSlot: undefined,
                                          rarities: undefined,
                                          grants: undefined,
                                          effects: undefined,
                                          consume: true,
                                          maxStack: d.maxStack ?? 10,
                                        });
                                      } else {
                                        updateRecord({
                                          equipSlot: undefined,
                                          rarities: undefined,
                                          grants: undefined,
                                          effects: undefined,
                                          consume: undefined,
                                          teaches: undefined,
                                          effect: undefined,
                                          duration: undefined,
                                          maxStack: d.maxStack ?? 64,
                                        });
                                      }
                                    }}
                                  >
                                    {t[0].toUpperCase() + t.slice(1)}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                          {group === 'powers' && (
                            <div className="rpg-field-stack">
                              <span className="obj-picker-label">Power type</span>
                              <div className="segmented" role="group" aria-label="Power type">
                                {(['skill', 'feat', 'ability'] as const).map((k) => (
                                  <button
                                    type="button"
                                    key={k}
                                    className={(d.kind ?? 'skill') === k ? 'chosen' : ''}
                                    onClick={() => updateRecord({ kind: k })}
                                  >
                                    {k[0].toUpperCase() + k.slice(1)}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                        <DescriptionField
                          value={d.description}
                          save={(v) => updateRecord({ description: v || undefined })}
                        />
                      </div>
                    </div>

                    {/* Core properties */}
                    {(group === 'items' || group === 'powers' || group === 'rarities') && (
                      <>
                        <hr className="rpg-divider" />
                        <div className="rpg-prop-grid">
                          {group === 'items' && itemTypeOf(d) === 'equipment' && (
                            <label>
                              Equipment slot
                              <select
                                aria-label="Equipment slot"
                                value={d.equipSlot ?? 'mainHand'}
                                onChange={(e) => updateRecord({ equipSlot: e.target.value })}
                              >
                                {slots.map((sl) => (
                                  <option key={sl} value={sl}>
                                    {formatSlot(sl)}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}
                          {group === 'items' && itemTypeOf(d) !== 'equipment' && (
                            <label>
                              Stack limit
                              <Entry
                                value={d.maxStack ?? 64}
                                label="Stack limit"
                                type="number"
                                min={1}
                                max={100000}
                                save={(v) => updateRecord({ maxStack: v ? Number(v) : undefined })}
                              />
                            </label>
                          )}
                          {group === 'items' && (
                            <ResourcePicker
                              label="3D Model"
                              value={d.model}
                              placeholder="None"
                              items={modelOptions}
                              title="Choose 3D model"
                              emptyText="No models in this zone library."
                              onChange={(model) => updateRecord({ model })}
                            />
                          )}
                          {group === 'items' && itemTypeOf(d) === 'consumable' && (
                            <ResourcePicker
                              label="Teaches power"
                              value={d.teaches}
                              placeholder="None"
                              items={powerOptions}
                              onChange={(teaches) => updateRecord({ teaches })}
                            />
                          )}
                          {group === 'powers' && (
                            <>
                              <label>
                                Cooldown (seconds)
                                <Entry
                                  value={d.cooldown}
                                  label="Cooldown (seconds)"
                                  type="number"
                                  min={0}
                                  save={(v) => updateRecord({ cooldown: v === '' ? undefined : Number(v) })}
                                />
                              </label>
                              <label className="rpg-check rpg-check-inline">
                                <input
                                  type="checkbox"
                                  checked={!!d.toggle}
                                  onChange={(e) => updateRecord({ toggle: e.target.checked || undefined })}
                                />
                                Toggleable (on/off aura or stance)
                              </label>
                            </>
                          )}
                          {(group === 'powers' || (group === 'items' && itemTypeOf(d) !== 'material')) && (
                            <>
                              <ResourcePicker
                                label="Timed effect"
                                value={d.effect}
                                placeholder="None"
                                items={effectOptions}
                                onChange={(effect) =>
                                  updateRecord({
                                    effect,
                                    duration: effect ? (d.duration ?? 10) : undefined,
                                  })
                                }
                              />
                              {d.effect && (
                                <label>
                                  Duration (seconds)
                                  <Entry
                                    value={d.duration}
                                    label="Duration (seconds)"
                                    type="number"
                                    min={1}
                                    save={(v) =>
                                      updateRecord({ duration: v === '' ? undefined : Number(v) })
                                    }
                                  />
                                </label>
                              )}
                            </>
                          )}
                          {group === 'items' && (
                            <>
                              {itemTypeOf(d) === 'consumable' && (
                                <label className="rpg-check rpg-check-inline">
                                  <input
                                    type="checkbox"
                                    checked={!!d.consume}
                                    onChange={(e) => updateRecord({ consume: e.target.checked })}
                                  />
                                  Consume on use
                                </label>
                              )}
                              <label className="rpg-check rpg-check-inline">
                                <input
                                  type="checkbox"
                                  checked={!!d.spawnable}
                                  onChange={(e) =>
                                    updateRecord({
                                      spawnable: e.target.checked || undefined,
                                      ...(e.target.checked
                                        ? {}
                                        : { deployPrefab: undefined, deployRange: undefined }),
                                    })
                                  }
                                />
                                Spawnable in world
                              </label>
                              {d.spawnable && (
                                <div className="rpg-field-row">
                                  <label>
                                    Deploy prefab
                                    <select
                                      aria-label="Deploy prefab"
                                      value={d.deployPrefab ?? ''}
                                      onChange={(e) =>
                                        updateRecord({ deployPrefab: e.target.value || undefined })
                                      }
                                    >
                                      <option value="">Choose prefab…</option>
                                      {Object.keys(activePrefabs)
                                        .sort((a, b) => a.localeCompare(b))
                                        .map((pid) => (
                                          <option key={pid} value={pid}>
                                            {activePrefabs[pid]?.name ?? pid}
                                          </option>
                                        ))}
                                    </select>
                                  </label>
                                  <label>
                                    Deploy range
                                    <Entry
                                      value={d.deployRange ?? 8}
                                      label="Deploy range"
                                      type="number"
                                      min={1}
                                      max={64}
                                      save={(v) =>
                                        updateRecord({ deployRange: v ? Number(v) : undefined })
                                      }
                                    />
                                  </label>
                                </div>
                              )}
                            </>
                          )}
                          {group === 'rarities' && (
                            <>
                              <label>
                                Frame color
                                <Entry
                                  value={d.color ?? '#9aa4b2'}
                                  label="Frame color"
                                  type="color"
                                  save={(v) => updateRecord({ color: v || undefined })}
                                />
                              </label>
                              <label>
                                <span>
                                  Weight{' '}
                                  <small className="rpg-inline-note">
                                    (
                                    {totalRarityWeight > 0
                                      ? (((d.weight ?? 1) / totalRarityWeight) * 100).toFixed(1)
                                      : '0.0'}
                                    % drop share)
                                  </small>
                                </span>
                                <Entry
                                  value={d.weight ?? 1}
                                  label="Weight"
                                  type="number"
                                  min={1}
                                  save={(v) => updateRecord({ weight: v === '' ? undefined : Number(v) })}
                                />
                              </label>
                              <label>
                                Effect rolls
                                <Entry
                                  value={d.rolls ?? 0}
                                  label="Effect rolls"
                                  type="number"
                                  min={0}
                                  save={(v) => updateRecord({ rolls: v === '' ? undefined : Number(v) })}
                                />
                              </label>
                            </>
                          )}
                        </div>
                      </>
                    )}

                    {/* Stats & Ranges (flat, zero nested cards) */}
                    {(group !== 'items' || !!d.equipSlot) && (
                      <>
                        <hr className="rpg-divider" />
                        <div className={group === 'effects' ? 'rpg-stats-pair' : undefined}>
                          {renderNumberMap('stats', 'Stat bonuses')}
                          {group === 'effects' && renderNumberMap('ranges', 'Rolled stat ranges')}
                        </div>
                      </>
                    )}

                    {/* Compact assigned chips + "+ Add" ResourcePicker */}
                    {group === 'items' && !!d.equipSlot && (
                      <>
                        <hr className="rpg-divider" />
                        <div className="rpg-assigned-group">
                          <AssignedList
                            label="Granted powers"
                            addLabel="Add granted power"
                            assignedIds={d.grants ?? []}
                            items={powerOptions}
                            pickerTitle="Add granted power"
                            onChange={(ids) => updateRecord({ grants: ids.length ? ids : undefined })}
                            onJump={(id) => jumpTo('powers', id)}
                          />
                          <AssignedList
                            label="Possible rarities"
                            addLabel="Add possible rarity"
                            assignedIds={d.rarities ?? []}
                            items={rarityOptions}
                            pickerTitle="Add possible rarity"
                            onChange={(ids) => updateRecord({ rarities: ids.length ? ids : undefined })}
                            onJump={(id) => jumpTo('rarities', id)}
                          />
                          <AssignedList
                            label="Possible effects"
                            addLabel="Add possible effect"
                            assignedIds={d.effects ?? []}
                            items={effectOptions}
                            pickerTitle="Add possible effect"
                            onChange={(ids) => updateRecord({ effects: ids.length ? ids : undefined })}
                            onJump={(id) => jumpTo('effects', id)}
                          />
                        </div>
                      </>
                    )}
                    {(group === 'classes' || group === 'effects') && (
                      <>
                        <hr className="rpg-divider" />
                        <AssignedList
                          label="Granted powers"
                          addLabel="Add granted power"
                          assignedIds={d.grants ?? []}
                          items={powerOptions}
                          pickerTitle="Add granted power"
                          onChange={(ids) => updateRecord({ grants: ids.length ? ids : undefined })}
                          onJump={(id) => jumpTo('powers', id)}
                        />
                      </>
                    )}

                    {/* Inline Lua module row */}
                    {['items', 'powers', 'effects'].includes(group) && (
                      <>
                        <hr className="rpg-divider" />
                        <LuaModuleField
                          s={s}
                          kind={group as 'items' | 'powers' | 'effects'}
                          recordId={editingId}
                          value={d.script}
                          onChange={(script) => updateRecord({ script })}
                          onOpenScript={onOpenScript}
                        />
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* RIGHT (~32%, sticky): ONE live WYSIWYG preview pane (zero form inputs) */}
              <RecordPreviewPane
                group={group}
                editingId={editingId}
                def={d}
                catalog={catalog}
                zoneImages={zone.library.images}
                sceneEntities={zone.entities}
                onJump={jumpTo}
              />
            </div>
          </div>
        )}
      </div>

      {/* ---------- NEW RECORD DIALOG ---------- */}
      <dialog className="cache-dialog rpg-modal" ref={newDialogRef}>
        <h2>New {group ? SINGULAR_LABELS[group] : 'record'}</h2>
        <div className="rpg-modal-body">
          <label>
            Display name
            <input
              autoFocus
              type="text"
              placeholder="e.g. Iron Sword"
              value={newName}
              onChange={(e) => {
                setNewName(e.target.value);
                if (!newIdTouched) setNewId(slugifyId(e.target.value));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitNew();
              }}
            />
          </label>
          <label>
            ID
            <input
              type="text"
              placeholder="iron_sword"
              value={newId}
              onChange={(e) => {
                setNewIdTouched(true);
                setNewId(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitNew();
              }}
            />
          </label>
          {group === 'items' && (
            <label>
              Type
              <select value={newSubKind} onChange={(e) => setNewSubKind(e.target.value)}>
                <option value="equipment">Equipment</option>
                <option value="consumable">Consumable</option>
                <option value="material">Material</option>
              </select>
            </label>
          )}
          {group === 'powers' && (
            <label>
              Power type
              <select value={newSubKind} onChange={(e) => setNewSubKind(e.target.value)}>
                <option value="skill">Skill</option>
                <option value="feat">Feat</option>
                <option value="ability">Ability</option>
              </select>
            </label>
          )}
          {group === 'effects' && (
            <label>
              Effect kind
              <select value={newSubKind} onChange={(e) => setNewSubKind(e.target.value)}>
                <option value="fixed">Fixed stats</option>
                <option value="rolled">Rolled stat ranges</option>
              </select>
            </label>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="rpg-modal-footer">
          <button type="button" className="confirm" onClick={submitNew}>
            Create
          </button>
          <button
            type="button"
            onClick={() => {
              setError('');
              newDialogRef.current?.close();
            }}
          >
            Cancel
          </button>
        </div>
      </dialog>

      {/* ---------- RENAME ID DIALOG ---------- */}
      <dialog className="cache-dialog rpg-modal" ref={renameDialogRef}>
        <h2>Rename ID</h2>
        <p>All references across the catalog{group === 'npcs' ? ' and scene entities' : ''} will be updated atomically.</p>
        <div className="rpg-modal-body">
          <label>
            New ID
            <input
              autoFocus
              type="text"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitRename();
              }}
            />
          </label>
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="rpg-modal-footer">
          <button type="button" className="confirm" onClick={submitRename}>
            Rename
          </button>
          <button
            type="button"
            onClick={() => {
              setError('');
              renameDialogRef.current?.close();
            }}
          >
            Cancel
          </button>
        </div>
      </dialog>

      {/* ---------- BULK EDIT DIALOG ---------- */}
      <dialog className="cache-dialog rpg-modal" ref={bulkDialogRef}>
        <h2>Bulk edit {selectedIds.size} {group ? TAB_LABELS[group].toLowerCase() : 'records'}</h2>
        <p>Only fields you change will be applied to selected records.</p>
        <div className="rpg-modal-body">
          {group === 'items' && (
            <>
              <label>
                Equipment slot
                <select
                  value={bulkPatch.equipSlot ?? ''}
                  onChange={(e) => setBulkPatch((p) => ({ ...p, equipSlot: e.target.value }))}
                >
                  <option value="">(unchanged)</option>
                  <option value="__clear__">Clear slot (make non-equipment)</option>
                  {slots.map((sl) => (
                    <option key={sl} value={sl}>
                      {formatSlot(sl)}
                    </option>
                  ))}
                </select>
              </label>
              <ResourcePicker
                label="Add rarity (equipment only)"
                value={bulkPatch.addRarity}
                placeholder="(none)"
                items={rarityOptions}
                onChange={(addRarity) => setBulkPatch((p) => ({ ...p, addRarity }))}
              />
              <ResourcePicker
                label="Add effect (equipment only)"
                value={bulkPatch.addEffect}
                placeholder="(none)"
                items={effectOptions}
                onChange={(addEffect) => setBulkPatch((p) => ({ ...p, addEffect }))}
              />
              <ResourcePicker
                label="Add granted power (equipment only)"
                value={bulkPatch.addPower}
                placeholder="(none)"
                items={powerOptions}
                onChange={(addPower) => setBulkPatch((p) => ({ ...p, addPower }))}
              />
            </>
          )}
          {group === 'powers' && (
            <label>
              Power type
              <select
                value={bulkPatch.kind ?? ''}
                onChange={(e) =>
                  setBulkPatch((p) => ({
                    ...p,
                    kind: (e.target.value || undefined) as 'skill' | 'feat' | 'ability' | undefined,
                  }))
                }
              >
                <option value="">(unchanged)</option>
                <option value="skill">Skill</option>
                <option value="feat">Feat</option>
                <option value="ability">Ability</option>
              </select>
            </label>
          )}
          {group === 'rarities' && (
            <>
              <label>
                Weight
                <input
                  type="number"
                  min={1}
                  placeholder="(unchanged)"
                  value={bulkPatch.weight ?? ''}
                  onChange={(e) => setBulkPatch((p) => ({ ...p, weight: e.target.value }))}
                />
              </label>
              <label>
                Effect rolls
                <input
                  type="number"
                  min={0}
                  placeholder="(unchanged)"
                  value={bulkPatch.rolls ?? ''}
                  onChange={(e) => setBulkPatch((p) => ({ ...p, rolls: e.target.value }))}
                />
              </label>
            </>
          )}
          {group === 'npcs' && (
            <>
              <ResourcePicker
                label="Class"
                value={bulkPatch.clearClass ? undefined : bulkPatch.classId}
                placeholder={bulkPatch.clearClass ? '(will clear)' : '(unchanged)'}
                items={classOptions}
                onChange={(classId) => setBulkPatch((p) => ({ ...p, classId, clearClass: false }))}
              />
              <label className="rpg-check">
                <input
                  type="checkbox"
                  checked={!!bulkPatch.clearClass}
                  onChange={(e) =>
                    setBulkPatch((p) => ({ ...p, clearClass: e.target.checked, classId: undefined }))
                  }
                />
                Clear class from selected NPCs
              </label>
              <label>
                AI role
                <input
                  type="text"
                  placeholder="(unchanged)"
                  value={bulkPatch.aiRole ?? ''}
                  onChange={(e) => setBulkPatch((p) => ({ ...p, aiRole: e.target.value }))}
                />
              </label>
            </>
          )}
          {(group === 'classes' || group === 'npcs') && (
            <ResourcePicker
              label="Add granted power"
              value={bulkPatch.addPower}
              placeholder="(none)"
              items={powerOptions}
              onChange={(addPower) => setBulkPatch((p) => ({ ...p, addPower }))}
            />
          )}
          {group && ['items', 'powers', 'effects', 'npcs'].includes(group) && (
            <>
              <ResourcePicker
                label="Lua module"
                value={bulkPatch.clearScript ? undefined : bulkPatch.script}
                placeholder={bulkPatch.clearScript ? '(will clear)' : '(unchanged)'}
                items={moduleOptions}
                onChange={(script) => setBulkPatch((p) => ({ ...p, script, clearScript: false }))}
              />
              <label className="rpg-check">
                <input
                  type="checkbox"
                  checked={!!bulkPatch.clearScript}
                  onChange={(e) =>
                    setBulkPatch((p) => ({ ...p, clearScript: e.target.checked, script: undefined }))
                  }
                />
                Clear Lua module from selected records
              </label>
            </>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="rpg-modal-footer">
          <button type="button" className="confirm" onClick={submitBulkEdit}>
            Apply to {selectedIds.size}
          </button>
          <button
            type="button"
            onClick={() => {
              setError('');
              bulkDialogRef.current?.close();
            }}
          >
            Cancel
          </button>
        </div>
      </dialog>

      {/* ---------- REFERENCE-AWARE DELETE DIALOG ---------- */}
      <dialog className="cache-dialog rpg-modal" ref={deleteDialogRef}>
        <h2>Delete {deleteIds.length === 1 ? deleteIds[0] : `${deleteIds.length} records`}?</h2>
        {deleteRefs.length > 0 ? (
          <>
            <p>The following references will be cleaned up:</p>
            <ul className="rpg-ref-list">
              {deleteRefs.slice(0, 12).map((r) => (
                <li key={r}>{r}</li>
              ))}
              {deleteRefs.length > 12 && <li>…and {deleteRefs.length - 12} more</li>}
            </ul>
          </>
        ) : (
          <p>Nothing else in this zone references {deleteIds.length === 1 ? 'this record' : 'these records'}.</p>
        )}
        <div className="rpg-modal-footer">
          <button type="button" className="danger" onClick={confirmDelete}>
            {deleteRefs.length > 0 ? 'Delete & clean references' : 'Delete'}
          </button>
          <button type="button" onClick={() => deleteDialogRef.current?.close()}>
            Cancel
          </button>
        </div>
      </dialog>

      {/* ---------- RAW YAML DIALOG ---------- */}
      <dialog className="cache-dialog rpg-yaml-modal" ref={rawDialogRef}>
        <h2>RPG catalog · YAML</h2>
        <textarea
          aria-label="RPG YAML"
          spellCheck={false}
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
        />
        {error && <p role="alert">{error}</p>}
        <div className="rpg-modal-footer">
          <button
            type="button"
            className="confirm"
            onClick={() => {
              if (commitYaml(rawText)) rawDialogRef.current?.close();
            }}
          >
            Apply YAML
          </button>
          <button
            type="button"
            onClick={() => {
              setError('');
              rawDialogRef.current?.close();
            }}
          >
            Cancel
          </button>
        </div>
      </dialog>
    </div>
  );
}
