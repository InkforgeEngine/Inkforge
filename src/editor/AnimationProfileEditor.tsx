import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  ANIMATION_BONE_GROUPS,
  validateAnimationProfile,
  type AnimationAdjustments,
  type AnimationBoneGroup,
  type AnimationCalibration,
  type AnimationCompletionMode,
  type AnimationProfile,
  type AnimationProfileClip,
  type BoneAdjustment,
  type BoneRotationDegrees,
} from '../engine/animation/profile';
import type { ResourceGltfMetadata } from '../resources/catalog';

export interface AnimationBankOption {
  readonly id: string;
  readonly label: string;
  readonly clips: readonly { name: string; duration: number | null }[];
  readonly metadata?: ResourceGltfMetadata;
}

function cleanRotation(rot: BoneRotationDegrees): BoneRotationDegrees | undefined {
  const out: BoneRotationDegrees = {};
  if (rot.x !== undefined && Number.isFinite(rot.x) && rot.x !== 0) out.x = rot.x;
  if (rot.y !== undefined && Number.isFinite(rot.y) && rot.y !== 0) out.y = rot.y;
  if (rot.z !== undefined && Number.isFinite(rot.z) && rot.z !== 0) out.z = rot.z;
  return Object.keys(out).length ? out : undefined;
}

function cleanAdjustments(adj: AnimationAdjustments | undefined): AnimationAdjustments | undefined {
  if (!adj) return undefined;
  const out: AnimationAdjustments = {};
  if (adj.groups && Object.keys(adj.groups).length) out.groups = adj.groups;
  if (adj.bones && Object.keys(adj.bones).length) out.bones = adj.bones;
  return Object.keys(out).length ? out : undefined;
}

function cleanCalibration(cal: AnimationCalibration | undefined): AnimationCalibration | undefined {
  if (!cal) return undefined;
  const out: AnimationCalibration = {};
  if (cal.boneMap && Object.keys(cal.boneMap).length) out.boneMap = cal.boneMap;
  if (cal.restOffsets && Object.keys(cal.restOffsets).length) out.restOffsets = cal.restOffsets;
  if (cal.pelvisScale !== undefined && cal.pelvisScale !== 1) out.pelvisScale = cal.pelvisScale;
  if (
    cal.pelvisOffset &&
    ((cal.pelvisOffset.x ?? 0) !== 0 ||
      (cal.pelvisOffset.y ?? 0) !== 0 ||
      (cal.pelvisOffset.z ?? 0) !== 0)
  ) {
    out.pelvisOffset = cal.pelvisOffset;
  }
  return Object.keys(out).length ? out : undefined;
}

