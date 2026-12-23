import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Copy,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { Session } from '../engine/session';
import type { GameLibrary } from '../engine/gameplay/library';
import { librariesFor } from '../engine/gameplay/library';
import { isCallbackModule } from '../engine/callbackModule';
import {
  ENGINE_AI_DEFINITIONS,
  type AiDefinitions,
} from '../engine/ai/definitions';
import type { AiSituationDefinition, PersonalityProfileDefinition } from '../engine/ai/definitions';
import type { BehaviourDefinition, ConsiderationDefinition } from '../engine/ai/definitions';
import type { ActionDefinition } from '../engine/ai/definitions';
import type { AiFactProviderDefinition } from '../engine/ai/definitions';
import {
  AiReferenceError,
  referenceSummary,
  type AiScope,
  type AiScopeSaveResult,
} from './aiAuthoring';
import {
  aiDefinitionReferenceSummary,
  createAiDefinitionInScope,
  deleteAiDefinitionInScope,
  findAiDefinitionReferences,
  renameAiDefinitionInScope,
  updateAiDefinitionInScope,
  type AiDefinitionKind,
  type AiDefinitionRecord,
  type AiDefinitionReference,
} from './aiDefinitionsAuthoring';
import {
  ActionEditor,
  BehaviourEditor,
  FactProviderEditor,
  PersonalityEditor,
  SituationEditor,
  effectiveStudioAi,
} from './AiDefinitionEditors';
import { ConsiderationEditor, defaultConsideration } from './AiConsiderationEditor';
import { CatalogBulkBar, CatalogPageHeader, CatalogTabBar, CatalogToolbar } from './catalog/CatalogChrome';
import { CatalogDialog, DeleteReferencesDialog, RenameIdDialog } from './catalog/CatalogDialogs';
import { CatalogTable } from './catalog/CatalogTable';
import { RecordEditorShell } from './catalog/RecordEditorShell';
import { useCatalogView } from './catalog/useCatalogView';
import { DescriptionField, Entry } from './fields';

export type AiAdditionalArea =
  | 'behaviours'
  | 'actions'
  | 'personalities'
  | 'situations'
  | 'factProviders';

const PAGE_SIZE = 15;

const AREA_TABS: { id: AiAdditionalArea; label: string }[] = [
  { id: 'behaviours', label: 'Behaviours' },
  { id: 'actions', label: 'Actions' },
  { id: 'personalities', label: 'Personalities' },
  { id: 'situations', label: 'Situations' },
  { id: 'factProviders', label: 'Fact providers' },
];

const KIND_LABEL: Record<AiDefinitionKind, string> = {
  behaviours: 'behaviour',
  actions: 'action',
  considerations: 'consideration',
  personalities: 'personality',
  situations: 'situation',
  factProviders: 'fact provider',
};

const KIND_TITLE: Record<AiDefinitionKind, string> = {
  behaviours: 'Behaviours',
  actions: 'Actions',
  considerations: 'Considerations',
  personalities: 'Personalities',
  situations: 'Situations',
  factProviders: 'Fact providers',
};

const KIND_HINT: Record<AiDefinitionKind, string> = {
  behaviours: 'Reusable packages of actions, package weights, operational defaults, personality defaults and situation membership.',
  actions: 'Authored actions with a target, eligibility gate, utility scoring, ordered execution steps and interruption policy.',
  considerations: 'Reusable utility considerations with typed normalized inputs, response curves and composite operators.',
  personalities: 'Reusable trait biases and procedural variation. Profiles do not replace behaviour packages.',
  situations: 'Contextual situations with entry/exit conditions, priority, cadence and emotional appraisal.',
  factProviders: 'Pure read-only Lua fact providers exposing bounded authoritative state snapshots as derived facts.',
};

function idRoom(records: Record<string, unknown>, base: string): string {
  let id = base;
  let n = 2;
  while (Object.hasOwn(records, id) || id === '__proto__' || id === 'prototype' || id === 'constructor') {
    id = `${base}_${n++}`;
  }
  return id;
}

