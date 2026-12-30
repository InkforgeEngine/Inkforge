import { useEffect, useMemo, useRef, useState } from 'react';
import * as T from 'three';
import { X } from 'lucide-react';
import type { AnimationProfile } from '../engine/animation/profile';
import type { Session } from '../engine/session';
import { CharacterVisual } from '../render/characterVisual';
import { ModelAssetCache } from '../render/modelCache';
import { AnimationProfileEditor, type AnimationBankOption } from './AnimationProfileEditor';
import { animationBankEntriesFromDescriptors } from './modelPickerData';
import {
  loadAnimationProfileResource,
  saveAnimationProfileResource,
} from './animationProfileResources';
import type { ContentVisibility } from '../../Server/packages/shared/content';

export function AnimationProfileDialog({
  session,
  base,
  rigCalibration,
  existingId,
  onClose,
  onSaved,
}: {
  session: Session;
  base: string;
  rigCalibration?: string;
  existingId?: string;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const visualRef = useRef<CharacterVisual | undefined>(undefined);
  const profileRef = useRef<AnimationProfile>({ format: 1, clips: [] });
  const playingRef = useRef(true);
  const stoppedRef = useRef(false);
  const turntableRef = useRef(false);
  const showSkeletonRef = useRef(false);
  const skeletonHelperRef = useRef<T.SkeletonHelper | undefined>(undefined);
  const elapsedRef = useRef(0);

  const [title, setTitle] = useState(
    existingId ? (existingId.split('/').pop() ?? 'Animation profile') : 'Animation profile',
  );
  const [profile, setProfile] = useState<AnimationProfile>({ format: 1, clips: [] });
  const [visibility, setVisibility] = useState<ContentVisibility>('private');
  const [publish, setPublish] = useState(Boolean(session.gatewayContent?.canPublish()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [previewStateId, setPreviewStateId] = useState('');
  const [previewStatus, setPreviewStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [previewWarning, setPreviewWarning] = useState('');
  const [previewDuration, setPreviewDuration] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [turntable, setTurntable] = useState(false);
  const [showSkeleton, setShowSkeleton] = useState(false);
  const [boneNames, setBoneNames] = useState<string[]>([]);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  useEffect(() => {
    turntableRef.current = turntable;
  }, [turntable]);

  useEffect(() => {
    showSkeletonRef.current = showSkeleton;
    if (skeletonHelperRef.current) {
      skeletonHelperRef.current.visible = showSkeleton;
    }
  }, [showSkeleton]);

  useEffect(() => {
    if (!existingId) return;
    let alive = true;
    void loadAnimationProfileResource(session, existingId)
      .then((loaded) => {
        if (!alive) return;
        setProfile(loaded);
        if (loaded.clips.length) {
          setPreviewStateId(loaded.default ?? loaded.clips[0]!.id);
        }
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
      const baseDesc = session.resources.describe(base);
      baseClipsList = (baseDesc.capabilities?.gltf?.clips ?? [])
        .filter(
          (c): c is { name: string; duration: number | null; channels: number } => Boolean(c.name),
        )
        .map((c) => ({ name: c.name, duration: c.duration }));
    } catch {
      baseClipsList = [];
    }
    const bankOptions: AnimationBankOption[] = animationBankEntriesFromDescriptors(models).map(
      (b) => ({
        id: b.id,
        label: b.animationOnly ? `${b.label} (bank)` : b.label,
        clips: b.clips,
      }),
    );
    return { baseClips: baseClipsList, banks: bankOptions };
  }, [session, base]);

  const diagnostics = useMemo(() => {
    const issues: string[] = [];
    const seen = new Set<string>();
    for (const entry of profile.clips) {
      if (!entry.id.trim()) {
        issues.push('One or more entries have an empty state ID.');
        continue;
      }
      if (seen.has(entry.id)) {
        issues.push(`Duplicate state ID "${entry.id}".`);
      }
      seen.add(entry.id);
      if (entry.bank) {
        const bank = banks.find((b) => b.id === entry.bank);
        if (!bank) {
          issues.push(`State "${entry.id}": bank "${entry.bank}" is not mounted.`);
        } else if (bank.clips.length > 0 && !bank.clips.some((c) => c.name === entry.clip)) {
          issues.push(`State "${entry.id}": clip "${entry.clip}" not found in "${bank.label}".`);
        }
      } else if (baseClips.length > 0 && !baseClips.some((c) => c.name === entry.clip)) {
        issues.push(`State "${entry.id}": clip "${entry.clip}" not found on base model.`);
      }
    }
    if (profile.default && !seen.has(profile.default)) {
      issues.push(`Default state "${profile.default}" is not defined.`);
    }
    return issues;
  }, [profile, banks, baseClips]);

  // Isolated preview renderer for the base model + selected profile entry.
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
    let uiTick = 0;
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
      const result = await visual.setRepresentation({
        base,
        ...(rigCalibration ? { rigCalibration } : {}),
      });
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
        if (turntableRef.current) {
          pivot.rotation.y = Math.sin(time / 1800) * 0.35;
        }
        if (playingRef.current && !stoppedRef.current && dt > 0) {
          visual?.update(dt);
          const diag = visual?.animationDiagnostics;
          if (diag && diag.duration && diag.duration > 0) {
            elapsedRef.current = diag.loop
              ? diag.elapsed % diag.duration
              : Math.min(diag.elapsed, diag.duration);
          } else {
            elapsedRef.current = diag ? diag.elapsed : elapsedRef.current + dt;
          }
          if (++uiTick % 3 === 0) setElapsed(elapsedRef.current);
        }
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
  }, [session, base, rigCalibration]);

  const previewEntry = useMemo(
    () =>
      profile.clips.find((c) => c.id === previewStateId) ??
      profile.clips.find((c) => c.id === profile.default) ??
      profile.clips[0],
    [profile, previewStateId],
  );

  const playEntry = (entryId: string) => {
    const entry = profileRef.current.clips.find((c) => c.id === entryId);
    const visual = visualRef.current;
    elapsedRef.current = 0;
    stoppedRef.current = false;
    setElapsed(0);
    setPlaying(true);
    setPreviewWarning('');
    if (!entry || !visual) return;
    setPreviewStateId(entry.id);
    const meta = entry.bank
      ? banks.find((b) => b.id === entry.bank)?.clips.find((c) => c.name === entry.clip)
      : baseClips.find((c) => c.name === entry.clip);
    setPreviewDuration(meta?.duration ?? 0);
    visual.setInlineAnimationProfile(profileRef.current);
    visual.applyAnimation({
      state: entry.id,
      loop: entry.loop === true,
      speed: entry.speed ?? 1,
      hold: entry.onComplete === 'hold',
      fadeIn: entry.fadeIn ?? 0.15,
      restart: true,
    });
  };

  const calibrationKey = JSON.stringify(profile.calibration ?? null);
  const adjustmentsKey = JSON.stringify([profile.adjustments ?? null, previewEntry?.adjustments ?? null]);

  useEffect(() => {
    if (previewStatus !== 'ready' || !previewEntry) return;
    const visual = visualRef.current;
    if (!visual) return;
    setPreviewWarning('');
    elapsedRef.current = 0;
    stoppedRef.current = false;
    setElapsed(0);
    const meta = previewEntry.bank
      ? banks.find((b) => b.id === previewEntry.bank)?.clips.find((c) => c.name === previewEntry.clip)
      : baseClips.find((c) => c.name === previewEntry.clip);
    setPreviewDuration(meta?.duration ?? 0);
    visual.setInlineAnimationProfile(profile);
    visual.applyAnimation({
      state: previewEntry.id,
      loop: previewEntry.loop === true,
      speed: previewEntry.speed ?? 1,
      hold: previewEntry.onComplete === 'hold',
      fadeIn: previewEntry.fadeIn ?? 0.15,
      restart: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewStatus, previewEntry?.id, previewEntry?.bank, previewEntry?.clip, previewEntry?.loop, previewEntry?.speed, previewEntry?.onComplete, calibrationKey, adjustmentsKey]);

  const scrubPreview = (timeSec: number) => {
    if (!previewEntry || !visualRef.current) return;
    const clamped = Math.max(0, previewDuration > 0 ? Math.min(previewDuration, timeSec) : timeSec);
    setPlaying(false);
    stoppedRef.current = false;
    elapsedRef.current = clamped;
    setElapsed(clamped);
    const visual = visualRef.current;
    visual.setInlineAnimationProfile(profileRef.current);
    visual.applyAnimation({
      state: previewEntry.id,
      loop: previewEntry.loop === true,
      speed: previewEntry.speed ?? 1,
      phase: clamped,
      hold: false,
      fadeIn: 0,
      restart: true,
    });
    visual.update(0);
  };

  const stopPreview = () => {
    stoppedRef.current = true;
    elapsedRef.current = 0;
    setPlaying(false);
    setElapsed(0);
    visualRef.current?.clearAnimation();
  };

  const save = async (validated: AnimationProfile) => {
    setBusy(true);
    setError('');
    try {
      const id = await saveAnimationProfileResource(session, validated, {
        title: title.trim() || 'Animation profile',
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

  return (
    <dialog
      ref={ref}
      className="pal-modal animation-profile-dialog"
      aria-label="Animation profile editor"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="pal-modal-head">
        <div>
          <h3>{existingId ? 'Edit animation profile' : 'New animation profile'}</h3>
          <small>Base model: {base}</small>
        </div>
        <button type="button" onClick={onClose} aria-label="Close animation profile editor">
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
            aria-label="Animation profile preview"
          />
          <div className="row">
            <select
              aria-label="Preview animation state"
              value={previewEntry?.id ?? ''}
              disabled={!profile.clips.length}
              onChange={(e) => playEntry(e.target.value)}
            >
              {!profile.clips.length && <option value="">No states</option>}
              {profile.clips.map((entry, idx) => (
                <option key={`${entry.id}:${idx}`} value={entry.id}>
                  {entry.id} → {entry.clip}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!previewEntry || previewStatus !== 'ready'}
              onClick={() => {
                if (stoppedRef.current) playEntry(previewEntry!.id);
                else setPlaying((p) => !p);
              }}
            >
              {playing && !stoppedRef.current ? 'Pause' : 'Play'}
            </button>
            <button
              type="button"
              disabled={!previewEntry || previewStatus !== 'ready'}
              onClick={stopPreview}
            >
              Stop
            </button>
            <button
              type="button"
              disabled={!previewEntry || previewStatus !== 'ready'}
              onClick={() => playEntry(previewEntry!.id)}
            >
              Restart
            </button>
            <label style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
              <input
                type="checkbox"
                checked={turntable}
                onChange={(e) => setTurntable(e.target.checked)}
              />{' '}
              Turntable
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
            <small>
              {elapsed.toFixed(2)}s{previewDuration > 0 ? ` / ${previewDuration.toFixed(2)}s` : ''}
            </small>
          </div>
          {previewDuration > 0 && (
            <div className="row">
              <input
                type="range"
                aria-label="Scrub animation timeline"
                min={0}
                max={previewDuration}
                step={0.01}
                disabled={!previewEntry || previewStatus !== 'ready'}
                value={Math.min(elapsed, previewDuration)}
                style={{ width: '100%' }}
                onChange={(e) => scrubPreview(Number(e.target.value))}
              />
            </div>
          )}
          {previewWarning && (
            <p className="ai-help model-representation-warning" role="status">
              {previewWarning}
            </p>
          )}
        </div>
        {diagnostics.length > 0 && (
          <ul className="ai-help model-representation-warning" role="status">
            {diagnostics.map((issue, idx) => (
              <li key={idx}>{issue}</li>
            ))}
          </ul>
        )}
        <AnimationProfileEditor
          value={profile}
          baseClips={baseClips}
          banks={banks}
          boneNames={boneNames}
          onChange={setProfile}
          onSave={(validated) => void save(validated)}
        />
      </div>
    </dialog>
  );
}
