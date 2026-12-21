import { createPortal } from 'react-dom';
import { useRef, useState, useSyncExternalStore } from 'react';
import { Settings2, X } from 'lucide-react';
import { access, downloads, settingsManager } from './host';
import { MiB, type CacheStats } from './resources/cache';
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings, type ShadowMapSize } from './settingManager';

type Tab = 'gameplay' | 'controls' | 'graphics' | 'online';
const TABS: { id: Tab; label: string }[] = [
  { id: 'gameplay', label: 'Gameplay' },
  { id: 'controls', label: 'Controls' },
  { id: 'graphics', label: 'Graphics' },
  { id: 'online', label: 'Online' },
];

export function Settings({ editor = false, onOpen }: { editor?: boolean; onOpen?: () => void }) {
  useSyncExternalStore(settingsManager.subscribe, () => settingsManager.version);
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>('gameplay');
  const [draft, setDraft] = useState<ClientSettings>(() => structuredClone(settingsManager.current));
  const [stats, show] = useState<CacheStats>();
  const [limit, change] = useState('');
  const [error, report] = useState('');
  const [status, setStatus] = useState('');
  const [busy, wait] = useState(false);
  const canEdit = editor || access.can('editor.access');

  async function refreshStats(task: Promise<CacheStats>) {
    wait(true);
    report('');
    try {
      const value = await task;
      show(value);
      change(String(value.limit / MiB));
      return value;
    } catch {
      report('Could not access download storage. Check available disk space.');
      return undefined;
    } finally {
      wait(false);
    }
  }

  async function openDialog() {
    setDraft(structuredClone(settingsManager.current));
    setStatus('');
    report(settingsManager.error);
    onOpen?.();
    dialog.current?.showModal();
    await refreshStats(downloads.stats());
  }

  function updateDraft(fn: (next: ClientSettings) => void) {
    setDraft((prev) => {
      const next = structuredClone(prev);
      fn(next);
      return next;
    });
    setStatus('');
  }

  async function saveAll() {
    wait(true);
    report('');
    setStatus('');
    try {
      const saved = await settingsManager.save(draft);
      setDraft(structuredClone(saved));
      if (stats && stats.limit !== saved.online.cacheLimitMiB * MiB) {
        const value = await downloads.resize(saved.online.cacheLimitMiB * MiB);
        show(value);
        change(String(value.limit / MiB));
      }
      setStatus('Settings saved');
    } catch (e) {
      report(String(e));
    } finally {
      wait(false);
    }
  }

  async function resetAll() {
    wait(true);
    report('');
    setStatus('');
    try {
      const defaults = structuredClone(DEFAULT_CLIENT_SETTINGS);
      const saved = await settingsManager.save(defaults);
      setDraft(structuredClone(saved));
      const value = await downloads.resize(saved.online.cacheLimitMiB * MiB).catch(() => undefined);
      if (value) {
        show(value);
        change(String(value.limit / MiB));
      }
      setStatus('Restored defaults');
    } catch (e) {
      report(String(e));
    } finally {
      wait(false);
    }
  }

  async function applyCacheLimit() {
    const nextMiB = Number(limit);
    const value = await refreshStats(downloads.resize(nextMiB * MiB));
    if (!value) return;
    try {
      const saved = await settingsManager.update((next) => {
        next.online.cacheLimitMiB = value.limit / MiB;
      });
      setDraft(structuredClone(saved));
    } catch (e) {
      report(String(e));
    }
  }

  return (
    <>
      <button
        className={editor ? '' : 'settings-toggle'}
        aria-label="Settings"
        title="Settings"
        onClick={() => void openDialog()}
      >
        <Settings2 size={17} />
        {!editor && 'Settings'}
      </button>
      {createPortal(
        <dialog ref={dialog} className="cache-dialog settings-dialog" aria-label="Settings">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void applyCacheLimit();
            }}
          >
            <div className="settings-header">
              <h2>Settings</h2>
              <button type="button" aria-label="Close settings" onClick={() => dialog.current?.close()}>
                <X size={17} />
              </button>
            </div>

            <div className="settings-tabs" role="tablist" aria-label="Settings categories">
              {TABS.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  id={`settings-tab-${entry.id}`}
                  aria-selected={tab === entry.id}
                  aria-controls={`settings-panel-${entry.id}`}
                  className={tab === entry.id ? 'active' : ''}
                  onClick={() => setTab(entry.id)}
                >
                  {entry.label}
                </button>
              ))}
            </div>

            <section
              role="tabpanel"
              id={`settings-panel-${tab}`}
              aria-labelledby={`settings-tab-${tab}`}
              className="settings-panel"
            >
              {tab === 'gameplay' && (
                <>
                  <label className="settings-check">
                    <span>Enable audio</span>
                    <input
                      type="checkbox"
                      checked={draft.gameplay.audioEnabled}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.gameplay.audioEnabled = e.target.checked;
                        })
                      }
                    />
                  </label>
                  <label className="settings-check">
                    <span>Show HUD hints</span>
                    <input
                      type="checkbox"
                      checked={draft.gameplay.showHudHints}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.gameplay.showHudHints = e.target.checked;
                        })
                      }
                    />
                  </label>
                  {canEdit && (
                    <>
                      <h3>Studio</h3>
                      <label>
                        <span>Undo history limit</span>
                        <input
                          type="number"
                          min={10}
                          max={1000}
                          step={10}
                          value={draft.gameplay.editorUndoLimit}
                          onChange={(e) =>
                            updateDraft((d) => {
                              d.gameplay.editorUndoLimit = Number(e.target.value);
                            })
                          }
                        />
                      </label>
                      <label className="settings-check">
                        <span>Default grid snap</span>
                        <input
                          type="checkbox"
                          checked={draft.gameplay.editorDefaultSnap}
                          onChange={(e) =>
                            updateDraft((d) => {
                              d.gameplay.editorDefaultSnap = e.target.checked;
                            })
                          }
                        />
                      </label>
                    </>
                  )}
                </>
              )}

              {tab === 'controls' && (
                <>
                  <label>
                    <span>Orbit sensitivity</span>
                    <input
                      type="number"
                      min={0.2}
                      max={3}
                      step={0.1}
                      value={draft.controls.orbitSensitivity}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.controls.orbitSensitivity = Number(e.target.value);
                        })
                      }
                    />
                  </label>
                  <label>
                    <span>Zoom sensitivity</span>
                    <input
                      type="number"
                      min={0.2}
                      max={3}
                      step={0.1}
                      value={draft.controls.zoomSensitivity}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.controls.zoomSensitivity = Number(e.target.value);
                        })
                      }
                    />
                  </label>
                  <label className="settings-check">
                    <span>Invert vertical orbit</span>
                    <input
                      type="checkbox"
                      checked={draft.controls.invertY}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.controls.invertY = e.target.checked;
                        })
                      }
                    />
                  </label>
                </>
              )}

              {tab === 'graphics' && (
                <>
                  <label>
                    <span>Pixel ratio cap</span>
                    <input
                      type="number"
                      min={0.5}
                      max={3}
                      step={0.05}
                      value={draft.graphics.pixelRatioCap}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.graphics.pixelRatioCap = Number(e.target.value);
                        })
                      }
                    />
                  </label>
                  <label className="settings-check">
                    <span>Shadows</span>
                    <input
                      type="checkbox"
                      checked={draft.graphics.shadows}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.graphics.shadows = e.target.checked;
                        })
                      }
                    />
                  </label>
                  <label>
                    <span>Shadow map size</span>
                    <select
                      value={draft.graphics.shadowMapSize}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.graphics.shadowMapSize = Number(e.target.value) as ShadowMapSize;
                        })
                      }
                    >
                      <option value={512}>512</option>
                      <option value={1024}>1024</option>
                      <option value={2048}>2048</option>
                      <option value={4096}>4096</option>
                    </select>
                  </label>
                  <label>
                    <span>Max chunk radius</span>
                    <input
                      type="number"
                      min={2}
                      max={16}
                      step={1}
                      value={draft.graphics.maxChunkRadius}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.graphics.maxChunkRadius = Number(e.target.value);
                        })
                      }
                    />
                  </label>
                </>
              )}

              {tab === 'online' && (
                <>
                  <h3>Download cache</h3>
                  <p>
                    Keep remote assets on this device for faster loading. The oldest unused downloads are
                    removed first.
                  </p>
                  {stats && (
                    <>
                      <progress aria-label="Cache usage" max={stats.limit || 1} value={stats.used} />
                      <div>
                        <small>
                          {stats.used < 1024
                            ? stats.used + ' B'
                            : stats.used < MiB
                              ? (stats.used / 1024).toFixed(1) + ' KiB'
                              : (stats.used / MiB).toFixed(2) + ' MiB'}{' '}
                          used · {stats.count} {stats.count === 1 ? 'file' : 'files'}
                        </small>
                        <button
                          type="button"
                          disabled={busy || !stats.count}
                          onClick={() => void refreshStats(downloads.clear())}
                        >
                          Clear cache
                        </button>
                      </div>
                      <label>
                        Limit in MiB{' '}
                        <input
                          type="number"
                          min="0"
                          max="16384"
                          required
                          value={limit}
                          onChange={(e) => change(e.target.value)}
                        />
                      </label>
                      <p>
                        Set to 0 to disable caching. Local projects and installed packs are kept
                        separately.
                      </p>
                      <button
                        type="submit"
                        className="confirm"
                        disabled={busy || String(stats.limit / MiB) === limit}
                      >
                        Apply limit
                      </button>
                    </>
                  )}

                  <h3>Connection</h3>
                  <label>
                    <span>Default gateway</span>
                    <input
                      type="text"
                      placeholder="Name or URL"
                      value={draft.online.defaultGateway}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.online.defaultGateway = e.target.value;
                        })
                      }
                    />
                  </label>
                  <label>
                    <span>Connect timeout (ms)</span>
                    <input
                      type="number"
                      min={5000}
                      max={600000}
                      step={1000}
                      value={draft.online.connectTimeoutMs}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.online.connectTimeoutMs = Number(e.target.value);
                        })
                      }
                    />
                  </label>
                  <label>
                    <span>Request timeout (ms)</span>
                    <input
                      type="number"
                      min={2000}
                      max={120000}
                      step={1000}
                      value={draft.online.requestTimeoutMs}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.online.requestTimeoutMs = Number(e.target.value);
                        })
                      }
                    />
                  </label>
                  <label>
                    <span>Download timeout (ms)</span>
                    <input
                      type="number"
                      min={5000}
                      max={600000}
                      step={1000}
                      value={draft.online.downloadTimeoutMs}
                      onChange={(e) =>
                        updateDraft((d) => {
                          d.online.downloadTimeoutMs = Number(e.target.value);
                        })
                      }
                    />
                  </label>
                </>
              )}
            </section>

            <footer className="settings-footer">
              {settingsManager.path && <small className="settings-path">{settingsManager.path}</small>}
              {status && <small className="settings-status">{status}</small>}
              {error && <p role="alert">{error}</p>}
              <div>
                <button type="button" disabled={busy} onClick={() => void resetAll()}>
                  Reset defaults
                </button>
                <button type="button" className="confirm" disabled={busy} onClick={() => void saveAll()}>
                  Save settings
                </button>
              </div>
            </footer>
          </form>
        </dialog>,
        document.body,
      )}
    </>
  );
}