function BoneInput({
  value,
  boneNames,
  ariaLabel,
  placeholder,
  onChange,
}: {
  value: string;
  boneNames: readonly string[];
  ariaLabel: string;
  placeholder?: string;
  onChange: (next: string) => void;
}) {
  if (boneNames.length > 0 && boneNames.includes(value)) {
    return (
      <select aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)}>
        {boneNames.map((bone) => (
          <option key={bone} value={bone}>
            {bone}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      type="text"
      aria-label={ariaLabel}
      placeholder={placeholder ?? 'bone name'}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function AdjustmentRow({
  label,
  adjustment,
  onChange,
  onRemove,
  header,
}: {
  label: string;
  adjustment: BoneAdjustment;
  onChange: (next: BoneAdjustment) => void;
  onRemove: () => void;
  header: React.ReactNode;
}) {
  const rot = adjustment.rotation ?? {};
  const setAxis = (axis: 'x' | 'y' | 'z', raw: string) => {
    const num = Number(raw);
    const nextRot = cleanRotation({ ...rot, [axis]: Number.isFinite(num) ? num : 0 });
    const next: BoneAdjustment = { ...adjustment };
    if (nextRot) next.rotation = nextRot;
    else delete next.rotation;
    onChange(next);
  };
  return (
    <div className="animation-profile-row">
      <div className="row">
        {header}
        <label>
          Motion
          <input
            type="number"
            aria-label={`${label} motion scale`}
            min={0}
            max={2}
            step={0.05}
            value={adjustment.motionScale ?? 1}
            onChange={(e) => {
              const num = Number(e.target.value);
              if (Number.isFinite(num)) onChange({ ...adjustment, motionScale: num });
            }}
          />
        </label>
        <label style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
          <input
            type="checkbox"
            aria-label={`Mask ${label}`}
            checked={adjustment.mask === true}
            onChange={(e) => {
              const next: BoneAdjustment = { ...adjustment };
              if (e.target.checked) next.mask = true;
              else delete next.mask;
              onChange(next);
            }}
          />{' '}
          Mask
        </label>
        <button type="button" aria-label={`Remove ${label} adjustment`} onClick={onRemove}>
          <Trash2 size={13} />
        </button>
      </div>
      <div className="row">
        {(['x', 'y', 'z'] as const).map((axis) => (
          <label key={axis}>
            Rot {axis.toUpperCase()}°
            <input
              type="number"
              aria-label={`${label} rotation ${axis}`}
              min={-180}
              max={180}
              step={1}
              value={rot[axis] ?? 0}
              onChange={(e) => setAxis(axis, e.target.value)}
            />
          </label>
        ))}
      </div>
    </div>
  );
}

function AdjustmentsPanel({
  title,
  value,
  boneNames,
  onChange,
}: {
  title: string;
  value: AnimationAdjustments | undefined;
  boneNames: readonly string[];
  onChange: (next: AnimationAdjustments | undefined) => void;
}) {
  const groups = Object.entries(value?.groups ?? {}) as [AnimationBoneGroup, BoneAdjustment][];
  const bones = Object.entries(value?.bones ?? {});
  const count = groups.length + bones.length;

  const updateGroup = (oldKey: AnimationBoneGroup, newKey: AnimationBoneGroup, adj: BoneAdjustment) => {
    const nextGroups = { ...(value?.groups ?? {}) };
    if (oldKey !== newKey) delete nextGroups[oldKey];
    nextGroups[newKey] = adj;
    onChange(cleanAdjustments({ ...value, groups: nextGroups }));
  };

  const removeGroup = (key: AnimationBoneGroup) => {
    const nextGroups = { ...(value?.groups ?? {}) };
    delete nextGroups[key];
    onChange(cleanAdjustments({ ...value, groups: nextGroups }));
  };

  const addGroup = () => {
    const unused = ANIMATION_BONE_GROUPS.find((g) => !(value?.groups && g in value.groups));
    if (!unused) return;
    onChange(
      cleanAdjustments({
        ...value,
        groups: { ...(value?.groups ?? {}), [unused]: { motionScale: 1 } },
      }),
    );
  };

  const updateBone = (oldKey: string, newKey: string, adj: BoneAdjustment) => {
    const nextBones = { ...(value?.bones ?? {}) };
    if (oldKey !== newKey) delete nextBones[oldKey];
    nextBones[newKey] = adj;
    onChange(cleanAdjustments({ ...value, bones: nextBones }));
  };

  const removeBone = (key: string) => {
    const nextBones = { ...(value?.bones ?? {}) };
    delete nextBones[key];
    onChange(cleanAdjustments({ ...value, bones: nextBones }));
  };

  const addBone = () => {
    const fallback = boneNames.find((b) => !(value?.bones && b in value.bones)) ?? 'hand_l';
    onChange(
      cleanAdjustments({
        ...value,
        bones: { ...(value?.bones ?? {}), [fallback]: { motionScale: 1 } },
      }),
    );
  };

  return (
    <details>
      <summary>
        {title}
        {count > 0 ? ` (${count})` : ''}
      </summary>
      <div className="row">
        <button type="button" onClick={addGroup} disabled={groups.length >= ANIMATION_BONE_GROUPS.length}>
          <Plus size={13} /> Group adjustment
        </button>
        <button type="button" onClick={addBone}>
          <Plus size={13} /> Bone adjustment
        </button>
      </div>
      {groups.map(([group, adj]) => (
        <AdjustmentRow
          key={`g:${group}`}
          label={`group ${group}`}
          adjustment={adj}
          onChange={(next) => updateGroup(group, group, next)}
          onRemove={() => removeGroup(group)}
          header={
            <label>
              Group
              <select
                aria-label={`Adjustment group ${group}`}
                value={group}
                onChange={(e) => updateGroup(group, e.target.value as AnimationBoneGroup, adj)}
              >
                {ANIMATION_BONE_GROUPS.map((g) => (
                  <option key={g} value={g} disabled={g !== group && Boolean(value?.groups?.[g])}>
                    {g}
                  </option>
                ))}
              </select>
            </label>
          }
        />
      ))}
      {bones.map(([bone, adj]) => (
        <AdjustmentRow
          key={`b:${bone}`}
          label={`bone ${bone}`}
          adjustment={adj}
          onChange={(next) => updateBone(bone, bone, next)}
          onRemove={() => removeBone(bone)}
          header={
            <label>
              Bone
              <BoneInput
                value={bone}
                boneNames={boneNames}
                ariaLabel={`Adjustment bone ${bone}`}
                onChange={(next) => {
                  if (next.trim()) updateBone(bone, next.trim(), adj);
                }}
              />
            </label>
          }
        />
      ))}
    </details>
  );
}

/**
 * Creator-facing editor for reusable `animation-profile` documents.
 * Supports semantic IDs, embedded or external bank clips, default fallback,
 * loop, speed, completion behaviour (`return` | `hold`), crossfade,
 * Layer 2 rig calibration, and Layer 3 animation adjustments.
 */
export function AnimationProfileEditor({
  value,
  baseClips,
  banks,
  boneNames = [],
  onChange,
  onSave,
}: {
  value: AnimationProfile;
  baseClips: readonly { name: string; duration: number | null }[];
  banks: readonly AnimationBankOption[];
  boneNames?: readonly string[];
  onChange: (next: AnimationProfile) => void;
  onSave?: (validated: AnimationProfile) => void;
}) {
  const [error, setError] = useState('');

  const clipsForBank = (bankId: string | undefined) => {
    if (!bankId) return baseClips;
    return banks.find((b) => b.id === bankId)?.clips ?? [];
  };

  const updateClip = (index: number, patch: Partial<AnimationProfileClip>) => {
    setError('');
    const prev = value.clips[index];
    const nextClips = value.clips.map((entry, i) => (i === index ? { ...entry, ...patch } : entry));
    const nextDefault =
      prev && patch.id !== undefined && value.default === prev.id ? patch.id : value.default;
    onChange({ ...value, default: nextDefault, clips: nextClips });
  };

  const addClip = () => {
    setError('');
    const firstClip = baseClips[0]?.name ?? banks[0]?.clips[0]?.name ?? 'Idle_Loop';
    const existing = new Set(value.clips.map((c) => c.id));
    let n = value.clips.length + 1;
    while (existing.has(`state_${n}`)) n++;
    const nextId = `state_${n}`;
    onChange({
      ...value,
      clips: [
        ...value.clips,
        {
          id: nextId,
          ...(baseClips.length === 0 && banks[0] ? { bank: banks[0].id } : {}),
          clip: firstClip,
          loop: false,
          speed: 1,
          onComplete: 'return',
          fadeIn: 0.15,
        },
      ],
    });
  };

  const removeClip = (index: number) => {
    setError('');
    const removed = value.clips[index];
    const nextClips = value.clips.filter((_, i) => i !== index);
    const nextDefault = removed && value.default === removed.id ? undefined : value.default;
    onChange({
      ...value,
      ...(nextDefault ? { default: nextDefault } : { default: undefined }),
      clips: nextClips,
    });
  };

  const updateCalibration = (nextCal: AnimationCalibration | undefined) => {
    setError('');
    const cleaned = cleanCalibration(nextCal);
    const next: AnimationProfile = { ...value };
    if (cleaned) next.calibration = cleaned;
    else delete next.calibration;
    onChange(next);
  };

  const updateProfileAdjustments = (nextAdj: AnimationAdjustments | undefined) => {
    setError('');
    const cleaned = cleanAdjustments(nextAdj);
    const next: AnimationProfile = { ...value };
    if (cleaned) next.adjustments = cleaned;
    else delete next.adjustments;
    onChange(next);
  };

  const handleSave = () => {
    try {
      const calibration = cleanCalibration(value.calibration);
      const adjustments = cleanAdjustments(value.adjustments);
      const validated = validateAnimationProfile({
        format: 1,
        ...(value.default ? { default: value.default } : {}),
        ...(calibration ? { calibration } : {}),
        ...(adjustments ? { adjustments } : {}),
        clips: value.clips,
      });
      setError('');
      onSave?.(validated);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

  const boneMapEntries = Object.entries(value.calibration?.boneMap ?? {});
  const restOffsetEntries = Object.entries(value.calibration?.restOffsets ?? {});

  return (
    <div className="animation-profile-editor">
      <div className="row">
        <label>
          Default state
          <select
            aria-label="Default animation state"
            value={value.default ?? ''}
            onChange={(e) =>
              onChange({
                ...value,
                default: e.target.value || undefined,
              })
            }
          >
            <option value="">None</option>
            {value.clips.map((entry, index) => (
              <option key={`${entry.id}:${index}`} value={entry.id}>
                {entry.id}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={addClip}>
          <Plus size={13} /> Add state
        </button>
      </div>

      <details>
        <summary>
          Rig calibration
          {value.calibration ? ' (active)' : ''}
        </summary>
        <div className="row">
          <label>
            Pelvis scale
            <input
              type="number"
              aria-label="Pelvis scale"
              min={0}
              max={3}
              step={0.05}
              value={value.calibration?.pelvisScale ?? 1}
              onChange={(e) => {
                const num = Number(e.target.value);
                if (Number.isFinite(num)) {
                  updateCalibration({ ...value.calibration, pelvisScale: num });
                }
              }}
            />
          </label>
          <label>
            Pelvis Y offset
            <input
              type="number"
              aria-label="Pelvis Y offset"
              min={-2}
              max={2}
              step={0.01}
              value={value.calibration?.pelvisOffset?.y ?? 0}
              onChange={(e) => {
                const num = Number(e.target.value);
                if (Number.isFinite(num)) {
                  updateCalibration({
                    ...value.calibration,
                    pelvisOffset: { ...(value.calibration?.pelvisOffset ?? {}), y: num },
                  });
                }
              }}
            />
          </label>
          <button
            type="button"
            onClick={() => {
              const target = boneNames[0] ?? 'hand_l';
              updateCalibration({
                ...value.calibration,
                boneMap: { ...(value.calibration?.boneMap ?? {}), [`bank_${target}`]: target },
              });
            }}
          >
            <Plus size={13} /> Bone map
          </button>
          <button
            type="button"
            onClick={() => {
              const target = boneNames[0] ?? 'upperarm_l';
              updateCalibration({
                ...value.calibration,
                restOffsets: {
                  ...(value.calibration?.restOffsets ?? {}),
                  [target]: { x: 0, y: 0, z: 0 },
                },
              });
            }}
          >
            <Plus size={13} /> Rest offset
          </button>
        </div>
        {boneMapEntries.map(([from, to], idx) => (
          <div key={`bm:${idx}`} className="row">
            <label>
              Bank bone
              <input
                type="text"
                value={from}
                onChange={(e) => {
                  const nextFrom = e.target.value.trim();
                  if (!nextFrom) return;
                  const nextMap = { ...(value.calibration?.boneMap ?? {}) };
                  delete nextMap[from];
                  nextMap[nextFrom] = to;
                  updateCalibration({ ...value.calibration, boneMap: nextMap });
                }}
              />
            </label>
            <label>
              Target bone
              <BoneInput
                value={to}
                boneNames={boneNames}
                ariaLabel={`Target bone for ${from}`}
                onChange={(nextTo) => {
                  if (!nextTo.trim()) return;
                  updateCalibration({
                    ...value.calibration,
                    boneMap: { ...(value.calibration?.boneMap ?? {}), [from]: nextTo.trim() },
                  });
                }}
              />
            </label>
            <button
              type="button"
              aria-label={`Remove bone map ${from}`}
              onClick={() => {
                const nextMap = { ...(value.calibration?.boneMap ?? {}) };
                delete nextMap[from];
                updateCalibration({ ...value.calibration, boneMap: nextMap });
              }}
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
        {restOffsetEntries.map(([bone, rot], idx) => (
          <div key={`ro:${idx}`} className="row">
            <label>
              Bone
              <BoneInput
                value={bone}
                boneNames={boneNames}
                ariaLabel={`Rest offset bone ${bone}`}
                onChange={(nextBone) => {
                  if (!nextBone.trim()) return;
                  const nextOffsets = { ...(value.calibration?.restOffsets ?? {}) };
                  delete nextOffsets[bone];
                  nextOffsets[nextBone.trim()] = rot;
                  updateCalibration({ ...value.calibration, restOffsets: nextOffsets });
                }}
              />
            </label>
            {(['x', 'y', 'z'] as const).map((axis) => (
              <label key={axis}>
                {axis.toUpperCase()}°
                <input
                  type="number"
                  min={-180}
                  max={180}
                  step={1}
                  value={rot[axis] ?? 0}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    if (!Number.isFinite(num)) return;
                    updateCalibration({
                      ...value.calibration,
                      restOffsets: {
                        ...(value.calibration?.restOffsets ?? {}),
                        [bone]: { ...rot, [axis]: num },
                      },
                    });
                  }}
                />
              </label>
            ))}
            <button
              type="button"
              aria-label={`Remove rest offset ${bone}`}
              onClick={() => {
                const nextOffsets = { ...(value.calibration?.restOffsets ?? {}) };
                delete nextOffsets[bone];
                updateCalibration({ ...value.calibration, restOffsets: nextOffsets });
              }}
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </details>

      <AdjustmentsPanel
        title="Profile adjustments (all clips)"
        value={value.adjustments}
        boneNames={boneNames}
        onChange={updateProfileAdjustments}
      />

      {value.clips.length === 0 && (
        <p className="ai-help">No states mapped yet. Unprofiled glTF models can still play embedded clips directly.</p>
      )}

      {value.clips.map((entry, index) => {
        const bankClips = clipsForBank(entry.bank);
        const clipMissing =
          bankClips.length > 0 && !bankClips.some((c) => c.name === entry.clip);
        return (
          <div key={index} className="animation-profile-row">
            <div className="row">
              <label>
                State ID
                <input
                  type="text"
                  value={entry.id}
                  onChange={(e) => updateClip(index, { id: e.target.value })}
                />
              </label>
              <label>
                Bank
                <select
                  value={entry.bank ?? ''}
                  onChange={(e) => {
                    const bank = e.target.value || undefined;
                    const available = clipsForBank(bank);
                    updateClip(index, {
                      bank,
                      ...(available.length && !available.some((c) => c.name === entry.clip)
                        ? { clip: available[0]!.name }
                        : {}),
                    });
                  }}
                >
                  <option value="">Base model (embedded)</option>
                  {banks.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Clip
                {bankClips.length > 0 ? (
                  <select
                    value={entry.clip}
                    onChange={(e) => updateClip(index, { clip: e.target.value })}
                  >
                    {clipMissing && (
                      <option value={entry.clip}>{entry.clip} (missing)</option>
                    )}
                    {bankClips.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                        {c.duration !== null ? ` (${c.duration.toFixed(2)}s)` : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={entry.clip}
                    onChange={(e) => updateClip(index, { clip: e.target.value })}
                  />
                )}
              </label>
              <button
                type="button"
                aria-label={`Remove ${entry.id}`}
                onClick={() => removeClip(index)}
              >
                <Trash2 size={13} />
              </button>
            </div>
            <div className="row">
              <label style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
                <input
                  type="checkbox"
                  checked={entry.loop === true}
                  onChange={(e) => updateClip(index, { loop: e.target.checked })}
                />{' '}
                Loop
              </label>
              <label>
                Speed
                <input
                  type="number"
                  min={0.05}
                  max={4}
                  step={0.05}
                  value={entry.speed ?? 1}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    if (Number.isFinite(num)) updateClip(index, { speed: num });
                  }}
                />
              </label>
              <label>
                On complete
                <select
                  value={entry.onComplete ?? 'return'}
                  disabled={entry.loop === true}
                  onChange={(e) =>
                    updateClip(index, {
                      onComplete: e.target.value as AnimationCompletionMode,
                    })
                  }
                >
                  <option value="return">Return to default</option>
                  <option value="hold">Hold final pose</option>
                </select>
              </label>
              <label>
                Fade in (s)
                <input
                  type="number"
                  min={0}
                  max={2}
                  step={0.05}
                  value={entry.fadeIn ?? 0.15}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    if (Number.isFinite(num)) updateClip(index, { fadeIn: num });
                  }}
                />
              </label>
            </div>
            <AdjustmentsPanel
              title="Adjustments"
              value={entry.adjustments}
              boneNames={boneNames}
              onChange={(nextAdj) => updateClip(index, { adjustments: nextAdj })}
            />
            {clipMissing && (
              <p className="ai-help model-representation-error" role="alert">
                Clip &quot;{entry.clip}&quot; was not found in the selected bank metadata.
              </p>
            )}
          </div>
        );
      })}

      {error && (
        <p className="ai-help model-representation-error" role="alert">
          {error}
        </p>
      )}
      {onSave && (
        <div className="row">
          <button type="button" onClick={handleSave}>
            Validate &amp; apply profile
          </button>
        </div>
      )}
    </div>
  );
}
