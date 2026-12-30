import { useEffect, useMemo, useRef, useState } from 'react';
import {
  validateModelRepresentation,
  type ModelPart,
  type ModelRegion,
  type ModelRepresentation,
} from '../engine/representation';
import { ModelAssetCache, modelClosureKey, type ModelLease } from '../render/modelCache';
import { compositionMeshes } from '../render/modelComposition';
import type { Resources } from '../resources/resolver';
import type { Session } from '../engine/session';
import { Num } from './fields';
import { labelFromId, ResourcePicker, type PickerItem } from './ResourcePicker';
import { normalizeModelPickerId, partCompatibility, type ModelPickerInfo } from './modelPicker';
import {
  checkResourcePartCompatibility,
  checkResourcePartsCompatibility,
} from './modelCompatibility';
import { ModelRegionEditor, type BaseMesh } from './ModelRegionEditor';
import { AnimationProfileDialog } from './AnimationProfileDialog';
import { RigCalibrationDialog } from './RigCalibrationDialog';
import { loadModelRegions, saveModelRegions } from './modelRegionResources';
import type { ContentVisibility } from '../../Server/packages/shared/content';
import { ResourceVisibility } from './RepresentationResources';
import './modelRepresentation.css';

export interface ModelRepresentationEditorProps {
  value: ModelRepresentation | null | undefined;
  /** For entity editors where Mesh is the base model field. */
  fallbackBase?: string;
  /** Show a base-model picker for reusable RPG player/NPC definitions. */
  showBasePicker?: boolean;
  modelPicker: {
    items: PickerItem[];
    info: (id: string | undefined) => ModelPickerInfo | undefined;
  };
  /** Resource resolver used for the full bind/rest compatibility preflight. */
  resources?: Pick<Resources, 'describe' | 'read'>;
  session: Session;
  onChange: (next: ModelRepresentation | undefined | null) => void;
}

function partName(item: PickerItem | undefined, mesh: string): string {
  return item?.name ?? labelFromId(mesh) ?? mesh;
}

function overlay(part: ModelPart): ModelPart {
  const next = { ...part };
  delete next.mode;
  delete next.replaces;
  return next;
}

/** Target keys and triangle numbers belong only to the base they were authored on. */
export function changeRepresentationBase(
  value: ModelRepresentation | null | undefined,
  base: string,
): ModelRepresentation {
  const next = { ...value, base };
  if (value?.base !== base) {
    delete next.regionSet;
    if (next.parts) next.parts = next.parts.map(overlay);
  }
  return next;
}

function retainTargets(part: ModelPart, regions: ModelRegion[]): ModelPart {
  if (!part.replaces) return part;
  const replaces = part.replaces.filter((target) =>
    /^mesh:(?:0|[1-9]\d{0,8}):[a-f0-9]{8}$/.test(target) ||
    regions.some((region) => region.id === target),
  );
  return replaces.length ? { ...part, replaces } : overlay(part);
}

