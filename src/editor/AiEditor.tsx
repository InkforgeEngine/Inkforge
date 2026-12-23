import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Box, Link2, SlidersHorizontal, X } from 'lucide-react';
import type { Session } from '../engine/session';
import {
  ENGINE_AI_DEFINITIONS,
  type AffordanceChannelDefinition,
  type AffordanceProfileDefinition,
  type AiDefinitions,
} from '../engine/ai/definitions';
import {
  availableAffordanceChannels,
  findChannelReferences,
  findProfileReferences,
  humanizeAffordanceId,
  isBuiltinChannel,
  referencesOutsideScope,
  summarizeAffordanceValues,
  type AiReferenceConsumer,
} from '../engine/ai/affordances';
import { librariesFor, type GameLibrary } from '../engine/gameplay/library';
import { createAndAttachLibrary, listAvailableLibraries, loadSharedLibrary } from './sharedLibraryClient';
import {
  AiReferenceError,
  createChannelInScope,
  createProfileInScope,
  deleteChannelInScope,
  deleteProfileInScope,
  referenceSummary,
  renameChannelInScope,
  renameProfileInScope,
  updateChannelInScope,
  updateProfileInScope,
  type AiScope,
  type AiScopeSaveResult,
} from './aiAuthoring';
import {
  CatalogBulkBar,
  CatalogPageHeader,
  CatalogTabBar,
  CatalogToolbar,
} from './catalog/CatalogChrome';
import { CatalogScopeBar } from './catalog/CatalogScopeBar';
import {
  CatalogDialog,
  DeleteReferencesDialog,
  RenameIdDialog,
} from './catalog/CatalogDialogs';
import { CatalogTable } from './catalog/CatalogTable';
import { RecordEditorShell } from './catalog/RecordEditorShell';
import { useCatalogView } from './catalog/useCatalogView';
import { DescriptionField, Entry } from './fields';
import { ResourcePicker, type PickerItem } from './ResourcePicker';
import { AffordanceValueControl } from './Affordances';
import type { AiDefinitionKind } from './aiDefinitionsAuthoring';
import { AiAdditionalWorkspace, type AiAdditionalArea } from './AiAdditionalWorkspace';
import './catalog.css';
import './ai.css';

const PAGE_SIZE = 15;

export type AiWorkspaceSection = 'channels' | 'profiles';
export type AiWorkspaceTarget = {
  section: AiWorkspaceSection | AiAdditionalArea | 'considerations';
  id: string;
};

type CatalogRow = {
  id: string;
  name: string;
  description?: string;
  builtin: boolean;
  source: string;
  values?: Record<string, number>;
};

function slugId(raw: string, fallback: string): string {
  const id = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return id || fallback;
}

function describeReference(ref: AiReferenceConsumer): string {
  const scope = ref.scope === 'local' ? 'This Zone' : ref.scope;
  return `${ref.label} · ${scope}`;
}

