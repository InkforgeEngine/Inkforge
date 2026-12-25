import { useEffect, useRef, useState } from 'react';
import * as T from 'three';
import { Eye, LogOut, RefreshCw, Upload, X } from 'lucide-react';
import type { Session } from '../engine/session';
import { RealmLogin } from '../multiplayer/RealmLogin';
import type { RealmSession } from '../multiplayer/client';
import { settingsManager } from '../host';
import { ModelAssetCache } from '../render/modelCache';
import { GatewayContentSession } from '../resources/gatewayContent';
import type {
  ContentResourceDetail,
  ContentResourceSummary,
  ContentRevisionSummary,
} from '../../Server/packages/shared/content';

function formatBytes(value: number) {
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function latestRevision(detail: ContentResourceDetail, state: 'draft' | 'published'): ContentRevisionSummary | undefined {
  const revision = state === 'published' ? detail.publishedRevision : detail.draftRevision;
  if (revision) return detail.revisions.find((entry) => entry.revision === revision);
  const matches = detail.revisions.filter((entry) => entry.state === state);
  return matches[matches.length - 1];
}

function GatewayModelPreview({
  session,
  id,
  revision,
}: {
  session: GatewayContentSession;
  id: string;
  revision?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<{
    status: 'loading' | 'ready' | 'error';
    error?: string;
    revision?: ContentRevisionSummary;
  }>({ status: 'loading' });

  useEffect(() => {
    let disposed = false;
    let renderer: T.WebGLRenderer | undefined;
    let cache: ModelAssetCache | undefined;
    let frame = 0;
    setState({ status: 'loading' });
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
      const lease = await cache.acquire(preview.root);
      if (disposed) {
        lease.release();
        cache.dispose();
        return;
      }
      const model = lease.asset.template;
      scene.add(model);
      const bounds = lease.asset.bounds.isEmpty() ? new T.Box3(new T.Vector3(-1, 0, -1), new T.Vector3(1, 2, 1)) : lease.asset.bounds;
      const center = bounds.getCenter(new T.Vector3());
      const size = bounds.getSize(new T.Vector3());
      const radius = Math.max(0.5, size.length() * 0.5);
      const camera = new T.PerspectiveCamera(42, 480 / 260, 0.01, Math.max(100, radius * 20));
      camera.position.set(center.x + radius * 1.6, center.y + radius * 0.8, center.z + radius * 2.1);
      camera.lookAt(center);
      const spin = (time: number) => {
        if (disposed) return;
        model.rotation.y = Math.sin(time / 1800) * 0.35;
        renderer?.render(scene, camera);
        frame = requestAnimationFrame(spin);
      };
      frame = requestAnimationFrame(spin);
      if (!disposed) setState({ status: 'ready', revision: preview.revision });
    };
    void run().catch((error) => {
      if (!disposed) setState({ status: 'error', error: (error as Error).message });
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      cache?.dispose();
      renderer?.dispose();
    };
  }, [session, id, revision]);

  return (
    <div className="gateway-preview">
      <div className="gateway-preview-head">
        <strong>{state.revision ? `${state.revision.revision} · ${state.revision.kind}` : 'Preview'}</strong>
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
      <canvas ref={canvasRef} width={480} height={260} aria-label="Gateway model preview" />
      {state.status === 'ready' && state.revision && (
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

export function GatewayContentModal({
  s,
  open,
  onClose,
}: {
  s: Session;
  open: boolean;
  onClose: () => void;
}) {
  const [session, setSession] = useState<GatewayContentSession>();
  const [items, setItems] = useState<ContentResourceSummary[]>([]);
  const [selected, setSelected] = useState<ContentResourceDetail>();
  const [preview, setPreview] = useState<{ id: string; revision?: string }>();
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'restricted' | 'private'>('public');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refreshList = async (active: GatewayContentSession) => {
    const list = await active.list({ includeDrafts: true });
    setItems(list.resources);
    setSelected((current) => {
      if (current) {
        const found = list.resources.find((item) => item.id === current.id);
        if (found) return current;
      }
      return undefined;
    });
  };

  useEffect(() => {
    if (!open) return;
    setError('');
    const existing = s.gatewayContent;
    if (existing) {
      setSession(existing);
      void refreshList(existing).catch((err) => setError((err as Error).message));
    }
    // Re-open uses the persistent session unless the user signed out.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const connect = async (realm: RealmSession) => {
    setBusy(true);
    setError('');
    try {
      const connection = new GatewayContentSession(
        realm.gateway,
        {
          session: realm.token,
          account: realm.account,
          expiresAt: realm.expiresAt,
          roles: realm.capabilities.roles,
          effective: realm.capabilities.effective,
        },
        settingsManager.current.online.requestTimeoutMs,
        s.resources,
        () => s.resources.catalog('engine:content')?.revision,
        (reason) => {
          if (s.gatewayContent !== connection) return;
          s.gatewayContent = undefined;
          setSession(undefined);
          setItems([]);
          setSelected(undefined);
          setPreview(undefined);
          setError(reason);
          s.toast(reason);
          s.notify();
        },
      );
      await connection.list({ includeDrafts: true });
      await connection.refreshCatalog();
      s.gatewayContent = connection;
      setSession(connection);
      await refreshList(connection);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = () => {
    session?.dispose();
    s.gatewayContent = undefined;
    setSession(undefined);
    setItems([]);
    setSelected(undefined);
    setPreview(undefined);
    setFiles([]);
    s.notify();
  };

  const selectItem = async (active: GatewayContentSession, id: string) => {
    setError('');
    setBusy(true);
    try {
      const detail = await active.detail(id);
      setSelected(detail);
      setPreview(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const refreshSelected = async (active: GatewayContentSession, id: string) => {
    const detail = await active.detail(id);
    setSelected(detail);
    await refreshList(active);
  };

  const importModel = async (publish: boolean) => {
    if (!session || !files.length) return;
    setBusy(true);
    setError('');
    try {
      const detail = await session.importModel(files, {
        publish,
        title: title.trim() || undefined,
        description: description.trim() || undefined,
        visibility,
      });
      await refreshList(session);
      setSelected(detail);
      setPreview(detail.kind === 'model' ? { id: detail.id } : undefined);
      setTitle('');
      setDescription('');
      setFiles([]);
      s.toast(
        `${publish ? 'Published' : 'Saved draft'} ${detail.id} (${detail.publishedRevision ? 'r' + detail.publishedRevision : 'draft'})`,
      );
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const publishDraft = async () => {
    if (!session || !selected) return;
    const draft = latestRevision(selected, 'draft');
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const detail = await session.publish(selected.id, draft.revision);
      await refreshList(session);
      setSelected(detail);
      s.toast(`Published ${detail.id} r${draft.revision}`);
      s.notify();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const draft = selected ? latestRevision(selected, 'draft') : undefined;
  const currentPublished = selected ? latestRevision(selected, 'published') : undefined;

  return (
    <div
      className="pal-modal-backdrop"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pal-modal gateway-content-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Gateway content"
      >
        <div className="pal-modal-head">
          <div>
            <h3>Gateway content</h3>
            <small>
              {session
                ? `${session.gateway.name || session.gateway.url} · ${session.account} · namespace ${session.namespace} · ${formatBytes(session.quota.usedBytes)} / ${formatBytes(session.quota.limitBytes)}`
                : 'Connect Studio to a gateway to import, publish, discover and preview shared resources'}
            </small>
          </div>
          <button type="button" onClick={onClose} aria-label="Close gateway content">
            <X size={15} />
          </button>
        </div>

        <div className="pal-modal-body gateway-content-body">
          {error && (
            <div className="remote-error" role="alert">
              <strong>{error}</strong>
            </div>
          )}

          {!session ? (
            <div className="gateway-login">
              <RealmLogin onLogin={async (realm) => connect(realm)} />
            </div>
          ) : (
            <>
              <section className="pal-section gateway-import">
                <h4>Import a model into the gateway</h4>
                <p className="field-hint">
                  Select one .gltf or .glb file and any companion buffers/images. Files become
                  gateway-hosted resources; nothing is copied into the current zone.
                </p>
                <div className="row gateway-import-row">
                  <label className="gateway-file-label">
                    <Upload size={13} />
                    <span>{files.length ? files.map((file) => file.name).join(', ') : 'Choose model files'}</span>
                    <input
                      type="file"
                      multiple
                      accept=".gltf,.glb,.bin,.png,.jpg,.jpeg,.webp"
                      disabled={busy}
                      onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
                    />
                  </label>
                  <label>
                    Visibility
                    <select
                      value={visibility}
                      disabled={busy}
                      onChange={(e) => setVisibility(e.target.value as typeof visibility)}
                    >
                      <option value="public">Public</option>
                      <option value="restricted">Restricted</option>
                      <option value="private">Private</option>
                    </select>
                  </label>
                </div>
                <div className="row gateway-import-row">
                  <label>
                    Title
                    <input
                      type="text"
                      value={title}
                      placeholder="Optional display title"
                      disabled={busy}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                  </label>
                  <label>
                    Description
                    <input
                      type="text"
                      value={description}
                      placeholder="Optional description"
                      disabled={busy}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </label>
                </div>
                <div className="row gateway-import-actions">
                  <button
                    type="button"
                    disabled={busy || !files.length || !session.canAuthor()}
                    onClick={() => void importModel(false)}
                  >
                    Save draft
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={
                      busy || !files.length || !session.canAuthor() || !session.canPublish()
                    }
                    onClick={() => void importModel(true)}
                  >
                    Publish model
                  </button>
                  {!session.canAuthor() && (
                    <small>This account lacks content authoring permission.</small>
                  )}
                </div>
              </section>

              <div className="gateway-content-split">
                <section className="pal-section gateway-content-list">
                  <div className="row gateway-list-head">
                    <h4>Available content ({items.length})</h4>
                    <button
                      type="button"
                      title="Refresh catalog"
                      disabled={busy}
                      onClick={() =>
                        void (async () => {
                          setBusy(true);
                          setError('');
                          try {
                            await session.refreshCatalog();
                            await refreshList(session);
                            s.notify();
                          } catch (err) {
                            setError((err as Error).message);
                          } finally {
                            setBusy(false);
                          }
                        })()
                      }
                    >
                      <RefreshCw size={12} /> Refresh
                    </button>
                  </div>
                  {items.length ? (
                    items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={'gateway-resource' + (selected?.id === item.id ? ' chosen' : '')}
                        disabled={busy}
                        onClick={() => void selectItem(session, item.id)}
                      >
                        <strong>{item.title || item.id}</strong>
                        <small>
                          {item.id} · {item.kind} · {item.owner.kind}:{item.owner.id} ·{' '}
                          {item.publishedRevision
                            ? `published r${item.publishedRevision}`
                            : 'draft'}
                          {item.draftRevision ? ` · draft r${item.draftRevision}` : ''}
                        </small>
                      </button>
                    ))
                  ) : (
                    <p className="pal-empty">
                      No gateway resources match this account yet. Import a model or refresh the
                      catalog.
                    </p>
                  )}
                </section>

                <section className="pal-section gateway-content-detail">
                  {selected ? (
                    <>
                      <div className="row gateway-detail-head">
                        <div>
                          <h4>{selected.title || selected.id}</h4>
                          <small>
                            {selected.id} · {selected.kind} · owned by {selected.owner.kind}:
                            {selected.owner.id} · {selected.visibility}
                          </small>
                        </div>
                      </div>
                      {selected.description && <p>{selected.description}</p>}
                      <dl className="gateway-detail-meta">
                        <div>
                          <dt>Published</dt>
                          <dd>
                            {currentPublished
                              ? `r${currentPublished.revision} · ${formatBytes(currentPublished.size)}`
                              : 'none'}
                          </dd>
                        </div>
                        <div>
                          <dt>Draft</dt>
                          <dd>{draft ? `r${draft.revision} · ${formatBytes(draft.size)}` : 'none'}</dd>
                        </div>
                        <div>
                          <dt>Dependencies</dt>
                          <dd>
                            {(draft ?? currentPublished)?.dependencies
                              .map((dep) => `${dep.id}@${dep.revision}`)
                              .join(', ') || 'none'}
                          </dd>
                        </div>
                      </dl>
                      <div className="row gateway-detail-actions">
                        {selected.kind === 'model' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              setPreview({
                                id: selected.id,
                                revision: (draft ?? currentPublished)?.revision,
                              })
                            }
                          >
                            <Eye size={13} /> Preview
                          </button>
                        )}
                        {draft && session.canPublish() && (
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() => void publishDraft()}
                          >
                            Publish draft r{draft.revision}
                          </button>
                        )}
                      </div>
                      {preview && (
                        <GatewayModelPreview
                          session={session}
                          id={preview.id}
                          revision={preview.revision}
                        />
                      )}
                    </>
                  ) : (
                    <p className="pal-empty">Select a resource to inspect and preview it.</p>
                  )}
                </section>
              </div>
            </>
          )}
        </div>

        <div className="pal-modal-foot">
          {session && (
            <button type="button" onClick={disconnect}>
              <LogOut size={13} /> Sign out
            </button>
          )}
          <button type="button" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
