import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  validateAnimationProfile,
  type AnimationCompletionMode,
  type AnimationProfile,
  type AnimationProfileClip,
} from '../engine/animation/profile';
import type { ResourceGltfMetadata } from '../resources/catalog';

export interface AnimationBankOption {
  readonly id: string;
  readonly label: string;
  readonly clips: readonly { name: string; duration: number | null }[];
  readonly metadata?: ResourceGltfMetadata;
}

/**
 * Compact creator-facing editor for reusable `animation-profile` documents.
 * Supports semantic IDs, embedded or external bank clips, default fallback,
 * loop, speed, completion behaviour (`return` | `hold`), and crossfade.
 *
 * Intentionally single-layer (no layer/bone-mask controls or graph editor in C4).
 */
export function AnimationProfileEditor({
  value,
  baseClips,
  banks,
  onChange,
  onSave,
}: {
  value: AnimationProfile;
  baseClips: readonly { name: string; duration: number | null }[];
  banks: readonly AnimationBankOption[];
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

  const handleSave = () => {
    try {
      const validated = validateAnimationProfile({
        format: 1,
        ...(value.default ? { default: value.default } : {}),
        clips: value.clips,
      });
      setError('');
      onSave?.(validated);
    } catch (reason) {
      setError((reason as Error).message);
    }
  };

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
              <label>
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
