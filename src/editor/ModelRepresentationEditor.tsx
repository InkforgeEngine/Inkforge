import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelPart, ModelRepresentation } from '../engine/representation';
import type { Resources } from '../resources/resolver';
import { Num } from './fields';
import { labelFromId, ResourcePicker, type PickerItem } from './ResourcePicker';
import { partCompatibility, type ModelPickerInfo } from './modelPicker';
import {
  checkResourcePartCompatibility,
  checkResourcePartsCompatibility,
} from './modelCompatibility';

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
  onChange: (next: ModelRepresentation | undefined | null) => void;
}

function partName(item: PickerItem | undefined, mesh: string): string {
  return item?.name ?? labelFromId(mesh) ?? mesh;
}

/**
 * Reusable modular representation editor. Shared by Scene Inspector and RPG
 * archetype/player definitions; structural edits flow through existing
 * entity/prefab/RPG save paths.
 */
export function ModelRepresentationEditor({
  value,
  fallbackBase,
  showBasePicker = false,
  modelPicker,
  resources,
  onChange,
}: ModelRepresentationEditorProps) {
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [partErrors, setPartErrors] = useState<Record<string, string>>({});
  const checkSeq = useRef(0);
  const base = value?.base ?? fallbackBase;
  const baseInfo = modelPicker.info(base);
  const parts = value?.parts ?? [];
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
  const commit = (next: ModelRepresentation) => {
    const baseModel = next.base ?? base;
    if (!baseModel) {
      onChange(undefined);
      return;
    }
    const cleaned: ModelRepresentation = {
      base: baseModel,
      ...(next.parts?.length ? { parts: next.parts } : {}),
      ...(next.offset ? { offset: next.offset } : {}),
      ...(next.rotation ? { rotation: next.rotation } : {}),
      ...(next.scale !== undefined ? { scale: next.scale } : {}),
    };
    onChange(cleaned);
  };
  const updatePart = (index: number, next: ModelPart) => {
    const list = parts.map((part, i) => (i === index ? next : part));
    commit({ ...(value ?? {}), ...(base ? { base } : {}), parts: list });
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
    <fieldset className="model-representation">
      <legend>Model representation</legend>
      {showBasePicker && (
        <ResourcePicker
          compact
          label="Base model"
          value={value?.base}
          placeholder="Use simple mesh"
          items={representationItems}
          onChange={(nextBase) => {
            setError('');
            if (!nextBase) {
              onChange(undefined);
              return;
            }
            onChange({
              ...(value ?? {}),
              base: nextBase,
            });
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
              <div className="model-part-row" key={`${part.id ?? part.mesh}:${index}`}>
                <div className="model-part-heading">
                  <strong>{partName(item, part.mesh)}</strong>
                  <small>{part.id ? `${part.id} · ` : ''}{part.mesh}</small>
                </div>
                {message && (
                  <p className="ai-help model-representation-error" role="alert">
                    {message}
                  </p>
                )}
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
                <div className="row">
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
                  label="Replace"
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
