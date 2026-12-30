import { useEffect, useMemo, useRef, useState } from 'react';
import * as T from 'three';
import { Plus, Trash2, X } from 'lucide-react';
import {
  validateRigCalibration,
  type BoneRotationDegrees,
  type RigCalibration,
} from '../engine/animation/calibration';
import type { Session } from '../engine/session';
import { CharacterVisual } from '../render/characterVisual';
import { ModelAssetCache } from '../render/modelCache';
import { animationBankEntriesFromDescriptors } from './modelPickerData';
import {
  loadRigCalibrationResource,
  saveRigCalibrationResource,
} from './rigCalibrationResources';
import type { ContentVisibility } from '../../Server/packages/shared/content';

function cleanCalibrationForSave(cal: RigCalibration): RigCalibration {
  const out: RigCalibration = { format: 1 };
  if (cal.name?.trim()) out.name = cal.name.trim();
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
  return out;
}

export function RigCalibrationDialog({
  session,
  base,
  existingId,
  onClose,
  onSaved,
}: {
  session: Session;
  base: string;
  existingId?: string;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const visualRef = useRef<CharacterVisual | undefined>(undefined);
  const turntableRef = useRef(false);
  const showSkeletonRef = useRef(true);
  const skeletonHelperRef = useRef<T.SkeletonHelper | undefined>(undefined);

  const [title, setTitle] = useState(
    existingId ? (existingId.split('/').pop() ?? 'Rig calibration') : 'Rig calibration',
  );
  const [calibration, setCalibration] = useState<RigCalibration>({ format: 1 });
  const [visibility, setVisibility] = useState<ContentVisibility>('private');
  const [publish, setPublish] = useState(Boolean(session.gatewayContent?.canPublish()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [previewStatus, setPreviewStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [previewWarning, setPreviewWarning] = useState('');
  const [turntable, setTurntable] = useState(false);
  const [showSkeleton, setShowSkeleton] = useState(true);
  const [boneNames, setBoneNames] = useState<string[]>([]);
  const [testBank, setTestBank] = useState('');
  const [testClip, setTestClip] = useState('');

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    turntableRef.current = turntable;
  }, [turntable]);

  useEffect(() => {
    showSkeletonRef.current = showSkeleton;
    if (skeletonHelperRef.current) skeletonHelperRef.current.visible = showSkeleton;
  }, [showSkeleton]);

  useEffect(() => {
    if (!existingId) return;
    let alive = true;
    void loadRigCalibrationResource(session, existingId)
      .then((loaded) => {
        if (!alive) return;
        setCalibration(loaded);
        if (loaded.name) setTitle(loaded.name);
      })
      .catch((reason: Error) => {
        if (alive) setError(reason.message);
      });
    return () => {
      alive = false;
    };
  }, [session, existingId]);

  const { baseClips, banks } = useMemo(() => {
    const models = session.resources.listAll('model');
    let baseClipsList: Array<{ name: string; duration: number | null }> = [];
    try {
      const desc = session.resources.describe(base);
      baseClipsList = (desc.capabilities?.gltf?.clips ?? [])
        .filter((c): c is { name: string; duration: number | null; channels: number } => Boolean(c.name))
        .map((c) => ({ name: c.name, duration: c.duration }));
    } catch {
      baseClipsList = [];
    }
    const bankOptions = animationBankEntriesFromDescriptors(models).map((b) => ({
      id: b.id,
      label: b.animationOnly ? `${b.label} (bank)` : b.label,
      clips: b.clips,
    }));
    return { baseClips: baseClipsList, banks: bankOptions };
  }, [session, base]);

  const activeClips = useMemo(() => {
    if (!testBank) return baseClips;
    return banks.find((b) => b.id === testBank)?.clips ?? [];
  }, [testBank, baseClips, banks]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !base) return;
    let disposed = false;
    let renderer: T.WebGLRenderer | undefined;
    let cache: ModelAssetCache | undefined;
    let visual: CharacterVisual | undefined;
    let skeletonHelper: T.SkeletonHelper | undefined;
    let frame = 0;
    let lastTime: number | undefined;
    setPreviewStatus('loading');
    setPreviewWarning('');
    const run = async () => {
      renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      renderer.setSize(480, 260, false);
      renderer.setClearColor(0x11151d, 1);
      const scene = new T.Scene();
      scene.add(new T.HemisphereLight(0xffffff, 0x3a4352, 2.2));
      const sun = new T.DirectionalLight(0xffffff, 2.5);
      sun.position.set(4, 6, 5);
      scene.add(sun);
      cache = new ModelAssetCache(session.resources);
      visual = new CharacterVisual(cache, (message) => {
        if (!disposed) setPreviewWarning(message);
      });
      const result = await visual.setRepresentation({ base });
      if (disposed) return;
      if (result.state !== 'ready') {
        throw Error(result.error ?? 'Could not load base model for preview');
      }
      visualRef.current = visual;
      setBoneNames([...(visual.baseInstance?.asset.skeletons[0]?.jointNames ?? [])]);
      const pivot = new T.Group();
      pivot.add(visual.root);
      if (visual.baseInstance?.asset.skeletons.length) {
        skeletonHelper = new T.SkeletonHelper(visual.root);
        skeletonHelper.visible = showSkeletonRef.current;
        skeletonHelperRef.current = skeletonHelper;
        pivot.add(skeletonHelper);
      }
      scene.add(pivot);
      let bounds = visual.bounds() ?? new T.Box3();
      if (bounds.isEmpty()) bounds = new T.Box3(new T.Vector3(-1, 0, -1), new T.Vector3(1, 2, 1));
      const center = bounds.getCenter(new T.Vector3());
      const size = bounds.getSize(new T.Vector3());
      const radius = Math.max(0.5, size.length() * 0.5);
      const camera = new T.PerspectiveCamera(42, 480 / 260, 0.01, Math.max(100, radius * 20));
      const height = Math.max(0.5, size.y);
      const dist = height * 1.25;
      camera.position.set(center.x + dist * 0.55, center.y + height * 0.12, center.z + dist * 0.95);
      camera.lookAt(center);
      const tick = (time: number) => {
        if (disposed) return;
        const dt = lastTime === undefined ? 0 : Math.min(0.1, Math.max(0, (time - lastTime) / 1000));
        lastTime = time;
        if (turntableRef.current) pivot.rotation.y = Math.sin(time / 1800) * 0.35;
        if (dt > 0) visual?.update(dt);
        renderer?.render(scene, camera);
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
      setPreviewStatus('ready');
    };
    void run().catch((reason: Error) => {
      if (!disposed) {
        setPreviewStatus('error');
        setPreviewWarning(reason.message);
      }
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      skeletonHelperRef.current = undefined;
      skeletonHelper?.dispose();
      visualRef.current = undefined;
      visual?.dispose();
      cache?.dispose();
      renderer?.dispose();
    };
  }, [session, base]);

  const calibrationKey = JSON.stringify(calibration);
  useEffect(() => {
    if (previewStatus !== 'ready' || !visualRef.current) return;
    const visual = visualRef.current;
    setPreviewWarning('');
    visual.setInlineRigCalibration(calibration);
    if (testClip) {
      visual.setInlineAnimationProfile({
        format: 1,
        clips: [
          {
            id: 'preview',
            ...(testBank ? { bank: testBank } : {}),
            clip: testClip,
            loop: true,
          },
        ],
      });
      visual.applyAnimation({ state: 'preview', loop: true, fadeIn: 0, restart: true });
    } else {
      visual.clearAnimation();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewStatus, calibrationKey, testBank, testClip]);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const validated = validateRigCalibration(
        cleanCalibrationForSave({ ...calibration, name: title.trim() || undefined }),
      );
      const id = await saveRigCalibrationResource(session, validated, {
        title: title.trim() || 'Rig calibration',
        visibility,
        publish: Boolean(session.gatewayContent && publish),
        ...(existingId ? { existingId } : {}),
      });
      onSaved(id);
      onClose();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const boneMapEntries = Object.entries(calibration.boneMap ?? {});
  const restOffsetEntries = Object.entries(calibration.restOffsets ?? {});

  const renderBoneInput = (
    value: string,
    ariaLabel: string,
    onChange: (next: string) => void,
  ) => {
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
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  };

  return (
    <dialog
      ref={ref}
      className="pal-modal animation-profile-dialog"
      aria-label="Rig calibration editor"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="pal-modal-head">
        <div>
          <h3>{existingId ? 'Edit rig calibration' : 'New rig calibration'}</h3>
          <small>Reusable across characters &amp; animation profiles · Preview base: {base}</small>
        </div>
        <button type="button" onClick={onClose} aria-label="Close rig calibration editor">
          <X size={15} />
        </button>
      </div>
      <div className="pal-modal-body">
        <div className="row">
          <label>
            Title
            <input
              type="text"
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          {session.gatewayContent && (
            <>
              <label>
                Visibility
                <select
                  value={visibility}
                  disabled={busy}
                  onChange={(e) => setVisibility(e.target.value as ContentVisibility)}
                >
                  <option value="private">Private</option>
                  <option value="restricted">Shared with grants</option>
                  <option value="public">Public</option>
                </select>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={publish}
                  disabled={busy || !session.gatewayContent.canPublish()}
                  onChange={(e) => setPublish(e.target.checked)}
                />{' '}
                Publish immediately
              </label>
            </>
          )}
        </div>
        {error && (
          <p className="remote-error" role="alert">
            {error}
          </p>
        )}
        <div className="gateway-preview" data-state={previewStatus}>
          <canvas
            ref={canvasRef}
            width={480}
            height={260}
            style={{ maxWidth: '100%', height: 'auto' }}
            aria-label="Rig calibration preview"
          />
          <div className="row">
            <label>
              Test bank
              <select
                value={testBank}
                onChange={(e) => {
                  const next = e.target.value;
                  setTestBank(next);
                  const available = next
                    ? banks.find((b) => b.id === next)?.clips ?? []
                    : baseClips;
                  setTestClip(available[0]?.name ?? '');
                }}
              >
                <option value="">Base model</option>
                {banks.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Test clip
              <select value={testClip} onChange={(e) => setTestClip(e.target.value)}>
                <option value="">Rest pose</option>
                {activeClips.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
              <input
                type="checkbox"
                checked={showSkeleton}
                disabled={!boneNames.length}
                onChange={(e) => setShowSkeleton(e.target.checked)}
              />{' '}
              Skeleton
            </label>
            <label style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
              <input
                type="checkbox"
                checked={turntable}
                onChange={(e) => setTurntable(e.target.checked)}
              />{' '}
              Turntable
            </label>
          </div>
          {previewWarning && (
            <p className="ai-help model-representation-warning" role="status">
              {previewWarning}
            </p>
          )}
        </div>

        <div className="animation-profile-editor">
          <div className="row">
            <label>
              Pelvis scale
              <input
                type="number"
                aria-label="Calibration pelvis scale"
                min={0}
                max={3}
                step={0.05}
                value={calibration.pelvisScale ?? 1}
                onChange={(e) => {
                  const num = Number(e.target.value);
                  if (Number.isFinite(num)) {
                    setCalibration({ ...calibration, pelvisScale: num });
                  }
                }}
              />
            </label>
            {(['x', 'y', 'z'] as const).map((axis) => (
              <label key={axis}>
                Pelvis {axis.toUpperCase()}
                <input
                  type="number"
                  aria-label={`Calibration pelvis offset ${axis}`}
                  min={-10}
                  max={10}
                  step={0.01}
                  value={calibration.pelvisOffset?.[axis] ?? 0}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    if (Number.isFinite(num)) {
                      setCalibration({
                        ...calibration,
                        pelvisOffset: { ...(calibration.pelvisOffset ?? {}), [axis]: num },
                      });
                    }
                  }}
                />
              </label>
            ))}
          </div>

          <div className="row">
            <button
              type="button"
              onClick={() => {
                const target = boneNames[0] ?? 'hand_l';
                setCalibration({
                  ...calibration,
                  boneMap: { ...(calibration.boneMap ?? {}), [`bank_${target}`]: target },
                });
              }}
            >
              <Plus size={13} /> Bone map
            </button>
            <button
              type="button"
              onClick={() => {
                const target = boneNames[0] ?? 'upperarm_l';
                setCalibration({
                  ...calibration,
                  restOffsets: {
                    ...(calibration.restOffsets ?? {}),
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
                    const nextMap = { ...(calibration.boneMap ?? {}) };
                    delete nextMap[from];
                    nextMap[nextFrom] = to;
                    setCalibration({ ...calibration, boneMap: nextMap });
                  }}
                />
              </label>
              <label>
                Target bone
                {renderBoneInput(to, `Target bone for ${from}`, (nextTo) => {
                  if (!nextTo.trim()) return;
                  setCalibration({
                    ...calibration,
                    boneMap: { ...(calibration.boneMap ?? {}), [from]: nextTo.trim() },
                  });
                })}
              </label>
              <button
                type="button"
                aria-label={`Remove bone map ${from}`}
                onClick={() => {
                  const nextMap = { ...(calibration.boneMap ?? {}) };
                  delete nextMap[from];
                  setCalibration({ ...calibration, boneMap: nextMap });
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
                {renderBoneInput(bone, `Rest offset bone ${bone}`, (nextBone) => {
                  if (!nextBone.trim()) return;
                  const nextOffsets: Record<string, BoneRotationDegrees> = {
                    ...(calibration.restOffsets ?? {}),
                  };
                  delete nextOffsets[bone];
                  nextOffsets[nextBone.trim()] = rot;
                  setCalibration({ ...calibration, restOffsets: nextOffsets });
                })}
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
                      setCalibration({
                        ...calibration,
                        restOffsets: {
                          ...(calibration.restOffsets ?? {}),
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
                  const nextOffsets = { ...(calibration.restOffsets ?? {}) };
                  delete nextOffsets[bone];
                  setCalibration({ ...calibration, restOffsets: nextOffsets });
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}

          <div className="row">
            <button type="button" disabled={busy} onClick={() => void save()}>
              Save rig calibration
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