function UsagePanel({
  title,
  summary,
  references,
  onOpenReference,
}: {
  title: string;
  summary: string;
  references: readonly AiReferenceConsumer[];
  onOpenReference?: (ref: AiReferenceConsumer) => void;
}) {
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const ref of references) map.set(ref.kind, (map.get(ref.kind) ?? 0) + 1);
    return [...map.entries()];
  }, [references]);
  return (
    <div className="rpg-preview-pane ai-preview-pane">
      <div className="rpg-preview-eyebrow">Preview &amp; usage</div>
      <div className="rpg-preview-card ai-usage-card">
        <h3>{title}</h3>
        <p className="field-hint">{summary}</p>
        <div className="ai-usage-counts">
          <strong>{references.length} reference{references.length === 1 ? '' : 's'}</strong>
          {counts.map(([kind, count]) => (
            <span className="ai-usage-chip" key={kind}>
              {kind.replace('-', ' ')} {count}
            </span>
          ))}
        </div>
        {references.length > 0 ? (
          <ul className="ai-usage-list">
            {references.map((ref, index) => (
              <li key={`${ref.kind}:${ref.scope}:${ref.label}:${index}`}>
                {onOpenReference && (ref.kind === 'profile' || ref.kind === 'entity' || ref.kind === 'prefab' || ref.kind === 'prefab-override') ? (
                  <button
                    type="button"
                    className="ai-link ai-usage-link"
                    onClick={() => onOpenReference(ref)}
                    title={
                      ref.kind === 'profile'
                        ? 'Open profile in its owning scope'
                        : 'Open consumer in Scene or prefab source'
                    }
                  >
                    <Link2 /> {describeReference(ref)}
                  </button>
                ) : (
                  <span>{describeReference(ref)}</span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="field-hint">No authored consumers currently reference this definition.</p>
        )}
      </div>
    </div>
  );
}

export function AiEditor({
  s,
  initialTarget,
  onConsumeTarget,
  onBackToScene,
  onOpenSceneEntity,
  onOpenScript,
}: {
  s: Session;
  initialTarget?: AiWorkspaceTarget;
  onConsumeTarget?: () => void;
  onBackToScene?: () => void;
  onOpenSceneEntity?: (id: string) => void;
  onOpenScript?: (id: string) => void;
}) {
  const zone = s.zone;
  const attachedRefs = zone.libraryRefs ?? [];
  const [scope, setScope] = useState<string>('local');
  const [sharedLib, setSharedLib] = useState<GameLibrary | undefined>();
  const sharedLibRef = useRef<GameLibrary | undefined>(undefined);
  const [sharedImpact, setSharedImpact] = useState<{ id: string; state: string }[]>([]);
  const [sharedWarning, setSharedWarning] = useState('');
  const [sharedBusy, setSharedBusy] = useState(false);
  const [error, setError] = useState('');
  const [section, setSection] = useState<AiWorkspaceSection>('channels');
  const [editingId, setEditingId] = useState('');
  const [area, setArea] = useState<'affordances' | AiAdditionalArea>('affordances');
  const [definitionFocus, setDefinitionFocus] = useState<
    { kind: AiDefinitionKind; id: string } | undefined
  >();
  const operationQueue = useRef<Promise<void>>(Promise.resolve());

  const activeScope: AiScope =
    scope === 'local' || attachedRefs.includes(scope) ? scope : 'local';

  useEffect(() => {
    setScope('local');
    setEditingId('');
    setArea('affordances');
    setDefinitionFocus(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zone.id]);

  useEffect(() => {
    if (activeScope === 'local') {
      setSharedLib(undefined);
      sharedLibRef.current = undefined;
      setSharedImpact([]);
      setSharedWarning('');
      setSharedBusy(false);
      setError('');
      return;
    }
    let alive = true;
    setSharedBusy(true);
    setError('');
    void Promise.all([
      loadSharedLibrary(s, activeScope),
      listAvailableLibraries(s).catch(() => []),
    ])
      .then(([lib, list]) => {
        if (!alive) return;
        setSharedLib(lib);
        sharedLibRef.current = lib;
        setSharedImpact(list.find((entry) => entry.id === activeScope)?.affectedZones ?? []);
      })
      .catch((err) => {
        if (!alive) return;
        setSharedLib(undefined);
        sharedLibRef.current = undefined;
        setError((err as Error).message);
      })
      .finally(() => {
        if (alive) setSharedBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [activeScope, zone.id, s.remoteAuthor]);

  const canEdit =
    s.access.can('editor.scripts') && !s.remoteAuthor?.space && !sharedBusy;

  const scopeAi: AiDefinitions =
    activeScope === 'local' ? (zone.ai ?? {}) : (sharedLib?.ai ?? {});

  const channelRecords = useMemo(() => {
    const out: Record<string, CatalogRow> = {};
    for (const [id, def] of Object.entries(ENGINE_AI_DEFINITIONS.channels ?? {})) {
      out[id] = {
        id,
        name: def.name?.trim() || humanizeAffordanceId(id),
        description: def.description,
        builtin: true,
        source: 'Built-in',
      };
    }
    for (const [id, def] of Object.entries(scopeAi.channels ?? {})) {
      out[id] = {
        id,
        name: def.name?.trim() || humanizeAffordanceId(id),
        description: def.description,
        builtin: false,
        source: activeScope === 'local' ? 'This Zone' : activeScope,
      };
    }
    return out;
  }, [scopeAi.channels, activeScope]);

  const profileRecords = useMemo(() => {
    const out: Record<string, CatalogRow> = {};
    for (const [id, def] of Object.entries(scopeAi.profiles ?? {})) {
      out[id] = {
        id,
        name: def.name?.trim() || humanizeAffordanceId(id),
        description: def.description,
        builtin: false,
        source: activeScope === 'local' ? 'This Zone' : activeScope,
        values: def.values,
      };
    }
    return out;
  }, [scopeAi.profiles, activeScope]);

  const getSearchText = (_id: string, row: CatalogRow, name: string) =>
    [
      name,
      row.id,
      row.description ?? '',
      row.source,
      ...Object.keys(row.values ?? {}),
      ...Object.values(row.values ?? {}),
    ].join(' ');

  const channelView = useCatalogView<CatalogRow>({
    records: channelRecords,
    pageSize: PAGE_SIZE,
    getSearchText,
    selectionKey: `${activeScope}:affordances:channels`,
  });
  const profileView = useCatalogView<CatalogRow>({
    records: profileRecords,
    pageSize: PAGE_SIZE,
    getSearchText,
    selectionKey: `${activeScope}:affordances:profiles`,
  });
  const view = section === 'channels' ? channelView : profileView;
  const records = section === 'channels' ? channelRecords : profileRecords;

  useEffect(() => {
    if (!initialTarget) return;
    const { section: targetSection, id } = initialTarget;
    if (targetSection !== 'channels' && targetSection !== 'profiles') {
      const area = targetSection === 'considerations' ? 'actions' : targetSection;
      const kind = targetSection === 'considerations' ? 'considerations' : targetSection;
      const localCollection = (zone.ai as Record<string, Record<string, unknown> | undefined> | undefined)?.[
        kind
      ];
      let targetScope: string | undefined;
      if (localCollection && Object.hasOwn(localCollection, id)) targetScope = 'local';
      else {
        for (const lib of librariesFor(zone) ?? []) {
          if (
            lib.id &&
            Object.hasOwn(
              ((lib.ai as Record<string, Record<string, unknown> | undefined> | undefined)?.[kind]) ?? {},
              id,
            )
          ) {
            targetScope = lib.id;
            break;
          }
        }
      }
      if (targetScope) setScope(targetScope);
      setArea(area);
      setDefinitionFocus({ kind, id });
      setEditingId('');
      setError('');
      onConsumeTarget?.();
      return;
    }
    let targetScope: string | undefined;
    if (targetSection === 'profiles') {
      if (Object.hasOwn(zone.ai?.profiles ?? {}, id)) targetScope = 'local';
      else {
        for (const lib of librariesFor(zone) ?? []) {
          if (lib.id && Object.hasOwn(lib.ai?.profiles ?? {}, id)) {
            targetScope = lib.id;
            break;
          }
        }
      }
    } else if (!Object.hasOwn(ENGINE_AI_DEFINITIONS.channels ?? {}, id)) {
      if (Object.hasOwn(zone.ai?.channels ?? {}, id)) targetScope = 'local';
      else {
        for (const lib of librariesFor(zone) ?? []) {
          if (lib.id && Object.hasOwn(lib.ai?.channels ?? {}, id)) {
            targetScope = lib.id;
            break;
          }
        }
      }
    }
    if (targetScope) setScope(targetScope);
    setSection(targetSection);
    setEditingId(id);
    setError('');
    channelView.setSelectedIds(new Set());
    profileView.setSelectedIds(new Set());
    channelView.setQuery('', false);
    profileView.setQuery('', false);
    onConsumeTarget?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTarget, onConsumeTarget]);

  useEffect(() => {
    if (!editingId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if ((e.target as HTMLElement)?.closest('input,textarea,select')) return;
      e.preventDefault();
      setEditingId('');
      setError('');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editingId]);

  const rememberLibrary = (library: GameLibrary) => {
    setSharedLib(library);
    sharedLibRef.current = library;
  };

  const applyResult = (result: AiScopeSaveResult) => {
    if (result.library) rememberLibrary(result.library);
    if (result.outcome?.affectedZones) setSharedImpact(result.outcome.affectedZones);
    if (result.outcome?.warning !== undefined) setSharedWarning(result.outcome.warning);
  };

  const openDefinition = (kind: AiDefinitionKind, id: string) => {
    const nextArea: AiAdditionalArea =
      kind === 'behaviours'
        ? 'behaviours'
        : kind === 'actions' || kind === 'considerations'
          ? 'actions'
          : kind === 'personalities'
            ? 'personalities'
            : kind === 'situations'
              ? 'situations'
              : 'factProviders';
    setArea(nextArea);
    setDefinitionFocus({ kind, id });
    setEditingId('');
    setError('');
  };

  const runOperation = (fn: () => Promise<void>) => {
    const next = operationQueue.current.then(fn, fn);
    operationQueue.current = next.catch(() => undefined);
    return next;
  };

  const activeChannels = useMemo(
    () =>
      availableAffordanceChannels(zone).map((channel) => ({
        ...channel,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [zone, zone.ai, zone.libraryRefs, s.version],
  );
  const channelInfoMap = useMemo(
    () => new Map(activeChannels.map((channel) => [channel.id, channel])),
    [activeChannels],
  );

  const editingRow = editingId ? records[editingId] : undefined;
  const editingChannelDef =
    section === 'channels' && editingRow && activeScope === 'local' && !editingRow.builtin
      ? zone.ai?.channels?.[editingId]
      : section === 'channels' && editingRow && activeScope !== 'local' && !editingRow.builtin
        ? sharedLib?.ai?.channels?.[editingId]
        : undefined;
  const editingProfileDef =
    section === 'profiles' && editingRow
      ? activeScope === 'local'
        ? zone.ai?.profiles?.[editingId]
        : sharedLib?.ai?.profiles?.[editingId]
      : undefined;

  const channelUsage = useMemo(
    () => (section === 'channels' && editingId ? findChannelReferences(zone, editingId) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [section, editingId, zone, zone.ai, zone.libraryRefs, s.version],
  );
  const profileUsage = useMemo(
    () => (section === 'profiles' && editingId ? findProfileReferences(zone, editingId) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [section, editingId, zone, zone.ai, zone.libraryRefs, s.version],
  );

  const editingIndex = editingId ? view.rows.findIndex((row) => row.id === editingId) : -1;

  const newRecordRef = useRef<HTMLDialogElement>(null);
  const [newName, setNewName] = useState('');
  const [newId, setNewId] = useState('');
  const [newIdTouched, setNewIdTouched] = useState(false);
  const [newDescription, setNewDescription] = useState('');
  const [newError, setNewError] = useState('');

  const renameDialogRef = useRef<HTMLDialogElement>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState('');

  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const [deleteIds, setDeleteIds] = useState<string[]>([]);
  const [deleteRefs, setDeleteRefs] = useState<string[]>([]);

  const blockedDialogRef = useRef<HTMLDialogElement>(null);
  const [blockedMessage, setBlockedMessage] = useState('');
  const [blockedRefs, setBlockedRefs] = useState<AiReferenceConsumer[]>([]);

  // The new-record dialog shares the CatalogDialog component across sections.
  const activeNewDialogRef = newRecordRef;

  function openNewDialog() {
    setNewName('');
    setNewId('');
    setNewIdTouched(false);
    setNewDescription('');
    setNewError('');
    activeNewDialogRef.current?.showModal();
  }

  function submitNew() {
    const kind = section === 'channels' ? 'channel' : 'profile';
    const id = (newIdTouched ? newId : slugId(newName, kind + '_copy')).trim();
    if (!id) {
      setNewError('ID is required.');
      return;
    }
    if (Object.hasOwn(records, id) || (section === 'channels' && Object.hasOwn(ENGINE_AI_DEFINITIONS.channels ?? {}, id))) {
      setNewError(`ID "${id}" already exists in this scope or is reserved.`);
      return;
    }
    const name = newName.trim() || id;
    const description = newDescription.trim() || undefined;
    void runOperation(async () => {
      try {
        const result =
          section === 'channels'
            ? await createChannelInScope(
                s,
                activeScope,
                id,
                { name, ...(description ? { description } : {}) },
                sharedLibRef.current,
              )
            : await createProfileInScope(
                s,
                activeScope,
                id,
                { name, ...(description ? { description } : {}), values: {} },
                sharedLibRef.current,
              );
        applyResult(result);
        activeNewDialogRef.current?.close();
        setEditingId(id);
        setNewError('');
        view.setSelectedIds(new Set());
        s.toast(`Created ${kind} ${id}`);
      } catch (err) {
        setNewError((err as Error).message);
      }
    });
  }

  function duplicateIds(ids: string[]) {
    const candidates = ids.filter((id) => !(section === 'channels' && isBuiltinChannel(id)));
    if (!candidates.length) return;
    void runOperation(async () => {
      try {
        const created: string[] = [];
        for (const sourceId of candidates) {
          const base = section === 'channels' ? zoneOrLibraryChannel(sourceId) : zoneOrLibraryProfile(sourceId);
          if (!base) continue;
          let copyId = `${sourceId}_copy`;
          let n = 2;
          while (Object.hasOwn(records, copyId)) copyId = `${sourceId}_copy${n++}`;
          const result =
            section === 'channels'
              ? await createChannelInScope(
                  s,
                  activeScope,
                  copyId,
                  { ...(structuredClone(base) as AffordanceChannelDefinition), name: `${base.name ?? sourceId} (copy)` },
                  sharedLibRef.current,
                )
              : await createProfileInScope(
                  s,
                  activeScope,
                  copyId,
                  { ...(structuredClone(base) as AffordanceProfileDefinition), name: `${base.name ?? sourceId} (copy)` },
                  sharedLibRef.current,
                );
          applyResult(result);
          created.push(copyId);
        }
        if (created.length === 1) setEditingId(created[0]);
        else view.setSelectedIds(new Set(created));
        if (created.length) s.toast(`Duplicated ${created.length} ${section === 'channels' ? 'channel' : 'profile'}${created.length === 1 ? '' : 's'}`);
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  function zoneOrLibraryChannel(id: string): AffordanceChannelDefinition | undefined {
    if (activeScope === 'local') return zone.ai?.channels?.[id];
    return sharedLibRef.current?.ai?.channels?.[id];
  }

  function zoneOrLibraryProfile(id: string): AffordanceProfileDefinition | undefined {
    if (activeScope === 'local') return zone.ai?.profiles?.[id];
    return sharedLibRef.current?.ai?.profiles?.[id];
  }

  function requestDelete(ids: string[]) {
    const candidates = ids.filter(
      (id) => !(section === 'channels' && (isBuiltinChannel(id) || ENGINE_AI_DEFINITIONS.channels?.[id])),
    );
    if (!candidates.length) return;
    const refs: AiReferenceConsumer[] = [];
    for (const id of candidates) {
      const found = section === 'channels' ? findChannelReferences(zone, id) : findProfileReferences(zone, id);
      if (section === 'channels') {
        const blockedByConsideration = found.filter(
          (ref) => ref.kind === 'consideration' || ref.kind === 'action-consideration',
        );
        if (blockedByConsideration.length) {
          setBlockedMessage(`Channel "${id}" is used by authored considerations; update those definitions explicitly before deleting.`);
          setBlockedRefs(blockedByConsideration);
          blockedDialogRef.current?.showModal();
          return;
        }
      }
      const external = referencesOutsideScope(found, activeScope);
      if (external.length) {
        setBlockedMessage(
          `${section === 'channels' ? 'Channel' : 'Profile'} "${id}" is referenced outside the ${activeScope === 'local' ? 'local zone' : activeScope} scope.`,
        );
        setBlockedRefs(external);
        blockedDialogRef.current?.showModal();
        return;
      }
      for (const ref of found) refs.push(ref);
    }
    setDeleteIds(candidates);
    setDeleteRefs([...new Set(refs.map(describeReference))]);
    deleteDialogRef.current?.showModal();
  }

  function confirmDelete() {
    const ids = deleteIds;
    if (!ids.length) return;
    void runOperation(async () => {
      try {
        for (const id of ids) {
          const result =
            section === 'channels'
              ? await deleteChannelInScope(s, activeScope, id, sharedLibRef.current)
              : await deleteProfileInScope(s, activeScope, id, sharedLibRef.current);
          applyResult(result);
        }
        setDeleteIds([]);
        setDeleteRefs([]);
        deleteDialogRef.current?.close();
        if (ids.includes(editingId)) setEditingId('');
        view.setSelectedIds((previous) => {
          const next = new Set(previous);
          for (const id of ids) next.delete(id);
          return next;
        });
        s.toast(`Deleted ${ids.length} ${section === 'channels' ? 'channel' : 'profile'}${ids.length === 1 ? '' : 's'}`);
      } catch (err) {
        setDeleteIds([]);
        setDeleteRefs([]);
        deleteDialogRef.current?.close();
        setError((err as Error).message);
      }
    });
  }

  function openRenameDialog() {
    if (!editingId) return;
    if (section === 'channels' && isBuiltinChannel(editingId)) return;
    setRenameValue(editingId);
    setRenameError('');
    renameDialogRef.current?.showModal();
  }

  function submitRename() {
    const oldId = editingId;
    const nextId = renameValue.trim();
    if (!nextId) {
      setRenameError('New ID is required.');
      return;
    }
    void runOperation(async () => {
      try {
        const result =
          section === 'channels'
            ? await renameChannelInScope(s, activeScope, oldId, nextId, sharedLibRef.current)
            : await renameProfileInScope(s, activeScope, oldId, nextId, sharedLibRef.current);
        applyResult(result);
        renameDialogRef.current?.close();
        setEditingId(nextId);
        setRenameError('');
        view.setSelectedIds(new Set());
        s.toast(`Renamed ${oldId} to ${nextId}`);
      } catch (err) {
        if (err instanceof AiReferenceError) {
          setRenameError(
            `${err.message}${err.references.length ? ' Affected consumers: ' + referenceSummary(err.references) : ''}`,
          );
        } else {
          setRenameError((err as Error).message);
        }
      }
    });
  }

  function updateChannel(patch: Partial<AffordanceChannelDefinition>) {
    if (!editingId || !editingChannelDef) return;
    const next: AffordanceChannelDefinition = { ...editingChannelDef, ...patch };
    if (!next.name) delete next.name;
    if (!next.description) delete next.description;
    void runOperation(async () => {
      try {
        applyResult(await updateChannelInScope(s, activeScope, editingId, next, sharedLibRef.current));
        setError('');
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  function updateProfile(patch: Partial<AffordanceProfileDefinition>) {
    if (!editingId || !editingProfileDef) return;
    const next: AffordanceProfileDefinition = {
      ...editingProfileDef,
      ...patch,
      values: patch.values ? { ...patch.values } : { ...(editingProfileDef.values ?? {}) },
    };
    if (!next.name) delete next.name;
    if (!next.description) delete next.description;
    void runOperation(async () => {
      try {
        const result = await updateProfileInScope(s, activeScope, editingId, next, sharedLibRef.current);
        applyResult(result);
        setError('');
      } catch (err) {
        setError((err as Error).message);
      }
    });
  }

  function openReference(ref: AiReferenceConsumer) {
    if (ref.kind === 'profile' && ref.definitionId) {
      if (ref.scope !== 'local' && attachedRefs.includes(ref.scope)) setScope(ref.scope);
      else if (ref.scope === 'local') setScope('local');
      setSection('profiles');
      setEditingId(ref.definitionId);
      setError('');
      return;
    }
    if (ref.kind === 'entity' || ref.kind === 'prefab-override') {
      if (ref.entityId && onOpenSceneEntity) onOpenSceneEntity(ref.entityId);
      return;
    }
    if (ref.kind === 'prefab' && ref.prefabId) {
      try {
        s.openPrefabEdit(ref.prefabId);
        if (ref.nodeId && s.scene.nodes.has(ref.nodeId)) s.select(ref.nodeId);
      } catch (err) {
        setError((err as Error).message);
      }
    }
  }

  async function createSharedLibrary(rawId: string) {
    const id = rawId.trim();
    try {
      await createAndAttachLibrary(s, id, id);
      setScope(id);
      s.toast(`Created and attached ${id}`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const selectedCount = view.selectedIds.size;
  const builtinChannel = section === 'channels' && editingId ? isBuiltinChannel(editingId) : false;
  const tableRows = useMemo(
    () => view.rows.map((row) => ({ ...row.def, id: row.id, name: row.name })),
    [view.rows],
  );

  const channelItems = useMemo<PickerItem[]>(
    () =>
      activeChannels.map((channel) => ({
        id: channel.id,
        name: channel.name,
        subtitle: `${channel.id} · ${channel.source}${channel.description ? ' · ' + channel.description : ''}`,
        group: channel.builtin ? 'Built-in channels' : channel.libraryId ? `Shared · ${channel.source}` : 'This Zone',
        badge: channel.builtin ? 'built-in' : channel.libraryId ? 'shared' : 'custom',
        searchText: [channel.id, channel.name, channel.description ?? '', channel.source].join(' '),
      })),
    [activeChannels],
  );

  const profileEditorValues = editingProfileDef?.values ?? {};
  const profileValueIds = Object.keys(profileEditorValues).sort((a, b) => {
    const an = channelInfoMap.get(a)?.name ?? humanizeAffordanceId(a);
    const bn = channelInfoMap.get(b)?.name ?? humanizeAffordanceId(b);
    return an.localeCompare(bn) || a.localeCompare(b);
  });
  const profileAddableChannels = channelItems.filter((item) => !Object.hasOwn(profileEditorValues, item.id));

  return (
    <div className="ai-editor catalog-editor">
      <CatalogTabBar
        ariaLabel="AI workspace sections"
        brand={
          <>
            <Bot size={17} /> AI
          </>
        }
        tabs={[
          { id: 'affordances', label: 'Affordances' },
          { id: 'behaviours', label: 'Behaviours' },
          { id: 'actions', label: 'Actions' },
          { id: 'personalities', label: 'Personalities' },
          { id: 'situations', label: 'Situations' },
          { id: 'factProviders', label: 'Fact providers' },
        ]}
        active={area}
        onSelect={(id) => {
          setArea(id as 'affordances' | AiAdditionalArea);
          setEditingId('');
          setError('');
          setDefinitionFocus(undefined);
          channelView.setSelectedIds(new Set());
          profileView.setSelectedIds(new Set());
        }}
        trailing={
          onBackToScene ? (
            <button type="button" className="ai-return-scene" onClick={onBackToScene}>
              Return to Scene
            </button>
          ) : undefined
        }
      />

      <div className="ai-editor-body">
        <CatalogScopeBar
          activeScope={activeScope}
          attachedRefs={attachedRefs}
          sharedImpact={sharedImpact}
          sharedBusy={sharedBusy}
          sharedWarning={sharedWarning}
          canCreate={canEdit}
          newLibraryDefaultId={`${zone.id}:shared/ai`}
          onScopeChange={(next) => {
            setScope(next);
            setEditingId('');
            setError('');
            setSharedWarning('');
            channelView.setSelectedIds(new Set());
            profileView.setSelectedIds(new Set());
          }}
          onCreateLibrary={(id) => void createSharedLibrary(id)}
        />

        {area === 'affordances' ? (
        <>
        <CatalogTabBar
          ariaLabel="Affordance authoring views"
          brand={
            <>
              <SlidersHorizontal size={16} /> Affordances
            </>
          }
          tabs={[
            { id: 'channels', label: 'Channels', count: Object.keys(channelRecords).length },
            { id: 'profiles', label: 'Profiles', count: Object.keys(profileRecords).length },
          ]}
          active={section}
          onSelect={(id) => {
            setSection(id as AiWorkspaceSection);
            setEditingId('');
            setError('');
            view.setSelectedIds(new Set());
            view.setQuery('', false);
          }}
        />

        <div className="rpg-workspace ai-workspace">
          {!canEdit && (
            <p role="status" className="rpg-warn">
              {sharedBusy
                ? 'Loading shared library…'
                : 'Affordance definitions are read-only without script authoring permission.'}
            </p>
          )}
          {error && (
            <p role="alert" className="rpg-alert">
              {error}
            </p>
          )}

          {editingRow ? (
            <RecordEditorShell
              key={`${section}:${editingId}`}
              backLabel={section === 'channels' ? 'Channels' : 'Profiles'}
              title={editingRow.name}
              id={editingId}
              readOnly={builtinChannel || !canEdit}
              onBack={() => {
                setEditingId('');
                setError('');
              }}
              onRenameId={openRenameDialog}
              pager={
                editingIndex >= 0
                  ? {
                      index: editingIndex,
                      total: view.rows.length,
                      onPrev: () => setEditingId(view.rows[editingIndex - 1].id),
                      onNext: () => setEditingId(view.rows[editingIndex + 1].id),
                    }
                  : undefined
              }
              onDuplicate={() => duplicateIds([editingId])}
              onDelete={() => requestDelete([editingId])}
              preview={
                section === 'channels' ? (
                  <UsagePanel
                    title={channelInfoMap.get(editingId)?.name ?? editingRow.name}
                    summary={
                      builtinChannel
                        ? 'Engine-provided read-only semantic channel available to authored content.'
                        : editingRow.description ||
                          'Custom semantic affordance channel referenced by profiles, scoring considerations and entity values.'
                    }
                    references={channelUsage}
                    onOpenReference={openReference}
                  />
                ) : (
                  <UsagePanel
                    title={editingProfileDef?.name?.trim() || editingRow.name}
                    summary={
                      summarizeAffordanceValues(
                        editingProfileDef?.values,
                        activeChannels,
                      ) +
                      (editingProfileDef?.description ? ` · ${editingProfileDef.description}` : '')
                    }
                    references={profileUsage}
                    onOpenReference={openReference}
                  />
                )
              }
            >
              {section === 'channels' ? (
                <div className="rpg-sheet-body ai-sheet-fields">
                  {builtinChannel ? (
                    <div className="ai-readonly-note">
                      <strong>Built-in engine channel</strong>
                      <p>
                        This channel is reserved by the engine and cannot be renamed, deleted, or
                        shadowed by local/library definitions.
                      </p>
                    </div>
                  ) : (
                    <div className="ai-record-fields">
                      <label>
                        Display name
                        <Entry
                          value={editingChannelDef?.name ?? ''}
                          label="Display name"
                          placeholder={editingId}
                          save={(value) => updateChannel({ name: value || undefined })}
                        />
                      </label>
                      <DescriptionField
                        value={editingChannelDef?.description}
                        save={(value) => updateChannel({ description: value || undefined })}
                        placeholder="Describe the opportunity this semantic channel represents…"
                      />
                    </div>
                  )}
                  <div className="ai-record-summary">
                    <span className="ai-scope-pill">
                      {builtinChannel ? 'Built-in' : editingRow.source}
                    </span>
                    <span>Identifier <code>{editingId}</code></span>
                    <span>{channelUsage.length} authored reference{channelUsage.length === 1 ? '' : 's'}</span>
                  </div>
                </div>
              ) : (
                <div className="rpg-sheet-body ai-sheet-fields">
                  <div className="ai-record-fields">
                    <label>
                      Display name
                      <Entry
                        value={editingProfileDef?.name ?? ''}
                        label="Display name"
                        placeholder={editingId}
                        save={(value) => updateProfile({ name: value || undefined })}
                      />
                    </label>
                    <DescriptionField
                      value={editingProfileDef?.description}
                      save={(value) => updateProfile({ description: value || undefined })}
                      placeholder="Describe when and where this affordance profile applies…"
                    />
                  </div>
                  <div className="ai-section-head">
                    <h3>Channel values</h3>
                    <small>{profileValueIds.length} configured · normalized 0–1</small>
                  </div>
                  {profileValueIds.length ? (
                    <div className="ai-affordance-list">
                      {profileValueIds.map((channelId) => {
                        const info = channelInfoMap.get(channelId);
                        const value = profileEditorValues[channelId] ?? 0;
                        return (
                          <div className="ai-affordance-row" key={channelId}>
                            <div className="ai-affordance-meta">
                              <div className="ai-affordance-title">
                                <strong>{info?.name ?? humanizeAffordanceId(channelId)}</strong>
                                <button
                                  type="button"
                                  className="ai-link ai-channel-link"
                                  title="Open channel definition"
                                  onClick={() => {
                                    if (info && !info.builtin && activeChannels.some((c) => c.id === channelId)) {
                                      setSection('channels');
                                      setEditingId(channelId);
                                      const owner = info.libraryId ?? 'local';
                                      if (owner === 'local' || attachedRefs.includes(owner)) setScope(owner);
                                    } else {
                                      setSection('channels');
                                      setEditingId(channelId);
                                    }
                                  }}
                                >
                                  {channelId}
                                </button>
                              </div>
                              <small className="ai-source-label">
                                {info?.source ?? 'Missing channel definition'}
                              </small>
                            </div>
                            <AffordanceValueControl
                              label={info?.name ?? channelId}
                              value={value}
                              onChange={(next) => {
                                if (!canEdit) return;
                                updateProfile({
                                  values: { ...profileEditorValues, [channelId]: next },
                                });
                              }}
                            />
                            {canEdit && (
                              <button
                                type="button"
                                className="ai-icon-action"
                                title={`Remove ${channelId} from profile`}
                                aria-label={`Remove ${channelId}`}
                                onClick={() => {
                                  const { [channelId]: _removed, ...rest } = profileEditorValues;
                                  updateProfile({ values: rest });
                                }}
                              >
                                <X />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="field-hint">
                      This profile has no channel values yet. Add a channel to describe the
                      opportunities it provides.
                    </p>
                  )}
                  {canEdit && (
                    <div className="ai-add-channel-row">
                      <ResourcePicker
                        compact
                        label="Add channel to profile"
                        value={undefined}
                        placeholder="Choose channel…"
                        clearable={false}
                        items={profileAddableChannels}
                        emptyText="All available channels are already configured."
                        onChange={(channelId) => {
                          if (!channelId) return;
                          updateProfile({
                            values: { ...profileEditorValues, [channelId]: 0.5 },
                          });
                        }}
                      />
                    </div>
                  )}
                  <div className="ai-record-summary">
                    <span className="ai-scope-pill">{editingRow.source}</span>
                    <span>Identifier <code>{editingId}</code></span>
                    <span>{profileUsage.length} authored reference{profileUsage.length === 1 ? '' : 's'}</span>
                  </div>
                </div>
              )}
            </RecordEditorShell>
          ) : (
            <div className="rpg-page-body">
              <CatalogPageHeader
                title={
                  <span className="ai-page-title">
                    <Box size={18} /> {section === 'channels' ? 'Affordance channels' : 'Affordance profiles'}
                  </span>
                }
                actionLabel={section === 'channels' ? 'New channel' : 'New profile'}
                onAction={canEdit ? openNewDialog : undefined}
              />
              <p className="field-hint ai-page-hint">
                {section === 'channels'
                  ? 'Semantic opportunity channels with normalized 0–1 values. Built-in channels are engine-owned and read-only.'
                  : 'Reusable sparse channel collections. Entities can inherit a profile and override individual channel values.'}
              </p>
              <CatalogToolbar
                searchLabel={section === 'channels' ? 'Search channels' : 'Search profiles'}
                query={view.query}
                onQueryChange={(value) => view.setQuery(value)}
                placeholder={section === 'channels' ? 'Search channels…' : 'Search profiles…'}
              />
              {selectedCount > 0 && (
                <CatalogBulkBar
                  selectedCount={selectedCount}
                  onDuplicate={() => duplicateIds([...view.selectedIds])}
                  onDelete={() => requestDelete([...view.selectedIds])}
                  onClear={() => view.setSelectedIds(new Set())}
                />
              )}
              <CatalogTable<CatalogRow>
                ariaLabel={section === 'channels' ? 'Affordance channels' : 'Affordance profiles'}
                rows={tableRows}
                page={view.currentPage}
                pageSize={PAGE_SIZE}
                onPageChange={view.setPage}
                selectedIds={view.selectedIds}
                onSelectedChange={view.setSelectedIds}
                sortDesc={view.sortDesc}
                onToggleSort={view.toggleSort}
                columnCount={section === 'channels' ? 3 : 3}
                emptyMessage={
                  section === 'channels'
                    ? 'No channels match the current search.'
                    : 'No profiles in this scope yet. Create one or save an entity configuration as a profile.'
                }
                onEdit={(row) => {
                  setEditingId(row.id);
                  setError('');
                }}
                renderHeaders={() =>
                  section === 'channels' ? (
                    <>
                      <th>Source</th>
                      <th>Description</th>
                      <th className="col-num">References</th>
                    </>
                  ) : (
                    <>
                      <th>Source</th>
                      <th>Configured channels</th>
                      <th className="col-num">References</th>
                    </>
                  )
                }
                renderName={(row) => (
                  <span className="ai-name-cell">
                    <strong>{row.name}</strong>
                    <code>{row.id}</code>
                    {row.builtin && <span className="ai-badge builtin">built-in</span>}
                  </span>
                )}
                renderCells={(row) => {
                  const refs =
                    section === 'channels'
                      ? findChannelReferences(zone, row.id)
                      : findProfileReferences(zone, row.id);
                  return section === 'channels' ? (
                    <>
                      <td>
                        <span className={`ai-badge ${row.builtin ? 'builtin' : 'custom'}`}>
                          {row.source}
                        </span>
                      </td>
                      <td className="rpg-cell-muted">{row.description || '—'}</td>
                      <td className="col-num">{refs.length}</td>
                    </>
                  ) : (
                    <>
                      <td>
                        <span className="ai-badge custom">{row.source}</span>
                      </td>
                      <td className="rpg-cell-muted">
                        {summarizeAffordanceValues(row.values, activeChannels)}
                      </td>
                      <td className="col-num">{refs.length}</td>
                    </>
                  );
                }}
              />
            </div>
          )}
        </div>
        </>
        ) : (
          <AiAdditionalWorkspace
            s={s}
            area={area}
            scope={activeScope}
            sharedLib={sharedLib}
            canEdit={canEdit}
            onError={setError}
            onApplyResult={applyResult}
            focus={definitionFocus}
            onConsumeFocus={() => setDefinitionFocus(undefined)}
            onOpenDefinition={openDefinition}
            onOpenScript={onOpenScript}
            onOpenSceneEntity={onOpenSceneEntity}
          />
        )}
      </div>

      <CatalogDialog
        dialogRef={activeNewDialogRef}
        title={section === 'channels' ? 'New affordance channel' : 'New affordance profile'}
        error={newError}
        confirmLabel="Create"
        onConfirm={submitNew}
        onClose={() => setNewError('')}
        onCancel={() => {
          setNewError('');
          activeNewDialogRef.current?.close();
        }}
      >
        <div className="rpg-modal-body">
          <label>
            Display name
            <input
              autoFocus
              type="text"
              placeholder={section === 'channels' ? 'e.g. Warmth' : 'e.g. Campfire'}
              value={newName}
              onChange={(e) => {
                const value = e.target.value;
                setNewName(value);
                if (!newIdTouched) {
                  setNewId(slugId(value, section === 'channels' ? 'channel' : 'profile'));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitNew();
              }}
            />
          </label>
          <label>
            Identifier
            <input
              type="text"
              placeholder={section === 'channels' ? 'warmth' : 'campfire'}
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
          <label>
            Description <small>(optional)</small>
            <input
              type="text"
              placeholder={
                section === 'channels'
                  ? 'Warmth radiated by fires and heaters'
                  : 'Warmth, light and social comfort around a fire'
              }
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
            />
          </label>
          <p className="field-hint">
            Creating in <strong>{activeScope === 'local' ? 'This Zone (Local)' : activeScope}</strong>.
            Use the scope bar above to edit another resource.
          </p>
        </div>
      </CatalogDialog>

      <RenameIdDialog
        dialogRef={renameDialogRef}
        value={renameValue}
        onChange={setRenameValue}
        onSubmit={submitRename}
        error={renameError}
        description={
          <>
            Local references in the active scope are updated explicitly. References owned by another
            resource scope block the rename and are reported instead of being silently rewritten.
          </>
        }
        onCancel={() => {
          setRenameError('');
          renameDialogRef.current?.close();
        }}
      />

      <DeleteReferencesDialog
        dialogRef={deleteDialogRef}
        deleteIds={deleteIds}
        references={deleteRefs}
        onConfirm={confirmDelete}
        onCancel={() => {
          setDeleteIds([]);
          setDeleteRefs([]);
          deleteDialogRef.current?.close();
        }}
      />

      <CatalogDialog
        dialogRef={blockedDialogRef}
        title="Cannot complete reference update"
        confirmLabel="OK"
        hideCancel
        onConfirm={() => blockedDialogRef.current?.close()}
        onCancel={() => blockedDialogRef.current?.close()}
      >
        <div className="rpg-modal-body">
          <p>{blockedMessage}</p>
          {blockedRefs.length > 0 && (
            <ul className="rpg-ref-list">
              {blockedRefs.map((ref, index) => (
                <li key={`${ref.kind}:${ref.scope}:${ref.label}:${index}`}>
                  {describeReference(ref)}
                </li>
              ))}
            </ul>
          )}
        </div>
      </CatalogDialog>
    </div>
  );
}