function callbackModules(s: Session): string[] {
  const scripts = new Map<string, string>();
  for (const lib of librariesFor(s.zone) ?? []) {
    for (const [id, script] of Object.entries(lib.scripts ?? {})) scripts.set(id, script.source);
  }
  for (const [id, script] of Object.entries(s.zone.scripts ?? {})) scripts.set(id, script.source);
  return [...scripts.keys()].filter((id) => isCallbackModule(s.zone, id)).sort();
}

function defaultRecord(s: Session, kind: AiDefinitionKind): AiDefinitionRecord {
  switch (kind) {
    case 'behaviours':
      return { name: 'New behaviour', actions: [] };
    case 'actions':
      return {
        name: 'New action',
        target: { kind: 'self' },
        scoring: { base: 10, considerations: [] },
        steps: [{ kind: 'wait', seconds: 0.5 }],
      };
    case 'considerations':
      return { name: 'New consideration', ...defaultConsideration() };
    case 'personalities':
      return { name: 'New personality', traitBiases: {}, variation: 0.5 };
    case 'situations':
      return { name: 'New situation', priority: 30 };
    case 'factProviders': {
      const module = callbackModules(s)[0];
      if (!module) throw Error('Attach a server/shared Lua callback module before creating a fact provider.');
      return { module, export: 'fact', timeoutSec: 0.1 };
    }
  }
}

function summaryFor(kind: AiDefinitionKind, record: AiDefinitionRecord): string {
  if (kind === 'behaviours') {
    const actions = Array.isArray(record.actions) ? record.actions.length : 0;
    const personality = typeof record.defaultPersonality === 'string' ? record.defaultPersonality : 'default';
    return `${actions} actions · personality ${personality}`;
  }
  if (kind === 'actions') {
    const target = record.target && typeof record.target === 'object' ? (record.target as { kind?: string }).kind : '?';
    const steps = Array.isArray(record.steps) ? record.steps.length : 0;
    const use = record.scoring && typeof record.scoring === 'object' ? (record.scoring as { considerations?: unknown[] }).considerations?.length ?? 0 : 0;
    return `target ${target} · ${steps} steps · ${use} considerations`;
  }
  if (kind === 'considerations') {
    const terms = Array.isArray(record.terms) ? record.terms.length : 0;
    return `${terms} input${terms === 1 ? '' : 's'} · ${String(record.operator ?? (terms > 1 ? 'product' : 'single'))} · weight ${String(record.weight ?? 1)}`;
  }
  if (kind === 'personalities') {
    const biases = record.traitBiases && typeof record.traitBiases === 'object' ? Object.keys(record.traitBiases).length : 0;
    return `${biases} trait biases · variation ${String(record.variation ?? 1)}`;
  }
  if (kind === 'situations') {
    return `priority ${String(record.priority ?? 30)}${record.when ? ' · entry condition' : ''}${record.exit ? ' · exit condition' : ''}`;
  }
  return `${String(record.module ?? '?')} · ${String(record.export ?? '?')}${record.timeoutSec ? ` · ${record.timeoutSec}s` : ''}`;
}

function isBuiltin(kind: AiDefinitionKind, id: string, scopeRecords: Record<string, unknown>): boolean {
  return !Object.hasOwn(scopeRecords, id) && Object.hasOwn(ENGINE_AI_DEFINITIONS[kind] ?? {}, id);
}