function PartComposition({
  part,
  meshes,
  regions,
  onRequestMeshes,
  onNewRegion,
  canEditRegions,
  onChange,
}: {
  part: ModelPart;
  meshes?: BaseMesh[];
  regions: ModelRegion[];
  onRequestMeshes: () => void;
  onNewRegion: () => void;
  canEditRegions: boolean;
  onChange: (part: ModelPart) => boolean;
}) {
  // Selecting Replace is a local draft until the creator ticks a target.
  const [choosing, setChoosing] = useState(false);
  const replacing = choosing || part.mode === 'replace';
  const selected = part.replaces ?? [];
  const target = (key: string, label: string, missing = false) => (
    <label className="model-target" key={key}>
      <input
        type="checkbox"
        checked={selected.includes(key)}
        disabled={missing && !selected.includes(key)}
        onChange={(event) => {
          const replaces = event.target.checked
            ? [...selected, key]
            : selected.filter((item) => item !== key);
          const next = replaces.length ? { ...part, mode: 'replace' as const, replaces } : overlay(part);
          if (onChange(next)) {
            if (!replaces.length) onRequestMeshes();
            setChoosing(!replaces.length);
          }
        }}
      />
      <span className={missing ? 'model-representation-warning' : ''}>{label}</span>
    </label>
  );
  return (
    <div className="model-composition">
      <div className="segmented" role="group" aria-label="How this part fits">
        <button
          type="button"
          aria-pressed={!replacing}
          onClick={() => {
            if (!selected.length || onChange(overlay(part))) setChoosing(false);
          }}
        >
          Overlay
        </button>
        <button
          type="button"
          aria-pressed={replacing}
          onClick={() => {
            onRequestMeshes();
            if (!selected.length) setChoosing(true);
          }}
        >
          Replace
        </button>
      </div>
      {replacing && (
        <>
          <p className="ai-help">
            {selected.length
              ? 'Hide the checked areas of the base while this part is visible.'
              : 'Choose what to hide. Until then, this part stays overlaid.'}
          </p>
          {meshes && (
            <div className="model-targets" role="group" aria-label="Replace targets">
              <strong>Whole meshes</strong>
              {meshes.map((mesh) => target(mesh.key, mesh.label))}
              {selected
                .filter((id) => !meshes.some((mesh) => mesh.key === id) && !regions.some((r) => r.id === id))
                .map((id) => target(id, 'Missing target · uncheck to remove', true))}
              <strong>Custom regions</strong>
              {regions.map((region) =>
                target(region.id, region.id.replaceAll('_', ' '), !meshes.some((mesh) => mesh.key === region.mesh)),
              )}
              <button type="button" disabled={!canEditRegions} onClick={onNewRegion}>New region</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Reusable modular representation editor. Shared by Scene Inspector and RPG
 * archetype/player definitions; structural edits flow through existing
 * entity/prefab/RPG save paths.
 */
export function ModelRepresentationEditor(props: ModelRepresentationEditorProps) {
  const base = props.value?.base ?? props.fallbackBase;
  const info = props.modelPicker.info(base);
  const { resources } = props;
  // Mounted resources can change revision without changing the locator or resolver.
  const identity = useMemo(() => {
    if (!base || !resources || !info) return base;
    try {
      return modelClosureKey(resources, base);
    } catch {
      // Resolution failures are presented by the loader when targets are requested.
      return base;
    }
  }, [resources, base, info]);
  return <RepresentationForm key={identity} {...props} />;
}

function RepresentationForm({
  value,
  fallbackBase,
  showBasePicker = false,
  modelPicker,
  resources,
  session,
  onChange,
}: ModelRepresentationEditorProps) {
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [partErrors, setPartErrors] = useState<Record<string, string>>({});
  const checkSeq = useRef(0);
  const base = value?.base ?? fallbackBase;
  const baseInfo = modelPicker.info(base);
  const parts = value?.parts ?? [];
  const [regions, setRegions] = useState<ModelRegion[]>([]);
  const [regionLoadError, setRegionLoadError] = useState('');
  const [loadedRegionSet, setLoadedRegionSet] = useState<string>();
  const [editing, setEditing] = useState<ModelRegion | null>();
  const [calibrationDialogOpen, setCalibrationDialogOpen] = useState<'new' | 'edit' | undefined>();
  const [profileDialogOpen, setProfileDialogOpen] = useState<'new' | 'edit' | undefined>();
  const [visibility, setVisibility] = useState<ContentVisibility>('private');
  const [publish, setPublish] = useState(false);
  const [allowExport, setAllowExport] = useState(true);
  const [draft, setDraft] = useState('');
  const regionSet = value?.regionSet;
  const regionExportLocked = (() => {
    if (!regionSet) return false;
    try {
      return session.resources.exportPolicy(regionSet).restrictions.includes('export');
    } catch {
      return false;
    }
  })();
  const effectiveAllowExport = allowExport && !regionExportLocked;
  useEffect(() => {
    let alive = true;
    setRegions([]);
    setLoadedRegionSet(undefined);
    setRegionLoadError('');
    if (!regionSet || !base) return;
    void loadModelRegions(session, regionSet, base).then((items) => {
      if (alive) {
        setRegions(items);
        setLoadedRegionSet(regionSet);
      }
    }).catch((reason: Error) => {
      if (alive) setRegionLoadError(reason.message);
    });
    return () => { alive = false; };
  }, [session, regionSet, base]);
  const canEditRegions = !regionSet || (loadedRegionSet === regionSet && !regionLoadError);
  const regionItems = new Map<string, PickerItem>();
  for (const descriptor of [
    ...session.resources.listAll('model-regions'),
    ...(session.gatewayContent?.catalog?.resources ?? []),
  ]) {
    if (descriptor.kind === 'model-regions') {
      regionItems.set(descriptor.id, { id: descriptor.id, name: labelFromId(descriptor.id), subtitle: descriptor.id });
    }
  }
  const rigCalibrationItems = new Map<string, PickerItem>();
  for (const descriptor of [
    ...session.resources.listAll('rig-calibration'),
    ...(session.gatewayContent?.catalog?.resources ?? []),
  ]) {
    if (descriptor.kind === 'rig-calibration') {
      rigCalibrationItems.set(descriptor.id, {
        id: descriptor.id,
        name: labelFromId(descriptor.id),
        subtitle: descriptor.id,
      });
    }
  }
  const rigCalibration = value?.rigCalibration;
  const animationProfileItems = new Map<string, PickerItem>();
  for (const descriptor of [
    ...session.resources.listAll('animation-profile'),
    ...(session.gatewayContent?.catalog?.resources ?? []),
  ]) {
    if (descriptor.kind === 'animation-profile') {
      animationProfileItems.set(descriptor.id, {
        id: descriptor.id,
        name: labelFromId(descriptor.id),
        subtitle: descriptor.id,
      });
    }
  }
  const animationProfile = value?.animationProfile;
  const [requested, setRequested] = useState(false);
  const [meshes, setMeshes] = useState<BaseMesh[]>();
  const [loadError, setLoadError] = useState('');
  const needsMeshes = requested || regions.length > 0 || parts.some((part) => part.mode === 'replace');
  useEffect(() => {
    if (!needsMeshes || !base) return;
    if (!resources) {
      setLoadError('Base model resources are unavailable.');
      return;
    }
    const cache = new ModelAssetCache(resources);
    let lease: ModelLease | undefined;
    setMeshes(undefined);
    setLoadError('');
    void cache.acquire(base).then((result) => {
      if (cache.disposed) {
        result.release();
        return;
      }
      lease = result;
      const root = lease.asset.template;
      root.updateMatrixWorld(true);
      const list = compositionMeshes(root).map((entry, index) => ({
        ...entry,
        label: entry.mesh.name ? `${index + 1} · ${entry.mesh.name}` : `Mesh ${index + 1}`,
      }));
      if (!list.length) throw Error('The base has no selectable meshes.');
      setMeshes(list);
    }).catch((reason: Error) => {
      if (!cache.disposed) setLoadError(reason.message);
    });
    return () => {
      lease?.release();
      cache.dispose();
    };
  }, [base, needsMeshes, resources]);
  useEffect(() => () => { checkSeq.current++; }, []);
  const meshKey = parts.map((part) => part.mesh).join('|');
  const representationItems = useMemo(
    () => modelPicker.items.filter((item) => !!modelPicker.info(item.id)),
    [modelPicker],
  );
  const candidates = useMemo(
    () =>
      representationItems.filter((item) => {
        if (item.id === base) return false;
        const info = modelPicker.info(item.id);
        return !!info?.capabilities.skinned;
      }),
    [representationItems, modelPicker, base],
  );
  const commit = (next: ModelRepresentation): boolean => {
    let cleaned: ModelRepresentation | null;
    try {
      cleaned = validateModelRepresentation({ ...next, base: next.base ?? base });
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    }
    setError('');
    onChange(cleaned);
    return true;
  };
  const updatePart = (index: number, next: ModelPart) => {
    const list = parts.map((part, i) => (i === index ? next : part));
    return commit({ ...value, parts: list });
  };
  const validatePart = (mesh: string): string => {
    const result = partCompatibility(baseInfo, modelPicker.info(mesh));
    return result.compatible ? '' : (result.reason ?? 'Incompatible skeleton');
  };
  const verifyPart = async (mesh: string): Promise<string> => {
    const metadataReason = validatePart(mesh);
    if (metadataReason) return metadataReason;
    if (!resources || !base) return '';
    const result = await checkResourcePartCompatibility(resources, base, mesh);
    return result.compatible ? '' : (result.reason ?? 'Incompatible skeleton');
  };
  useEffect(() => {
    let alive = true;
    setPartErrors({});
    if (!resources || !base || !parts.length) return;
    const metadataErrors = new Map<number, string>();
    const checkable: string[] = [];
    parts.forEach((part, index) => {
      const metadata = partCompatibility(baseInfo, modelPicker.info(part.mesh));
      if (!metadata.compatible) {
        metadataErrors.set(index, metadata.reason ?? 'Incompatible skeleton');
      } else {
        checkable.push(part.mesh);
      }
    });
    if (!checkable.length) {
      setPartErrors(
        Object.fromEntries([...metadataErrors].map(([index, message]) => [String(index), message])),
      );
      return;
    }
    void checkResourcePartsCompatibility(resources, base, checkable).then((results) => {
      if (!alive) return;
      const errors: Record<string, string> = {};
      parts.forEach((part, index) => {
        const metadataMessage = metadataErrors.get(index);
        if (metadataMessage) {
          errors[String(index)] = metadataMessage;
          return;
        }
        const result = results.get(part.mesh);
        if (result && !result.compatible) {
          errors[String(index)] = result.reason ?? 'Incompatible skeleton';
        }
      });
      setPartErrors(errors);
    });
    return () => {
      alive = false;
    };
    // Preflight only when the skeleton resource or base changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resources, base, meshKey, baseInfo?.resourceId]);
  const addPart = async (mesh: string) => {
    const token = ++checkSeq.current;
    setError('');
    setChecking(true);
    const reason = await verifyPart(mesh);
    if (token !== checkSeq.current) return;
    setChecking(false);
    if (reason) {
      setError(reason);
      return;
    }
    commit({
      ...(value ?? {}),
      ...(base ? { base } : {}),
      parts: [...parts, { mesh, visible: true }],
    });
  };
  return (
    <fieldset className="model-representation" disabled={checking}>
      <legend>Model representation</legend>
      {showBasePicker && (
        <ResourcePicker
          compact
          label="Base model"
          value={normalizeModelPickerId(value?.base)}
          placeholder="Use simple mesh"
          items={representationItems}
          onChange={(nextBase) => {
            setError('');
            if (!nextBase) {
              onChange(undefined);
              return;
            }
            commit(changeRepresentationBase(value, nextBase));
          }}
        />
      )}
      {base && !baseInfo && (
        <p className="ai-help model-representation-warning" role="status">
          This base is not a resource-backed model with Studio metadata. Local/Yam assets can be
          used as a simple entity mesh; modular parts require a resource-backed skeletal model.
        </p>
      )}
      {baseInfo && !baseInfo.capabilities.skinned && (
        <p className="ai-help model-representation-warning" role="status">
          Base model has no skeleton; modular skinned parts are unavailable.
        </p>
      )}
      {base && (
        <>
          <ResourcePicker
            compact
            label="Region set"
            value={regionSet}
            placeholder="No region set"
            items={[...regionItems.values()]}
            onChange={(id) => {
              const select = async () => {
                setError('');
                setChecking(true);
                try {
                  let selectedRegions: ModelRegion[] = [];
                  if (id) {
                    if (session.gatewayContent?.catalog?.resources.some((item) => item.id === id && item.kind === 'model-regions')) {
                      await session.ensureAuthoringResource(id);
                    }
                    selectedRegions = await loadModelRegions(session, id, base);
                  }
                  const nextParts = parts.map((part) => retainTargets(part, selectedRegions));
                  const removed = parts.reduce((count, part, index) =>
                    count + (part.replaces?.length ?? 0) - (nextParts[index]?.replaces?.length ?? 0), 0);
                  if (removed && !confirm(`This region set does not contain ${removed} selected replacement target${removed === 1 ? '' : 's'}. Remove those targets?`)) return;
                  const next = { ...(value ?? {}), base, parts: nextParts };
                  if (id) next.regionSet = id;
                  else delete next.regionSet;
                  commit(next);
                } catch (reason) {
                  setError((reason as Error).message);
                } finally {
                  setChecking(false);
                }
              };
              void select();
            }}
          />
          <p className="ai-help">Region sets are reusable. Editing saves a new set without changing other representations.</p>
          {draft && <p className="ai-help" role="status">Draft saved: {draft}. Publish it in Gateway Content before selecting it here. The current region set is unchanged.</p>}
          <button type="button" disabled={!canEditRegions} onClick={() => {
            setRequested(true);
            setError('');
            setEditing(null);
          }}>New region</button>
          {regionLoadError && <p className="ai-help model-representation-error" role="alert">{regionLoadError}</p>}
          <ResourcePicker
            compact
            label="Rig calibration"
            value={rigCalibration}
            placeholder="None (use default rig)"
            missingLabel={(id) =>
              !session.gatewayContent &&
              id.includes(':') &&
              !id.startsWith('engine:') &&
              !id.startsWith('project:')
                ? `${labelFromId(id)} (sign in to resolve)`
                : `${id} (missing)`
            }
            items={[...rigCalibrationItems.values()]}
            onChange={(id) => {
              const selectCalibration = async () => {
                setError('');
                setChecking(true);
                try {
                  if (
                    id &&
                    session.gatewayContent?.catalog?.resources.some(
                      (item) => item.id === id && item.kind === 'rig-calibration',
                    )
                  ) {
                    await session.ensureAuthoringResource(id);
                  }
                  const next = { ...(value ?? {}), base, parts };
                  if (id) next.rigCalibration = id;
                  else delete next.rigCalibration;
                  commit(next);
                } catch (reason) {
                  setError((reason as Error).message);
                } finally {
                  setChecking(false);
                }
              };
              void selectCalibration();
            }}
          />
          <div className="row">
            <button type="button" onClick={() => setCalibrationDialogOpen('new')}>
              New calibration
            </button>
            {rigCalibration && (
              <button type="button" onClick={() => setCalibrationDialogOpen('edit')}>
                Edit calibration
              </button>
            )}
          </div>
          {calibrationDialogOpen && (
            <RigCalibrationDialog
              session={session}
              base={base}
              existingId={calibrationDialogOpen === 'edit' ? rigCalibration : undefined}
              onClose={() => setCalibrationDialogOpen(undefined)}
              onSaved={(id) => {
                const next = { ...(value ?? {}), base, parts, rigCalibration: id };
                commit(next);
              }}
            />
          )}
          <p className="ai-help">
            Reusable rig calibration (bone map, rest-pose offsets, pelvis scale/offset) shared across characters and animation profiles.
          </p>
          <ResourcePicker
            compact
            label="Animation profile"
            value={animationProfile}
            placeholder="None (embedded clips only)"
            missingLabel={(id) =>
              !session.gatewayContent &&
              id.includes(':') &&
              !id.startsWith('engine:') &&
              !id.startsWith('project:')
                ? `${labelFromId(id)} (sign in to resolve)`
                : `${id} (missing)`
            }
            items={[...animationProfileItems.values()]}
            onChange={(id) => {
              const selectProfile = async () => {
                setError('');
                setChecking(true);
                try {
                  if (
                    id &&
                    session.gatewayContent?.catalog?.resources.some(
                      (item) => item.id === id && item.kind === 'animation-profile',
                    )
                  ) {
                    await session.ensureAuthoringResource(id);
                  }
                  const next = { ...(value ?? {}), base, parts };
                  if (id) next.animationProfile = id;
                  else delete next.animationProfile;
                  commit(next);
                } catch (reason) {
                  setError((reason as Error).message);
                } finally {
                  setChecking(false);
                }
              };
              void selectProfile();
            }}
          />
          <div className="row">
            <button type="button" onClick={() => setProfileDialogOpen('new')}>
              New profile
            </button>
            {animationProfile && (
              <button type="button" onClick={() => setProfileDialogOpen('edit')}>
                Edit profile
              </button>
            )}
          </div>
          {profileDialogOpen && (
            <AnimationProfileDialog
              session={session}
              base={base}
              rigCalibration={rigCalibration}
              existingId={profileDialogOpen === 'edit' ? animationProfile : undefined}
              onClose={() => setProfileDialogOpen(undefined)}
              onSaved={(id) => {
                const next = { ...(value ?? {}), base, parts, animationProfile: id };
                commit(next);
              }}
            />
          )}
          <p className="ai-help">
            Optional semantic animation profile. Unprofiled glTF models can still play embedded clips directly by name.
          </p>
        </>
      )}
      {needsMeshes && !meshes && (
        <p className={`ai-help${loadError ? ' model-representation-error' : ''}`} role="status">
          {loadError || 'Loading base meshes…'}
        </p>
      )}
      {parts.length > 0 && (
        <div className="model-part-list">
          {parts.map((part, index) => {
            const info = modelPicker.info(part.mesh);
            const item = modelPicker.items.find((entry) => entry.id === part.mesh);
            const compatibility = partCompatibility(baseInfo, info);
            const message =
              (compatibility.compatible
                ? ''
                : (compatibility.reason ?? 'Incompatible skeleton')) ||
              partErrors[String(index)] ||
              '';
            return (
              <div className="model-part-row" key={part.id ?? part.mesh}>
                <div className="model-part-heading">
                  <strong>{partName(item, part.mesh)}</strong>
                  <small>{part.id ? `${part.id} · ` : ''}{part.mesh}</small>
                </div>
                {message && (
                  <p className="ai-help model-representation-error" role="alert">
                    {message}
                  </p>
                )}
                <PartComposition
                  part={part}
                  meshes={meshes}
                  regions={regions}
                  onRequestMeshes={() => setRequested(true)}
                  onNewRegion={() => {
                    setError('');
                    setEditing(null);
                  }}
                  canEditRegions={canEditRegions}
                  onChange={(next) => updatePart(index, next)}
                />
                <div className="row">
                  <label>
                    <input
                      type="checkbox"
                      checked={part.visible !== false}
                      onChange={(event) => updatePart(index, { ...part, visible: event.target.checked })}
                    />
                    Visible
                  </label>
                  <label>
                    Color
                    <input
                      type="color"
                      value={part.color ?? '#ffffff'}
                      onChange={(event) => updatePart(index, { ...part, color: event.target.value })}
                    />
                  </label>
                  {part.color !== undefined && (
                    <button
                      type="button"
                      onClick={() => {
                        const next = { ...part };
                        delete next.color;
                        updatePart(index, next);
                      }}
                    >
                      Clear color
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const next = parts.filter((_, i) => i !== index);
                      commit({ ...(value ?? {}), ...(base ? { base } : {}), parts: next });
                    }}
                  >
                    Remove
                  </button>
                </div>
                <div className="model-materials">
                  <Num
                    label="Opacity"
                    value={part.opacity ?? 1}
                    min={0}
                    max={1}
                    step={0.05}
                    set={(opacity) => updatePart(index, { ...part, opacity })}
                  />
                  <Num
                    label="Roughness"
                    value={part.roughness ?? 0.5}
                    min={0}
                    max={1}
                    step={0.05}
                    set={(roughness) => updatePart(index, { ...part, roughness })}
                  />
                  <Num
                    label="Metalness"
                    value={part.metalness ?? 0}
                    min={0}
                    max={1}
                    step={0.05}
                    set={(metalness) => updatePart(index, { ...part, metalness })}
                  />
                </div>
                <ResourcePicker
                  compact
                  label="Change part"
                  value={part.mesh}
                  items={candidates}
                  clearable={false}
                  onChange={(mesh) => {
                    if (!mesh) return;
                    const token = ++checkSeq.current;
                    setError('');
                    setChecking(true);
                    void verifyPart(mesh).then((reason) => {
                      if (token !== checkSeq.current) return;
                      setChecking(false);
                      if (reason) {
                        setError(reason);
                        return;
                      }
                      updatePart(index, { ...part, mesh });
                    });
                  }}
                />
              </div>
            );
          })}
        </div>
      )}
      {candidates.length > 0 && (
        <ResourcePicker
          compact
          label="Add modular part"
          value={undefined}
          placeholder={checking ? 'Checking skeleton compatibility…' : 'Add compatible skinned part…'}
          items={candidates}
          clearable={false}
          onChange={(mesh) => mesh && void addPart(mesh)}
        />
      )}
      {regions.length > 0 && (
        <div className="model-region-list">
          <strong>Custom regions</strong>
          {regions.map((region) => {
            const mesh = meshes?.find((item) => item.key === region.mesh);
            return (
              <div className="model-region-item" key={region.id}>
                <span>
                  {region.id.replaceAll('_', ' ')}
                  {meshes && <small>{mesh?.label ?? 'Mesh missing · choose another'}</small>}
                </span>
                <button type="button" disabled={!meshes} onClick={() => {
                  setError('');
                  setEditing(region);
                }}>
                  Edit
                </button>
              </div>
            );
          })}
        </div>
      )}
      {editing !== undefined && meshes && base && (
        <ModelRegionEditor
          meshes={meshes}
          original={editing}
          regions={regions}
          usage={parts.filter((part) => editing && part.replaces?.includes(editing.id)).length}
          saveOptions={
            <>
              <ResourceVisibility
                session={session}
                visibility={visibility}
                publish={publish}
                onVisibility={setVisibility}
                onPublish={setPublish}
                allowExport={effectiveAllowExport}
                onAllowExport={setAllowExport}
                exportDisabled={regionExportLocked}
                exportReason={
                  regionExportLocked
                    ? 'Editing a restricted region set keeps portable export disabled for the new set.'
                    : undefined
                }
              />
              {session.gatewayContent && !publish && (
                <p>Drafts are not assigned until published and selected.</p>
              )}
            </>
          }
          onSave={(region) => {
            const save = async () => {
              setChecking(true);
              setError('');
              try {
                const nextRegions = editing
                  ? region
                    ? regions.map((item) => item.id === editing.id ? region : item)
                    : regions.filter((item) => item.id !== editing.id)
                  : region ? [...regions, region] : regions;
                const nextParts = parts.map((part) => {
                  if (!editing || editing.id === region?.id || !part.replaces?.includes(editing.id)) return part;
                  const replaces = region
                    ? part.replaces.map((target) => target === editing.id ? region.id : target)
                    : part.replaces.filter((target) => target !== editing.id);
                  return replaces.length ? { ...part, replaces } : overlay(part);
                });
                const gateway = session.gatewayContent;
                const id = await saveModelRegions(session, base, nextRegions, {
                  title: `Regions for ${labelFromId(base)}`,
                  visibility,
                  publish,
                  restrictions: effectiveAllowExport ? [] : ['export'],
                });
                if (gateway && !publish) {
                  setDraft(id);
                  setEditing(undefined);
                  return;
                }
                setDraft('');
                if (commit({ ...value, base, regionSet: id, parts: nextParts })) setEditing(undefined);
              } catch (reason) {
                setError((reason as Error).message);
              } finally {
                setChecking(false);
              }
            };
            void save();
          }}
          onCancel={() => setEditing(undefined)}
          error={error}
          saving={checking}
        />
      )}
      {error && (
        <p className="ai-help model-representation-error" role="alert">
          {error}
        </p>
      )}
      {baseInfo?.capabilities.skinned && (
        <div className="model-representation-transform">
          <Num
            label="Visual scale"
            value={value?.scale ?? 1}
            min={0.001}
            max={1000}
            step={0.01}
            set={(scale) => commit({ ...(value ?? {}), ...(base ? { base } : {}), scale })}
          />
          <Num
            label="Visual offset Y"
            value={value?.offset?.y ?? 0}
            min={-1024}
            max={1024}
            step={0.01}
            set={(y) => {
              const offset = { ...(value?.offset ?? {}), y };
              if (y === 0 && Object.keys(offset).every((key) => offset[key as 'x' | 'y' | 'z'] === 0)) {
                const next = { ...(value ?? {}) };
                delete next.offset;
                commit({ ...next, ...(base ? { base } : {}) });
              } else commit({ ...(value ?? {}), ...(base ? { base } : {}), offset });
            }}
          />
          <Num
            label="Visual yaw°"
            value={value?.rotation?.y ?? 0}
            min={-360}
            max={360}
            step={1}
            set={(y) => {
              const rotation = { ...(value?.rotation ?? {}), y };
              if (y === 0 && Object.keys(rotation).every((key) => rotation[key as 'x' | 'y' | 'z'] === 0)) {
                const next = { ...(value ?? {}) };
                delete next.rotation;
                commit({ ...next, ...(base ? { base } : {}) });
              } else commit({ ...(value ?? {}), ...(base ? { base } : {}), rotation });
            }}
          />
        </div>
      )}
    </fieldset>
  );
}
