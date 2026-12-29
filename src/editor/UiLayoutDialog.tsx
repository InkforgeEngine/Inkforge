import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  Plus,
  Trash2,
} from 'lucide-react';
import type { ContentVisibility } from '../../Server/packages/shared/content';
import { UiPanelRoot } from '../components/declarative/UiRenderer';
import type { Session } from '../engine/session';
import { evaluateExportPolicySync } from '../resources/restrictions';
import type { UiAnchorName } from '../ui/declarative/catalog';
import {
  compileUiDocument,
  extractUiDocumentDependencies,
  type UiDocument,
  type UiPanelType,
} from '../ui/declarative/compiler';
import { UI_BUDGETS } from '../ui/declarative/contracts';
import { UiStore } from '../ui/declarative/store';
import { ResourceVisibility } from './RepresentationResources';
import {
  addChildNode,
  addDeclaredAction,
  collectBindKeys,
  getNodeAtPath,
  listDeclaredActions,
  listHierarchy,
  moveNode,
  parseStructuredUiDocument,
  removeDeclaredAction,
  removeNode,
  serializeStructuredUiDocument,
  setNodeProp,
  updateDocumentMeta,
} from './uiLayoutModel';
import {
  DEFAULT_UI_HUD_YAML,
  DEFAULT_UI_MODAL_YAML,
  loadUiLayoutMetadata,
  loadUiLayoutResource,
  saveUiLayoutResource,
} from './uiLayoutResources';

const WIDGET_TYPES: readonly UiPanelType[] = [
  'text',
  'badge',
  'progress',
  'timer',
  'button',
  'image',
  'icon',
  'row',
  'column',
  'panel',
  'section',
  'divider',
  'spacer',
  'toggle',
  'slider',
  'input',
];

const RESOLUTIONS = [
  { id: '1080p', label: '1920×1080', width: 1920, height: 1080 },
  { id: '720p', label: '1280×720', width: 1280, height: 720 },
  { id: 'compact', label: '960×640', width: 960, height: 640 },
] as const;

type PropMode = 'literal' | 'bind' | 'local';

function propModeOf(val: unknown): { mode: PropMode; inner: unknown } {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 1 && keys[0] === 'bind' && typeof rec.bind === 'string') {
      return { mode: 'bind', inner: rec.bind };
    }
    if (keys.length === 1 && keys[0] === 'local' && typeof rec.local === 'string') {
      return { mode: 'local', inner: rec.local };
    }
  }
  return { mode: 'literal', inner: val };
}

function PropEditorRow({
  label,
  value,
  valueType = 'string',
  options,
  onChange,
}: {
  label: string;
  value: unknown;
  valueType?: 'string' | 'number' | 'boolean' | 'select';
  options?: readonly string[];
  onChange: (next: unknown) => void;
}) {
  const { mode, inner } = propModeOf(value);

  const setMode = (nextMode: PropMode) => {
    if (nextMode === 'literal') {
      if (valueType === 'number') onChange(0);
      else if (valueType === 'boolean') onChange(false);
      else onChange('');
    } else if (nextMode === 'bind') {
      onChange({ bind: typeof inner === 'string' && inner ? inner : label });
    } else {
      onChange({ local: typeof inner === 'string' && inner ? inner : label });
    }
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '86px 76px 1fr', gap: 6, alignItems: 'center' }}>
      <span style={{ fontSize: 11, color: '#b7c6d0' }}>{label}</span>
      <select
        aria-label={`${label} binding mode`}
        value={mode}
        onChange={(e) => setMode(e.target.value as PropMode)}
        style={{ fontSize: 11 }}
      >
        <option value="literal">Value</option>
        <option value="bind">Bind</option>
        <option value="local">Local</option>
      </select>
      {mode !== 'literal' ? (
        <input
          type="text"
          aria-label={`${label} ${mode} key`}
          value={typeof inner === 'string' ? inner : ''}
          placeholder={`${mode} key`}
          onChange={(e) =>
            onChange(mode === 'bind' ? { bind: e.target.value } : { local: e.target.value })
          }
          style={{ fontSize: 11 }}
        />
      ) : valueType === 'boolean' ? (
        <input
          type="checkbox"
          aria-label={label}
          checked={inner === true}
          onChange={(e) => onChange(e.target.checked)}
        />
      ) : valueType === 'number' ? (
        <input
          type="number"
          aria-label={label}
          value={typeof inner === 'number' && Number.isFinite(inner) ? inner : ''}
          onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
          style={{ fontSize: 11 }}
        />
      ) : valueType === 'select' && options ? (
        <select
          aria-label={label}
          value={typeof inner === 'string' ? inner : ''}
          onChange={(e) => onChange(e.target.value || undefined)}
          style={{ fontSize: 11 }}
        >
          <option value="">(default)</option>
          {options.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      ) : (
        <input
          type="text"
          aria-label={label}
          value={typeof inner === 'string' ? inner : inner === undefined ? '' : String(inner)}
          onChange={(e) => onChange(e.target.value)}
          style={{ fontSize: 11 }}
        />
      )}
    </div>
  );
}

