import { useEffect, useRef, useState } from 'react';
import * as T from 'three';
import { CharacterVisual } from '../render/characterVisual';
import {
  createModelInstance,
  ModelAssetCache,
  type ModelInstance,
} from '../render/modelCache';
import { parseRepresentationPayload } from '../resources/authoringSchemas';
import type { GatewayContentSession } from '../resources/gatewayContent';
import type { ContentRevisionSummary } from '../../Server/packages/shared/content';

export function formatBytes(value: number) {
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

export function GatewayModelPreview({
  session,
  id,
  revision,
}: {
  session: GatewayContentSession;
  id: string;
  revision?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const instanceRef = useRef<ModelInstance | undefined>(undefined);
  const visualRef = useRef<CharacterVisual | undefined>(undefined);
  const playingRef = useRef(true);
  const stoppedRef = useRef(false);
  const turntableRef = useRef(false);
  const elapsedRef = useRef(0);
  const resetClockRef = useRef(false);
  const [clips, setClips] = useState<Array<{ name: string; duration: number; label?: string }>>([]);
  const [selectedClip, setSelectedClip] = useState('');
  const [playing, setPlaying] = useState(true);
  const [turntable, setTurntable] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [clipDuration, setClipDuration] = useState(0);
  const [warning, setWarning] = useState('');
  const [state, setState] = useState<{
    status: 'loading' | 'ready' | 'error';
    error?: string;
    revision?: ContentRevisionSummary;
  }>({ status: 'loading' });

  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  useEffect(() => {
    turntableRef.current = turntable;
  }, [turntable]);

  useEffect(() => {
    let disposed = false;
    let renderer: T.WebGLRenderer | undefined;
    let cache: ModelAssetCache | undefined;
    let lease: Awaited<ReturnType<ModelAssetCache['acquire']>> | undefined;
    let instance: ModelInstance | undefined;
    let visual: CharacterVisual | undefined;
    let frame = 0;
    let lastTime: number | undefined;
    let uiTick = 0;
    elapsedRef.current = 0;
    stoppedRef.current = false;
    setState({ status: 'loading' });
    setWarning('');
    setClips([]);
    setSelectedClip('');
    setElapsed(0);
    setClipDuration(0);
    setPlaying(true);
    const run = async () => {
      const preview = await session.previewResolver(id, revision);
      if (disposed) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      renderer.setSize(480, 260, false);
      renderer.setClearColor(0x11151d, 1);
      const scene = new T.Scene();
      scene.add(new T.HemisphereLight(0xffffff, 0x3a4352, 2.2));
      const sun = new T.DirectionalLight(0xffffff, 2.5);
      sun.position.set(4, 6, 5);
      scene.add(sun);
      cache = new ModelAssetCache(preview.resources);
      // Wrap an independently owned instance inside a local pivot so cached
      // templates and shared immutable resources are never mutated.
      const pivot = new T.Group();
      let bounds: T.Box3;
      let clipList: Array<{ name: string; duration: number; label?: string }> = [];
      if (preview.revision.kind === 'representation') {
        const text = await (await preview.resources.read(preview.root)).text();
        if (disposed) return;
        const representation = parseRepresentationPayload(text, id);
        visual = new CharacterVisual(cache, (message) => {
          if (!disposed) setWarning(message);
        });
        const result = await visual.setRepresentation(representation);
        if (disposed) return;
        if (result.state !== 'ready') throw Error(result.error ?? 'Could not preview representation');
        visualRef.current = visual;
        pivot.add(visual.root);
        bounds = visual.bounds() ?? new T.Box3();
        if (representation.animationProfile) {
          try {
            const loaded = await cache.loadAnimationProfile(representation.animationProfile);
            clipList = loaded.profile.clips.map((c) => {
              const duration =
                !c.bank || c.bank === representation.base
                  ? visual!.baseAsset?.clips.get(c.clip)?.duration ?? 0
                  : 0;
              return { name: c.id, label: `${c.id} → ${c.clip}`, duration };
            });
          } catch (error) {
            if (!disposed) setWarning(`Animation profile: ${(error as Error).message}`);
          }
        }
        if (!clipList.length) {
          clipList = [...(visual.baseAsset?.clips.values() ?? [])].map((c) => ({
            name: c.name,
            duration: c.duration,
          }));
        }
      } else {
        lease = await cache.acquire(preview.root);
        if (disposed) {
          lease.release();
          return;
        }
        instance = createModelInstance(lease.asset);
        instanceRef.current = instance;
        pivot.add(instance.root);
        bounds = lease.asset.bounds;
        clipList = [...instance.clips.values()].map((c) => ({
          name: c.name,
          duration: c.duration,
        }));
      }
      scene.add(pivot);
      if (bounds.isEmpty()) bounds = new T.Box3(new T.Vector3(-1, 0, -1), new T.Vector3(1, 2, 1));
      const center = bounds.getCenter(new T.Vector3());
      const size = bounds.getSize(new T.Vector3());
      const radius = Math.max(0.5, size.length() * 0.5);
      const camera = new T.PerspectiveCamera(42, 480 / 260, 0.01, Math.max(100, radius * 20));
      camera.position.set(center.x + radius * 1.6, center.y + radius * 0.8, center.z + radius * 2.1);
      camera.lookAt(center);
      if (!disposed && clipList.length > 0) {
        setClips(clipList);
        setSelectedClip(clipList[0]!.name);
        setClipDuration(clipList[0]!.duration);
        if (instance) instance.playClip(clipList[0]!.name, { loop: true });
        else visual?.applyAnimation({ state: clipList[0]!.name, loop: true });
      }
      const tick = (time: number) => {
        if (disposed) return;
        if (resetClockRef.current) {
          resetClockRef.current = false;
          lastTime = time;
          renderer?.render(scene, camera);
          frame = requestAnimationFrame(tick);
          return;
        }
        const dt = lastTime === undefined ? 0 : Math.min(0.1, Math.max(0, (time - lastTime) / 1000));
        lastTime = time;
        if (turntableRef.current) {
          pivot.rotation.y = Math.sin(time / 1800) * 0.35;
        }
        if (playingRef.current && !stoppedRef.current && dt > 0) {
          instance?.update(dt);
          visual?.update(dt);
          elapsedRef.current += dt;
          if (++uiTick % 3 === 0) {
            setElapsed(elapsedRef.current);
          }
        }
        renderer?.render(scene, camera);
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
      if (!disposed) setState({ status: 'ready', revision: preview.revision });
    };
    void run().catch((error) => {
      if (!disposed) setState({ status: 'error', error: (error as Error).message });
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      instanceRef.current = undefined;
      visualRef.current = undefined;
      instance?.dispose();
      visual?.dispose();
      lease?.release();
      cache?.dispose();
      renderer?.dispose();
    };
  }, [session, id, revision]);

  const activeInstance = instanceRef.current;
  const activeVisual = visualRef.current;

  const playClipByName = (name: string) => {
    const info = clips.find((c) => c.name === name);
    elapsedRef.current = 0;
    stoppedRef.current = false;
    resetClockRef.current = true;
    setSelectedClip(name);
    setClipDuration(info?.duration ?? 0);
    setElapsed(0);
    setPlaying(true);
    if (!name) {
      activeInstance?.stopClip();
      activeVisual?.clearAnimation();
      return;
    }
    if (activeInstance) activeInstance.playClip(name, { loop: true });
    else activeVisual?.applyAnimation({ state: name, loop: true, restart: true });
  };

  const togglePlayPause = () => {
    if (stoppedRef.current) {
      playClipByName(selectedClip);
      return;
    }
    setPlaying((p) => !p);
  };

  const stopPreview = () => {
    stoppedRef.current = true;
    elapsedRef.current = 0;
    setPlaying(false);
    setElapsed(0);
    activeInstance?.stopClip();
    activeVisual?.clearAnimation();
  };

  const displayDuration =
    clipDuration > 0 ? clipDuration : activeVisual?.animationDiagnostics.duration ?? 0;

  return (
    <div className="gateway-preview" data-state={state.status}>
      <div className="gateway-preview-head">
        <strong>
          {state.revision ? `${state.revision.revision} · ${state.revision.kind}` : 'Preview'}
        </strong>
        {state.status === 'loading' && <small>Resolving model resources…</small>}
        {state.status === 'ready' && state.revision && (
          <small>
            {formatBytes(state.revision.size)} · {state.revision.dependencies.length} dependencies
          </small>
        )}
      </div>
      {state.status === 'error' && (
        <p className="remote-error" role="alert">
          {state.error}
        </p>
      )}
      {warning && state.status === 'ready' && (
        <p className="ai-help model-representation-warning" role="status">
          {warning}
        </p>
      )}
      <canvas
        style={{ maxWidth: '100%', height: 'auto' }}
        ref={canvasRef}
        width={480}
        height={260}
        aria-label="Gateway model preview"
      />
      {state.status === 'ready' && (
        <div className="row gateway-preview-controls">
          {clips.length > 0 && (
            <>
              <select
                aria-label="Preview clip"
                value={selectedClip}
                onChange={(e) => playClipByName(e.target.value)}
              >
                {clips.map((clip) => (
                  <option key={clip.name} value={clip.name}>
                    {clip.label ?? clip.name}
                    {clip.duration > 0 ? ` (${clip.duration.toFixed(2)}s)` : ''}
                  </option>
                ))}
              </select>
              <button type="button" onClick={togglePlayPause}>
                {playing && !stoppedRef.current ? 'Pause' : 'Play'}
              </button>
              <button type="button" onClick={stopPreview}>
                Stop
              </button>
              <button type="button" onClick={() => playClipByName(selectedClip)}>
                Restart
              </button>
              <small>
                {(() => {
                  if (displayDuration <= 0) return `${elapsed.toFixed(2)}s`;
                  const wrapped = elapsed % displayDuration;
                  const shown = displayDuration - wrapped < 0.005 ? 0 : wrapped;
                  return `${shown.toFixed(2)}s / ${displayDuration.toFixed(2)}s`;
                })()}
              </small>
            </>
          )}
          <label>
            <input
              type="checkbox"
              checked={turntable}
              onChange={(e) => setTurntable(e.target.checked)}
            />{' '}
            Turntable
          </label>
        </div>
      )}
      {state.status === 'ready' && state.revision?.kind === 'model' && (
        <dl className="gateway-preview-meta">
          <div>
            <dt>Format</dt>
            <dd>{state.revision.capabilities?.format ?? 'unknown'}</dd>
          </div>
          <div>
            <dt>Clips / joints</dt>
            <dd>
              {state.revision.capabilities?.gltf?.clips.length ?? 0} /{' '}
              {state.revision.capabilities?.gltf?.capabilities.jointCount ?? 0}
            </dd>
          </div>
          <div>
            <dt>Dependencies</dt>
            <dd>{state.revision.dependencies.map((dep) => dep.id).join(', ') || 'none'}</dd>
          </div>
        </dl>
      )}
    </div>
  );
}