function UsagePreview({
  kind,
  id,
  title,
  summary,
  references,
  onOpenDefinition,
  onOpenSceneEntity,
}: {
  kind: AiDefinitionKind;
  id: string;
  title: string;
  summary: string;
  references: readonly AiDefinitionReference[];
  onOpenDefinition?: (kind: AiDefinitionKind, id: string) => void;
  onOpenSceneEntity?: (id: string) => void;
}) {
  return (
    <div className="rpg-preview-pane ai-preview-pane">
      <div className="rpg-preview-eyebrow">Preview &amp; usage</div>
      <div className="rpg-preview-card ai-usage-card">
        <h3>{title}</h3>
        <p className="field-hint">{summary}</p>
        <div className="ai-usage-counts">
          <strong>{references.length} reference{references.length === 1 ? '' : 's'}</strong>
          {references.slice(0, 8).map((ref, index) => (
            <span className="ai-usage-chip" key={`${kind}:${id}:${index}`}>
              {ref.kind}
            </span>
          ))}
        </div>
        {references.length ? (
          <ul className="ai-usage-list">
            {references.slice(0, 24).map((ref, index) => (
              <li key={`${ref.kind}:${ref.scope}:${ref.label}:${index}`}>
                {ref.definitionId &&
                kind !== 'factProviders' &&
                ['behaviours', 'actions', 'considerations', 'personalities', 'situations'].includes(ref.kind) &&
                onOpenDefinition ? (
                  <button
                    type="button"
                    className="ai-link ai-usage-link"
                    onClick={() => onOpenDefinition(ref.kind as AiDefinitionKind, ref.definitionId!)}
                  >
                    {ref.label}
                  </button>
                ) : ref.kind === 'agent' && ref.entityId && onOpenSceneEntity ? (
                  <button
                    type="button"
                    className="ai-link ai-usage-link"
                    onClick={() => onOpenSceneEntity(ref.entityId!)}
                  >
                    {ref.label}
                  </button>
                ) : (
                  <span>{ref.label}</span>
                )}
                <small> · {ref.scope === 'local' ? 'This Zone' : ref.scope}</small>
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

function EditorSwitch({
  s,
  kind,
  value,
  onChange,
  onOpenDefinition,
  onCreateConsideration,
  onOpenScript,
}: {
  s: Session;
  kind: AiDefinitionKind;
  value: AiDefinitionRecord;
  onChange: (next: AiDefinitionRecord) => void;
  onOpenDefinition: (kind: AiDefinitionKind, id: string) => void;
  onCreateConsideration?: (def: ConsiderationDefinition) => Promise<string | undefined>;
  onOpenScript?: (id: string) => void;
}) {
  switch (kind) {
    case 'behaviours':
      return (
        <BehaviourEditor
          s={s}
          value={value as unknown as BehaviourDefinition}
          onChange={(next) => onChange(next as unknown as AiDefinitionRecord)}
          onOpenDefinition={(target, id) => onOpenDefinition(target, id)}
        />
      );
    case 'actions':
      return (
        <ActionEditor
          s={s}
          value={value as unknown as ActionDefinition}
          onChange={(next) => onChange(next as unknown as AiDefinitionRecord)}
          onOpenDefinition={(target, id) => onOpenDefinition(target, id)}
          onOpenScript={onOpenScript}
          onCreateConsideration={onCreateConsideration}
        />
      );
    case 'considerations':
      return (
        <ConsiderationEditor
          s={s}
          value={value as unknown as ConsiderationDefinition}
          onChange={(next) => onChange(next as unknown as AiDefinitionRecord)}
        />
      );
    case 'personalities':
      return (
        <PersonalityEditor
          s={s}
          value={value as unknown as PersonalityProfileDefinition}
          onChange={(next) => onChange(next as unknown as AiDefinitionRecord)}
        />
      );
    case 'situations':
      return (
        <SituationEditor
          s={s}
          value={value as unknown as AiSituationDefinition}
          onChange={(next) => onChange(next as unknown as AiDefinitionRecord)}
        />
      );
    case 'factProviders':
      return (
        <FactProviderEditor
          s={s}
          value={value as unknown as AiFactProviderDefinition}
          onChange={(next) => onChange(next as unknown as AiDefinitionRecord)}
          onOpenScript={onOpenScript}
        />
      );
  }
}

export function AiAdditionalWorkspace({
  s,
  area,
  scope,
  sharedLib,
  canEdit,
  onError,
  onApplyResult,
  focus,
  onConsumeFocus,
  onOpenDefinition,
  onOpenScript,
  onOpenSceneEntity,
}: {
  s: Session;
  area: AiAdditionalArea;
  scope: AiScope;
  sharedLib?: GameLibrary;
  canEdit: boolean;
  onError: (message: string) => void;
  onApplyResult?: (result: AiScopeSaveResult) => void;
  focus?: { kind: AiDefinitionKind; id: string };
  onConsumeFocus?: () => void;
  onOpenDefinition: (kind: AiDefinitionKind, id: string) => void;
  onOpenScript?: (id: string) => void;
  onOpenSceneEntity?: (id: string) => void;
}) {
  const [considerationView, setConsiderationView] = useState(
    area === 'actions' && focus?.kind === 'considerations',
  );
  const kind: AiDefinitionKind =
    area === 'actions' && considerationView ? 'considerations' : area;
  const [editingId, setEditingId] = useState(
    focus && focus.kind === kind ? focus.id : '',
  );
  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newId, setNewId] = useState('');
  const [newIdTouched, setNewIdTouched] = useState(false);
  const [newError, setNewError] = useState('');
  const [error, setError] = useState('');
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteIds, setDeleteIds] = useState<string[]>([]);
  const [deleteRefs, setDeleteRefs] = useState<string[]>([]);
  const [blockedMessage, setBlockedMessage] = useState('');
  const [blockedRefs, setBlockedRefs] = useState<string[]>([]);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const newDialogRef = useRef<HTMLDialogElement>(null);
  const renameDialogRef = useRef<HTMLDialogElement>(null);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);
  const blockedDialogRef = useRef<HTMLDialogElement>(null);

  const workspaceKey = `${scope}:${area}:${s.zone.id}`;
  const mountedKey = useRef(workspaceKey);
  useEffect(() => {
    if (mountedKey.current === workspaceKey) return;
    mountedKey.current = workspaceKey;
    setEditingId('');
    setError('');
    if (area !== 'actions') setConsiderationView(false);
  }, [workspaceKey, area]);

  useEffect(() => {
    if (!focus) return;
    if (area === 'actions') {
      const nextView = focus.kind === 'considerations';
      if (considerationView !== nextView) {
        setConsiderationView(nextView);
        return;
      }
    }
    if (focus.kind !== kind) return;
    setEditingId(focus.id);
    onConsumeFocus?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, kind, area, considerationView]);

  const scopeDefs = scope === 'local' ? s.zone.ai : sharedLib?.ai;
  const scopeRecords = (scopeDefs?.[kind] ?? {}) as Record<string, AiDefinitionRecord>;
  const builtins = (ENGINE_AI_DEFINITIONS[kind] ?? {}) as Record<string, AiDefinitionRecord>;
  const records = useMemo(() => {
    const out: Record<string, AiDefinitionRecord> = {};
    for (const [id, definition] of Object.entries(builtins)) {
      out[id] = structuredClone(definition);
    }
    for (const [id, definition] of Object.entries(scopeRecords)) {
      out[id] = structuredClone(definition);
    }
    return out;
  }, [builtins, scopeRecords]);

  const getSearchText = (_id: string, row: AiDefinitionRecord, name: string) =>
    [name, _id, JSON.stringify(row)].join(' ').toLowerCase();

  const view = useCatalogView<AiDefinitionRecord & { id?: string }>({
    records,
    pageSize: PAGE_SIZE,
    getSearchText,
    selectionKey: `${scope}:ai:${kind}`,
  });

  const mountedKind = useRef(kind);
  useEffect(() => {
    if (mountedKind.current === kind) return;
    mountedKind.current = kind;
    if (focus && focus.kind === kind) return;
    setEditingId('');
    view.setSelectedIds(new Set());
    view.setQuery('', false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  const run = (fn: () => Promise<void>) => {
    const next = queue.current.then(fn, fn);
    queue.current = next.catch(() => undefined);
    return next;
  };

  const apply = (result: AiScopeSaveResult) => {
    onApplyResult?.(result);
  };

  const rows = useMemo<(AiDefinitionRecord & { id: string; name: string })[]>(
    () =>
      view.rows.map((row) => {
        const def = row.def as AiDefinitionRecord;
        return {
          ...def,
          id: row.id,
          name:
            kind === 'factProviders'
              ? row.id
              : typeof def.name === 'string' && def.name.trim()
                ? def.name.trim()
                : row.id,
        };
      }),
    [view.rows, kind],
  );
  const editingRow = editingId ? rows.find((row) => row.id === editingId) : undefined;
  const editingRaw = editingId
    ? isBuiltin(kind, editingId, scopeRecords)
      ? builtins[editingId]
      : scopeRecords[editingId]
    : undefined;
  const editingBuiltin = editingId ? isBuiltin(kind, editingId, scopeRecords) : false;
  const editingIndex = editingId ? view.rows.findIndex((row) => row.id === editingId) : -1;
  const refs = editingId ? findAiDefinitionReferences(s, kind, editingId) : [];
  const selectedCount = view.selectedIds.size;

  const openNew = () => {
    setNewName('');
    setNewId('');
    setNewIdTouched(false);
    setNewError('');
    setNewOpen(true);
    newDialogRef.current?.showModal();
  };

  const savePatch = (patch: AiDefinitionRecord) => {
    if (!editingId || !editingRaw || editingBuiltin) return;
    const next = { ...editingRaw, ...patch };
    void run(async () => {
      try {
        const result = await updateAiDefinitionInScope(s, scope, kind, editingId, next, sharedLib);
        apply(result);
        setError('');
      } catch (err) {
        setError((err as Error).message);
      }
    });
  };

  const submitNew = () => {
    const id = (newIdTouched ? newId : newName)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    if (!id) {
      setNewError('ID is required.');
      return;
    }
    if (Object.hasOwn(records, id)) {
      setNewError(`ID "${id}" already exists in this scope.`);
      return;
    }
    let record: AiDefinitionRecord;
    try {
      record = defaultRecord(s, kind);
    } catch (err) {
      setNewError((err as Error).message);
      return;
    }
    if (typeof record.name === 'string' && newName.trim()) record.name = newName.trim();
    void run(async () => {
      try {
        const result = await createAiDefinitionInScope(s, scope, kind, id, record, sharedLib);
        apply(result);
        setNewOpen(false);
        newDialogRef.current?.close();
        setEditingId(id);
        view.setSelectedIds(new Set());
        s.toast(`Created ${KIND_LABEL[kind]} ${id}`);
      } catch (err) {
        setNewError((err as Error).message);
      }
    });
  };

  const duplicateIds = (ids: string[]) => {
    if (!ids.length) return;
    void run(async () => {
      try {
        const created: string[] = [];
        for (const sourceId of ids) {
          const source = records[sourceId];
          if (!source) continue;
          const copyId = idRoom(records, `${sourceId}_copy`);
          const copy = structuredClone(source);
          if (typeof copy.name === 'string') copy.name = `${copy.name} (copy)`;
          const result = await createAiDefinitionInScope(s, scope, kind, copyId, copy, sharedLib);
          apply(result);
          created.push(copyId);
        }
        if (created.length === 1) setEditingId(created[0]);
        else view.setSelectedIds(new Set(created));
        if (created.length) s.toast(`Duplicated ${created.length} ${KIND_LABEL[kind]}${created.length === 1 ? '' : 's'}`);
      } catch (err) {
        setError((err as Error).message);
      }
    });
  };

  const requestDelete = (ids: string[]) => {
    const candidates = ids.filter((id) => !isBuiltin(kind, id, scopeRecords));
    if (!candidates.length) return;
    const externalOrBlocked: string[] = [];
    const collected: string[] = [];
    for (const id of candidates) {
      const found = findAiDefinitionReferences(s, kind, id);
      const external = found.filter((ref) => ref.scope !== scope);
      if (external.length || (kind === 'factProviders' && found.length)) {
        externalOrBlocked.push(...external.map((ref) => `${ref.label} [${ref.scope}]`));
        if (kind === 'factProviders' && found.length) {
          externalOrBlocked.push(...found.map((ref) => `${ref.label} [${ref.scope}]`));
        }
        continue;
      }
      collected.push(...found.map((ref) => `${ref.label} [${ref.scope}]`));
    }
    if (externalOrBlocked.length) {
      setBlockedMessage(
        kind === 'factProviders'
          ? 'This fact provider is used by authored conditions or considerations. Update those definitions explicitly before deleting it.'
          : 'This definition is referenced outside the owning scope and cannot be safely deleted here.',
      );
      setBlockedRefs([...new Set(externalOrBlocked)]);
      blockedDialogRef.current?.showModal();
      return;
    }
    setDeleteIds(candidates);
    setDeleteRefs([...new Set(collected)]);
    setDeleteOpen(true);
    deleteDialogRef.current?.showModal();
  };

  const confirmDelete = () => {
    const ids = deleteIds;
    if (!ids.length) return;
    void run(async () => {
      try {
        for (const id of ids) {
          const result = await deleteAiDefinitionInScope(s, scope, kind, id, sharedLib);
          apply(result);
        }
        setDeleteOpen(false);
        setDeleteIds([]);
        setDeleteRefs([]);
        deleteDialogRef.current?.close();
        if (ids.includes(editingId)) setEditingId('');
        view.setSelectedIds(new Set());
        s.toast(`Deleted ${ids.length} ${KIND_LABEL[kind]}${ids.length === 1 ? '' : 's'}`);
      } catch (err) {
        setDeleteOpen(false);
        setDeleteIds([]);
        setDeleteRefs([]);
        deleteDialogRef.current?.close();
        setError((err as Error).message);
      }
    });
  };

  const openRename = () => {
    if (!editingId || editingBuiltin) return;
    setRenameValue(editingId);
    setRenameError('');
    setRenameOpen(true);
    renameDialogRef.current?.showModal();
  };

  const submitRename = () => {
    if (!editingId) return;
    const oldId = editingId;
    const nextId = renameValue.trim();
    if (!nextId) {
      setRenameError('New ID is required.');
      return;
    }
    void run(async () => {
      try {
        const result = await renameAiDefinitionInScope(s, scope, kind, oldId, nextId, sharedLib);
        apply(result);
        setRenameOpen(false);
        renameDialogRef.current?.close();
        setEditingId(nextId);
        setRenameError('');
        s.toast(`Renamed ${oldId} to ${nextId}`);
      } catch (err) {
        setRenameError(err instanceof AiReferenceError ? err.message : (err as Error).message);
      }
    });
  };

  const createReusableConsideration = async (definition: ConsiderationDefinition): Promise<string | undefined> => {
    const base = `${editingId || 'action'}_consideration`;
    const id = idRoom(recordsForConsiderations(), base);
    try {
      const result = await createAiDefinitionInScope(
        s,
        scope,
        'considerations',
        id,
        { ...definition, name: definition.name?.trim() || `${editingId || 'Action'} consideration` },
        sharedLib,
      );
      apply(result);
      return id;
    } catch (err) {
      setError((err as Error).message);
      return undefined;
    }
  };

  function recordsForConsiderations(): Record<string, unknown> {
    return {
      ...(ENGINE_AI_DEFINITIONS.considerations ?? {}),
      ...((scope === 'local' ? s.zone.ai?.considerations : sharedLib?.ai?.considerations) ?? {}),
    };
  }

  const descriptionEnabled = kind !== 'situations' && kind !== 'factProviders';
  const nameEnabled = kind !== 'factProviders';

  return (
    <div className="rpg-workspace ai-workspace">
      {area === 'actions' && (
        <CatalogTabBar
          ariaLabel="Action authoring views"
          brand={
            <>
              <SlidersHorizontal size={16} /> Actions
            </>
          }
          tabs={[
            { id: 'actions', label: 'Actions', count: Object.keys(scopeRecords).length },
            { id: 'considerations', label: 'Considerations', count: Object.keys((scope === 'local' ? s.zone.ai?.considerations : sharedLib?.ai?.considerations) ?? {}).length },
          ]}
          active={considerationView ? 'considerations' : 'actions'}
          onSelect={(id) => {
            setConsiderationView(id === 'considerations');
            setEditingId('');
            setError('');
          }}
        />
      )}
      {!canEdit && (
        <p role="status" className="rpg-warn">
          AI definitions are read-only without script authoring permission.
        </p>
      )}
      {error && (
        <p role="alert" className="rpg-alert">
          {error}
        </p>
      )}
      {editingRow && editingRaw ? (
        <RecordEditorShell
          key={`${kind}:${editingId}`}
          backLabel={KIND_TITLE[kind]}
          title={editingRow.name}
          id={editingId}
          readOnly={editingBuiltin || !canEdit}
          onBack={() => {
            setEditingId('');
            setError('');
          }}
          onRenameId={openRename}
          pager={
            editingIndex >= 0 && rows.length > 0
              ? {
                  index: editingIndex,
                  total: rows.length,
                  onPrev: () => {
                    if (editingIndex > 0) setEditingId(rows[editingIndex - 1].id);
                  },
                  onNext: () => {
                    if (editingIndex < rows.length - 1) setEditingId(rows[editingIndex + 1].id);
                  },
                }
              : undefined
          }
          onDuplicate={() => duplicateIds([editingId])}
          onDelete={() => requestDelete([editingId])}
          preview={
            <UsagePreview
              kind={kind}
              id={editingId}
              title={editingRow.name}
              summary={summaryFor(kind, editingRaw)}
              references={refs}
              onOpenDefinition={onOpenDefinition}
              onOpenSceneEntity={onOpenSceneEntity}
            />
          }
        >
          <div className="rpg-sheet-body ai-sheet-fields">
            {editingBuiltin && (
              <div className="ai-readonly-note">
                <strong>Engine-owned {KIND_LABEL[kind]}</strong>
                <p>
                  This definition is supplied by the engine and is read-only. Duplicate it into an
                  authored scope to customise it.
                </p>
              </div>
            )}
            <div className="ai-record-fields">
              {nameEnabled && (
                <label>
                  Display name
                  <Entry
                    value={typeof editingRaw.name === 'string' ? editingRaw.name : ''}
                    label="Display name"
                    placeholder={editingId}
                    save={(name) => savePatch({ name: name || undefined })}
                  />
                </label>
              )}
              {descriptionEnabled && (
                <DescriptionField
                  value={typeof editingRaw.description === 'string' ? editingRaw.description : undefined}
                  save={(description) => savePatch({ description: description || undefined })}
                  placeholder="Describe this definition for creators and players…"
                />
              )}
            </div>
            <EditorSwitch
              s={s}
              kind={kind}
              value={editingRaw}
              onChange={savePatch}
              onOpenDefinition={onOpenDefinition}
              onCreateConsideration={kind === 'actions' ? createReusableConsideration : undefined}
              onOpenScript={onOpenScript}
            />
          </div>
        </RecordEditorShell>
      ) : (
        <div className="rpg-page-body">
          <CatalogPageHeader
            title={
              <span className="ai-page-title">
                {kind === 'behaviours' ? <Bot size={18} /> : kind === 'actions' ? <Sparkles size={18} /> : <SlidersHorizontal size={18} />}
                {KIND_TITLE[kind]}
              </span>
            }
            actionLabel={`New ${KIND_LABEL[kind]}`}
            onAction={canEdit ? openNew : undefined}
          />
          <p className="field-hint ai-page-hint">{KIND_HINT[kind]}</p>
          <CatalogToolbar
            searchLabel={`Search ${KIND_TITLE[kind].toLowerCase()}`}
            query={view.query}
            onQueryChange={(value) => view.setQuery(value)}
            placeholder={`Search ${KIND_TITLE[kind].toLowerCase()}…`}
          />
          {selectedCount > 0 && (
            <CatalogBulkBar
              selectedCount={selectedCount}
              onDuplicate={() => duplicateIds([...view.selectedIds])}
              onDelete={() => requestDelete([...view.selectedIds])}
              onClear={() => view.setSelectedIds(new Set())}
            />
          )}
          <CatalogTable<AiDefinitionRecord & { id: string; name: string }>
            ariaLabel={KIND_TITLE[kind]}
            rows={rows}
            page={view.currentPage}
            pageSize={PAGE_SIZE}
            onPageChange={view.setPage}
            selectedIds={view.selectedIds}
            onSelectedChange={view.setSelectedIds}
            sortDesc={view.sortDesc}
            onToggleSort={view.toggleSort}
            columnCount={3}
            emptyMessage={`No ${KIND_TITLE[kind].toLowerCase()} in this scope yet.`}
            onEdit={(row) => {
              setEditingId(row.id);
              setError('');
            }}
            renderHeaders={() => (
              <>
                <th>Source</th>
                <th>Summary</th>
                <th className="col-num">References</th>
              </>
            )}
            renderName={(row) => (
              <span className="ai-name-cell">
                <strong>{row.name}</strong>
                <code>{row.id}</code>
                {isBuiltin(kind, row.id, scopeRecords) && <span className="ai-badge builtin">built-in</span>}
              </span>
            )}
            renderCells={(row) => (
              <>
                <td>
                  <span className={`ai-badge ${isBuiltin(kind, row.id, scopeRecords) ? 'builtin' : 'custom'}`}>
                    {isBuiltin(kind, row.id, scopeRecords) ? 'Engine' : scope === 'local' ? 'This Zone' : scope}
                  </span>
                </td>
                <td className="rpg-cell-muted">{summaryFor(kind, row)}</td>
                <td className="col-num">{findAiDefinitionReferences(s, kind, row.id).length}</td>
              </>
            )}
          />
        </div>
      )}

      <CatalogDialog
        dialogRef={newDialogRef}
        title={`New ${KIND_LABEL[kind]}`}
        error={newError}
        confirmLabel="Create"
        onConfirm={submitNew}
        onCancel={() => {
          setNewOpen(false);
          setNewError('');
          newDialogRef.current?.close();
        }}
      >
        <div className="rpg-modal-body">
          {nameEnabled && (
            <label>
              Display name
              <input
                autoFocus
                type="text"
                value={newName}
                onChange={(event) => {
                  setNewName(event.target.value);
                  if (!newIdTouched) setNewId(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitNew();
                }}
              />
            </label>
          )}
          <label>
            Identifier
            <input
              autoFocus={!nameEnabled}
              type="text"
              value={newId}
              onChange={(event) => {
                setNewIdTouched(true);
                setNewId(event.target.value);
              }}
              placeholder={kind === 'factProviders' ? 'warmth_fact' : 'my_definition'}
              onKeyDown={(event) => {
                if (event.key === 'Enter') submitNew();
              }}
            />
          </label>
          <p className="field-hint">
            Creating in <strong>{scope === 'local' ? 'This Zone (Local)' : scope}</strong>. Saved records validate references before persistence.
          </p>
        </div>
      </CatalogDialog>

      <RenameIdDialog
        dialogRef={renameDialogRef}
        value={renameValue}
        onChange={setRenameValue}
        onSubmit={submitRename}
        error={renameError}
        description="References in the owning effective scope are updated structurally. References in other resource scopes block the rename and are reported."
        onCancel={() => {
          setRenameOpen(false);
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
          setDeleteOpen(false);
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
                <li key={`${ref}:${index}`}>{ref}</li>
              ))}
            </ul>
          )}
        </div>
      </CatalogDialog>
    </div>
  );
}