export function UiLayoutDialog({
  session,
  initialId,
  onSaved,
  onClose,
}: {
  session: Session;
  initialId?: string;
  onSaved?: (id: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const previewStore = useMemo(() => new UiStore(), []);
  useSyncExternalStore(previewStore.subscribe, previewStore.getSnapshot, previewStore.getSnapshot);
  const [importYamlMap, setImportYamlMap] = useState<Record<string, string>>({});
  const [tab, setTab] = useState<'structured' | 'yaml'>('structured');
  const [yamlText, setYamlText] = useState(DEFAULT_UI_HUD_YAML);
  const [title, setTitle] = useState('Custom UI Layout');
  const [selectedPath, setSelectedPath] = useState<number[]>([]);
  const [addType, setAddType] = useState<UiPanelType>('text');
  const [newAction, setNewAction] = useState('');
  const [mockStateText, setMockStateText] = useState(
    JSON.stringify({ phase: 'ROUND 1', endsAtMs: Date.now() + 45000, current: 2, total: 4 }, null, 2),
  );
  const [resolutionId, setResolutionId] = useState<(typeof RESOLUTIONS)[number]['id']>('720p');
  const [actionLog, setActionLog] = useState<string[]>([]);
  const [visibility, setVisibility] = useState<ContentVisibility>('private');
  const [publish, setPublish] = useState(false);
  const [allowExport, setAllowExport] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadImports = async () => {
      const map: Record<string, string> = {};
      for (const desc of session.resources.listAll('ui')) {
        try {
          map[desc.id] = await (await session.resources.read(desc)).text();
        } catch {
          // Ignore unreadable optional imports in preview map.
        }
      }
      if (!cancelled) setImportYamlMap(map);
    };
    void loadImports();
    return () => {
      cancelled = true;
    };
  }, [session]);

  useEffect(() => {
    if (!initialId) return;
    let cancelled = false;
    setBusy(true);
    Promise.all([loadUiLayoutResource(session, initialId), loadUiLayoutMetadata(session, initialId)])
      .then(([loaded, meta]) => {
        if (cancelled) return;
        setYamlText(loaded);
        if (meta.title) setTitle(meta.title);
        if (meta.visibility) setVisibility(meta.visibility);
        if (meta.allowExport !== undefined) setAllowExport(meta.allowExport);
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message);
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session, initialId]);

  const structured = useMemo(() => parseStructuredUiDocument(yamlText), [yamlText]);

  const diagnostics = useMemo(() => {
    try {
      const deps = extractUiDocumentDependencies(yamlText, initialId ?? 'preview:ui');
      const compiled = compileUiDocument(yamlText, {
        source: initialId ?? 'preview:ui',
        imports: (_alias, path) =>
          importYamlMap[path] ? { source: path, yaml: importYamlMap[path] } : undefined,
      });
      const missingDeps: string[] = [];
      const hasDep = (depId: string) => {
        if (depId.startsWith('engine:')) return true;
        try {
          session.resources.describe(depId);
          return true;
        } catch {
          return Boolean(
            session.gatewayContent?.catalog?.resources.some((entry) => entry.id === depId),
          );
        }
      };
      for (const tex of deps.textures) {
        if (!hasDep(tex)) missingDeps.push(tex);
      }
      for (const imp of deps.imports) {
        if (!hasDep(imp)) missingDeps.push(imp);
      }
      let exportBlocked = '';
      if (initialId) {
        try {
          const desc = session.resources.describe(initialId);
          const policy = evaluateExportPolicySync(desc, (ref) => {
            try {
              return session.resources.describe(ref);
            } catch {
              return undefined;
            }
          });
          if (!policy.allowed) exportBlocked = 'Export restricted by policy or dependency.';
        } catch {
          // Ignore unmounted lookup.
        }
      }
      const maxNodes =
        compiled.meta.mode === 'hud' ? UI_BUDGETS.MAX_HUD_NODES : UI_BUDGETS.MAX_MODAL_NODES;
      return {
        ok: true as const,
        compiled,
        deps,
        missingDeps,
        exportBlocked,
        maxNodes,
      };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [yamlText, initialId, session, importYamlMap]);

  const mockState = useMemo(() => {
    try {
      const parsed = JSON.parse(mockStateText);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }, [mockStateText]);

  const [previewPanelId, setPreviewPanelId] = useState<string | undefined>(undefined);
  const mockStateRef = useRef(mockState);
  mockStateRef.current = mockState;

  useEffect(() => {
    previewStore.reset();
    if (!diagnostics.ok) {
      setPreviewPanelId(undefined);
      return;
    }
    const doc = diagnostics.compiled;
    const docId = previewStore.defineCompiled(doc);
    const id = previewStore.open(docId, {
      mode: doc.meta.mode === 'modal' ? 'modal' : 'anchor',
      anchor: doc.meta.anchor ?? 'viewport-top',
      dismissible: doc.meta.dismissible ?? true,
      passive: doc.meta.passive ?? false,
      authoritative: false,
      initialState: mockStateRef.current,
      onAction: (action, payload) => {
        setActionLog((prev) => [
          `${new Date().toLocaleTimeString()} · ${action} ${JSON.stringify(payload ?? {})}`,
          ...prev.slice(0, 14),
        ]);
      },
      onEvent: (path, event, value) => {
        if (event === 'close') {
          setActionLog((prev) => [`${new Date().toLocaleTimeString()} · close (${path})`, ...prev.slice(0, 14)]);
        } else if (value !== undefined) {
          setActionLog((prev) => [
            `${new Date().toLocaleTimeString()} · ${event} (${path}) ${JSON.stringify(value)}`,
            ...prev.slice(0, 14),
          ]);
        }
      },
    });
    setPreviewPanelId(id);
    return () => {
      previewStore.reset();
    };
  }, [previewStore, diagnostics]);

  useEffect(() => {
    if (previewPanelId) previewStore.setState(previewPanelId, mockState);
  }, [previewStore, previewPanelId, mockState]);

  const previewInstance = previewPanelId ? previewStore.getInstance(previewPanelId) : undefined;

  const applyDoc = (next: ReturnType<typeof parseStructuredUiDocument>) => {
    if (!next.ok) return;
    setYamlText(serializeStructuredUiDocument(next.doc));
  };

  const textureIds = useMemo(() => {
    const out = new Set<string>();
    for (const d of session.resources.listAll('texture')) out.add(d.id);
    for (const d of session.gatewayContent?.catalog?.resources ?? []) {
      if (d.kind === 'texture') out.add(d.id);
    }
    return [...out].sort();
  }, [session]);

  const seedMockKeys = () => {
    if (!structured.ok) return;
    const keys = collectBindKeys(structured.doc.raw.panel);
    const next: Record<string, unknown> = { ...mockState };
    for (const key of keys) {
      if (!(key in next)) {
        next[key] = key.toLowerCase().includes('endsat') ? Date.now() + 45000 : key;
      }
    }
    setMockStateText(JSON.stringify(next, null, 2));
  };

  const handleSave = async () => {
    if (!diagnostics.ok) {
      setError('Fix compiler errors before saving.');
      return;
    }
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const saved = await saveUiLayoutResource(session, yamlText, {
        title,
        visibility,
        publish,
        restrictions: allowExport ? [] : ['export'],
        existingId: initialId,
      });
      onSaved?.(saved.id);
      if (session.gatewayContent && !saved.published) {
        setStatus(`Draft saved as ${saved.id}@${saved.revision}.`);
        return;
      }
      session.notify();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const res = RESOLUTIONS.find((r) => r.id === resolutionId) ?? RESOLUTIONS[1];
  const previewScale = Math.min(440 / res.width, 280 / res.height);
  const selectedNode = structured.ok ? getNodeAtPath(structured.doc, selectedPath) : undefined;
  const hierarchy = structured.ok ? listHierarchy(structured.doc) : [];
  const selectedHierarchy = hierarchy.find(
    (entry) => entry.key === (selectedPath.length ? selectedPath.join('.') : 'root'),
  );
  const canAddChild = selectedHierarchy ? selectedHierarchy.canHaveChildren : false;
  const isUseNode = selectedHierarchy ? selectedHierarchy.isComponentUse : false;
  const declaredActions = structured.ok ? listDeclaredActions(structured.doc) : [];
  const nodeType = selectedNode && typeof selectedNode.type === 'string' ? selectedNode.type : '';
  const nodeProps =
    selectedNode && selectedNode.props && typeof selectedNode.props === 'object' && !Array.isArray(selectedNode.props)
      ? (selectedNode.props as Record<string, unknown>)
      : {};

  return createPortal(
    <dialog
      ref={dialog}
      aria-labelledby="ui-layout-dialog-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      style={{
        width: 'min(1140px, 96vw)',
        maxHeight: '92vh',
        background: '#121822',
        color: '#eef1f6',
        border: '1px solid rgba(255,255,255,0.14)',
        borderRadius: 10,
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div>
          <h2 id="ui-layout-dialog-title" style={{ margin: 0, fontSize: 16 }}>
            {initialId ? 'Edit UI layout' : 'New UI layout'}
          </h2>
          <small style={{ color: '#9fb0c3' }}>
            Declarative YAML UI definition shared by structured editor, live preview, Playtest and multiplayer.
          </small>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" onClick={() => setYamlText(DEFAULT_UI_HUD_YAML)}>
            HUD template
          </button>
          <button type="button" onClick={() => setYamlText(DEFAULT_UI_MODAL_YAML)}>
            Modal template
          </button>
        </div>
      </header>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.15fr) minmax(0, 1fr)', gap: 14, minHeight: 420, overflow: 'hidden' }}>
        {/* Left: Structured + YAML authoring */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, overflow: 'auto', paddingRight: 4, minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <button
              type="button"
              onClick={() => setTab('structured')}
              style={{ fontWeight: tab === 'structured' ? 700 : 400, borderColor: tab === 'structured' ? '#ffc676' : undefined }}
            >
              Structured
            </button>
            <button
              type="button"
              onClick={() => setTab('yaml')}
              style={{ fontWeight: tab === 'yaml' ? 700 : 400, borderColor: tab === 'yaml' ? '#ffc676' : undefined }}
            >
              YAML Source
            </button>
            <span style={{ marginLeft: 'auto', fontSize: 11, color: diagnostics.ok ? '#8ce0ad' : '#ff9f92' }}>
              {diagnostics.ok
                ? `Valid · ${diagnostics.compiled.nodeCount}/${diagnostics.maxNodes} nodes`
                : 'Compile error'}
            </span>
          </div>

          {!diagnostics.ok && (
            <div style={{ padding: 8, borderRadius: 6, background: '#3a1c19', color: '#ffd4ce', fontSize: 11 }}>
              {diagnostics.error}
            </div>
          )}
          {diagnostics.ok && diagnostics.missingDeps.length > 0 && (
            <div style={{ padding: 8, borderRadius: 6, background: '#352714', color: '#ffe2ad', fontSize: 11 }}>
              Missing dependencies: {diagnostics.missingDeps.join(', ')}
            </div>
          )}
          {diagnostics.ok && diagnostics.exportBlocked && (
            <div style={{ padding: 8, borderRadius: 6, background: '#352714', color: '#ffe2ad', fontSize: 11 }}>
              {diagnostics.exportBlocked}
            </div>
          )}

          {tab === 'yaml' ? (
            <textarea
              aria-label="UI YAML source"
              value={yamlText}
              onChange={(e) => setYamlText(e.target.value)}
              spellCheck={false}
              style={{
                flex: 1,
                minHeight: 340,
                fontFamily: 'Consolas, monospace',
                fontSize: 12,
                lineHeight: 1.45,
                padding: 10,
                background: '#0c1018',
                color: '#eef1f6',
                border: '1px solid rgba(255,255,255,0.12)',
                borderRadius: 6,
              }}
            />
          ) : !structured.ok ? (
            <div style={{ padding: 10, color: '#ff9f92', fontSize: 12 }}>
              Structured view unavailable: {structured.error}. Switch to YAML Source to fix it.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {structured.doc.preservedConstructs.length > 0 && (
                <div style={{ padding: 7, borderRadius: 6, background: '#1e2736', color: '#cfe0f5', fontSize: 11 }}>
                  Preserving advanced YAML constructs ({structured.doc.preservedConstructs.join(', ')}). Edit those in YAML Source.
                </div>
              )}

              {/* Metadata */}
              <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 1fr auto auto', gap: 6, alignItems: 'end' }}>
                <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  Document title (YAML)
                  <input
                    type="text"
                    value={String(structured.doc.raw.title ?? '')}
                    placeholder="Optional YAML title"
                    onChange={(e) =>
                      applyDoc({
                        ok: true,
                        doc: updateDocumentMeta(structured.doc, {
                          title: e.target.value || undefined,
                        }),
                      })
                    }
                    style={{ fontSize: 11 }}
                  />
                </label>
                <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  Mode
                  <select
                    value={String(structured.doc.raw.mode ?? 'modal')}
                    onChange={(e) =>
                      applyDoc({
                        ok: true,
                        doc: updateDocumentMeta(structured.doc, {
                          mode: e.target.value as 'hud' | 'modal',
                        }),
                      })
                    }
                  >
                    <option value="hud">HUD</option>
                    <option value="modal">Modal</option>
                  </select>
                </label>
                <label style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  Anchor
                  <select
                    disabled={structured.doc.raw.mode !== 'hud'}
                    value={String(structured.doc.raw.anchor ?? 'viewport-top')}
                    onChange={(e) =>
                      applyDoc({
                        ok: true,
                        doc: updateDocumentMeta(structured.doc, {
                          anchor: e.target.value as UiAnchorName,
                        }),
                      })
                    }
                  >
                    <option value="viewport-top">Top</option>
                    <option value="viewport-left">Left</option>
                    <option value="viewport-right">Right</option>
                    <option value="viewport-bottom">Bottom</option>
                  </select>
                </label>
                <label style={{ fontSize: 11, display: 'flex', alignItems: 'center', gap: 5, marginTop: 14 }}>
                  <input
                    type="checkbox"
                    checked={structured.doc.raw.passive === true}
                    onChange={(e) =>
                      applyDoc({
                        ok: true,
                        doc: updateDocumentMeta(structured.doc, { passive: e.target.checked }),
                      })
                    }
                  />
                  Passive
                </label>
                <label style={{ fontSize: 11, display: 'flex', alignItems: 'center', gap: 5, marginTop: 14 }}>
                  <input
                    type="checkbox"
                    checked={structured.doc.raw.dismissible !== false}
                    onChange={(e) =>
                      applyDoc({
                        ok: true,
                        doc: updateDocumentMeta(structured.doc, { dismissible: e.target.checked }),
                      })
                    }
                  />
                  Dismissible
                </label>
              </div>

              {/* Hierarchy + Inspector */}
              <div style={{ display: 'grid', gridTemplateColumns: '0.95fr 1.05fr', gap: 10 }}>
                <div style={{ border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    <select
                      aria-label="Add element type"
                      value={addType}
                      onChange={(e) => setAddType(e.target.value as UiPanelType)}
                      style={{ flex: 1, fontSize: 11 }}
                    >
                      {WIDGET_TYPES.map((wt) => (
                        <option key={wt} value={wt}>
                          {wt}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!canAddChild}
                      title={canAddChild ? 'Add child element' : 'Select a container element to add children'}
                      onClick={() => {
                        if (!canAddChild) return;
                        const resAdd = addChildNode(structured.doc, selectedPath, addType);
                        applyDoc({ ok: true, doc: resAdd.doc });
                        setSelectedPath(resAdd.newPath);
                      }}
                    >
                      <Plus size={13} />
                    </button>
                  </div>
                  <div style={{ maxHeight: 200, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {hierarchy.map((entry) => {
                      const active = entry.key === (selectedPath.length ? selectedPath.join('.') : 'root');
                      return (
                        <button
                          key={entry.key}
                          type="button"
                          onClick={() => setSelectedPath(entry.path)}
                          style={{
                            justifyContent: 'flex-start',
                            paddingLeft: 8 + entry.depth * 12,
                            fontSize: 11,
                            background: active ? '#253147' : 'transparent',
                            borderColor: active ? '#ffc67688' : 'transparent',
                          }}
                        >
                          <strong>{entry.type}</strong>
                          {entry.label ? <span style={{ color: '#9fb0c3', overflow: 'hidden', textOverflow: 'ellipsis' }}>{entry.label}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      disabled={selectedPath.length === 0}
                      title="Move up"
                      onClick={() => {
                        const moved = moveNode(structured.doc, selectedPath, -1);
                        applyDoc({ ok: true, doc: moved.doc });
                        setSelectedPath(moved.newPath);
                      }}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      disabled={selectedPath.length === 0}
                      title="Move down"
                      onClick={() => {
                        const moved = moveNode(structured.doc, selectedPath, 1);
                        applyDoc({ ok: true, doc: moved.doc });
                        setSelectedPath(moved.newPath);
                      }}
                    >
                      <ArrowDown size={13} />
                    </button>
                    <button
                      type="button"
                      disabled={selectedPath.length === 0}
                      title="Remove element"
                      onClick={() => {
                        applyDoc({ ok: true, doc: removeNode(structured.doc, selectedPath) });
                        setSelectedPath(selectedPath.slice(0, -1));
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {/* Typed Property Inspector */}
                <div style={{ border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <strong style={{ fontSize: 12 }}>{isUseNode ? 'Component use' : (nodeType || 'Element')} properties</strong>
                  {isUseNode ? (
                    <small style={{ color: '#9fb0c3' }}>
                      Component instance arguments are preserved; edit them in YAML Source.
                    </small>
                  ) : (
                    <PropEditorRow
                      label="visible"
                      value={nodeProps.visible === undefined ? true : nodeProps.visible}
                      valueType="boolean"
                      onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'visible', v === true ? undefined : v) })}
                    />
                  )}
                  {(nodeType === 'text' || nodeType === 'badge') && (
                    <PropEditorRow
                      label="text"
                      value={nodeProps.text}
                      onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'text', v) })}
                    />
                  )}
                  {(nodeType === 'button' || nodeType === 'progress' || nodeType === 'timer') && (
                    <PropEditorRow
                      label="label"
                      value={nodeProps.label}
                      onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'label', v) })}
                    />
                  )}
                  {nodeType === 'window' && (
                    <PropEditorRow
                      label="title"
                      value={nodeProps.title}
                      onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'title', v) })}
                    />
                  )}
                  {nodeType === 'progress' && (
                    <>
                      <PropEditorRow
                        label="value"
                        value={nodeProps.value}
                        valueType="number"
                        onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'value', v) })}
                      />
                      <PropEditorRow
                        label="max"
                        value={nodeProps.max}
                        valueType="number"
                        onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'max', v) })}
                      />
                      <PropEditorRow
                        label="warnAt"
                        value={nodeProps.warnAt}
                        valueType="number"
                        onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'warnAt', v) })}
                      />
                    </>
                  )}
                  {nodeType === 'timer' && (
                    <>
                      <PropEditorRow
                        label="endsAtMs"
                        value={nodeProps.endsAtMs}
                        valueType="number"
                        onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'endsAtMs', v) })}
                      />
                      <PropEditorRow
                        label="warnAtSec"
                        value={nodeProps.warnAtSec}
                        valueType="number"
                        onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'warnAtSec', v) })}
                      />
                    </>
                  )}
                  {nodeType === 'button' && (
                    <>
                      <PropEditorRow
                        label="action"
                        value={nodeProps.action}
                        valueType="select"
                        options={declaredActions}
                        onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'action', v) })}
                      />
                      <PropEditorRow
                        label="disabled"
                        value={nodeProps.disabled}
                        valueType="boolean"
                        onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'disabled', v) })}
                      />
                    </>
                  )}
                  {(nodeType === 'button' || nodeType === 'badge' || nodeType === 'progress') && (
                    <PropEditorRow
                      label="variant"
                      value={nodeProps.variant}
                      valueType="select"
                      options={['primary', 'secondary', 'ghost', 'danger', 'gold', 'accent', 'success', 'neutral']}
                      onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'variant', v) })}
                    />
                  )}
                  {nodeType === 'image' && (
                    <PropEditorRow
                      label="resource"
                      value={nodeProps.resource}
                      valueType="select"
                      options={textureIds}
                      onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'resource', v) })}
                    />
                  )}
                  {(nodeType === 'row' || nodeType === 'column' || nodeType === 'panel' || nodeType === 'window') && (
                    <PropEditorRow
                      label="gap"
                      value={nodeProps.gap}
                      valueType="number"
                      onChange={(v) => applyDoc({ ok: true, doc: setNodeProp(structured.doc, selectedPath, 'gap', v) })}
                    />
                  )}
                </div>
              </div>

              {/* Declared actions */}
              <div style={{ border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <strong style={{ fontSize: 12 }}>Declared actions</strong>
                  <input
                    type="text"
                    placeholder="action_id"
                    value={newAction}
                    onChange={(e) => setNewAction(e.target.value)}
                    style={{ fontSize: 11, marginLeft: 'auto', width: 120 }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!newAction.trim()) return;
                      applyDoc({ ok: true, doc: addDeclaredAction(structured.doc, newAction) });
                      setNewAction('');
                    }}
                  >
                    Add
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {declaredActions.length === 0 ? (
                    <small style={{ color: '#8e99ae' }}>No declared actions.</small>
                  ) : (
                    declaredActions.map((act) => (
                      <span
                        key={act}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 99, background: '#1e2736', fontSize: 11 }}
                      >
                        {act}
                        <button
                          type="button"
                          aria-label={`Remove action ${act}`}
                          onClick={() => applyDoc({ ok: true, doc: removeDeclaredAction(structured.doc, act) })}
                          style={{ minHeight: 16, padding: '0 2px', border: 'none', background: 'transparent' }}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right: Isolated live preview */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderLeft: '1px solid rgba(255,255,255,0.1)', paddingLeft: 12, minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <strong style={{ fontSize: 12 }}>Isolated Preview</strong>
            <select
              aria-label="Preview resolution"
              value={resolutionId}
              onChange={(e) => setResolutionId(e.target.value as (typeof RESOLUTIONS)[number]['id'])}
              style={{ marginLeft: 'auto', fontSize: 11 }}
            >
              {RESOLUTIONS.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </div>
          <div
            style={{
              position: 'relative',
              width: '100%',
              minWidth: 0,
              height: 290,
              background: '#0b1017',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: 6,
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: '50%',
                top: '50%',
                width: res.width,
                height: res.height,
                transform: `translate(-50%, -50%) scale(${previewScale})`,
                transformOrigin: 'center center',
                background: 'linear-gradient(180deg, #1b2d3e 0%, #101c28 100%)',
                border: '1px dashed rgba(255,198,118,0.35)',
                display: 'flex',
                alignItems:
                  previewInstance?.mode === 'modal'
                    ? 'center'
                    : previewInstance?.anchor === 'viewport-top'
                      ? 'flex-start'
                      : previewInstance?.anchor === 'viewport-bottom'
                        ? 'flex-end'
                        : 'center',
                justifyContent:
                  previewInstance?.mode === 'modal'
                    ? 'center'
                    : previewInstance?.anchor === 'viewport-left'
                      ? 'flex-start'
                      : previewInstance?.anchor === 'viewport-right'
                        ? 'flex-end'
                        : 'center',
                padding: 20,
              }}
            >
              {previewInstance ? (
                <UiPanelRoot instance={previewInstance} store={previewStore} />
              ) : (
                <span style={{ color: '#ff9f92', fontSize: 28 }}>Fix YAML to preview</span>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <strong style={{ fontSize: 11 }}>Mock state (JSON)</strong>
            <button type="button" onClick={seedMockKeys} style={{ marginLeft: 'auto', fontSize: 11 }}>
              Populate binds
            </button>
          </div>
          <textarea
            aria-label="Mock state JSON"
            value={mockStateText}
            onChange={(e) => setMockStateText(e.target.value)}
            rows={6}
            spellCheck={false}
            style={{ minHeight: 118, fontFamily: 'Consolas, monospace', fontSize: 11, background: '#0c1018', color: '#eef1f6', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 6, padding: 6 }}
          />
          <div style={{ fontSize: 11, color: '#9fb0c3', maxHeight: 62, overflowY: 'auto' }}>
            {actionLog.length === 0 ? 'Preview actions are isolated from live gameplay.' : actionLog.map((line, i) => <div key={i}>{line}</div>)}
          </div>
        </div>
      </div>

      <footer style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid rgba(255,255,255,0.1)', paddingTop: 10 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }} title="Catalog / Project dock name (separate from the YAML document title)">
            Resource name
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <ResourceVisibility
            session={session}
            visibility={visibility}
            publish={publish}
            onVisibility={setVisibility}
            onPublish={setPublish}
            allowExport={allowExport}
            onAllowExport={setAllowExport}
            exportDisabled={Boolean(diagnostics.ok && diagnostics.exportBlocked)}
            exportReason={diagnostics.ok ? diagnostics.exportBlocked : undefined}
          />
        </div>
        {error && <p style={{ margin: 0, color: '#ff9f92', fontSize: 12 }}>{error}</p>}
        {status && <p style={{ margin: 0, color: '#8ce0ad', fontSize: 12 }}>{status}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" disabled={busy} onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            disabled={busy || !diagnostics.ok}
            onClick={() => void handleSave()}
            style={{ background: '#e8a838', color: '#111723', fontWeight: 600 }}
          >
            {busy ? 'Saving…' : 'Save UI layout'}
          </button>
        </div>
      </footer>
    </dialog>,
    document.body,
  );
}
