import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Settings,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { AdminServerEntry } from '../../../Server/packages/shared/admin';
import type { LogLevel } from '../../../Server/packages/shared/settings';
import { DataTable, type Column } from './DataTable';
import { fmtBytes, fmtDuration, fmtTime, type AdminClient } from './client';

export function ServersTab({
  api,
  onOpenConsole,
}: {
  api: AdminClient;
  onOpenConsole: (target: string) => void;
}) {
  const [servers, setServers] = useState<AdminServerEntry[]>([]);
  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState('all');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<
    | null
    | { kind: 'add' }
    | { kind: 'edit'; node: AdminServerEntry }
    | { kind: 'settings'; node: AdminServerEntry }
    | { kind: 'announce'; node: AdminServerEntry }
  >(null);

  const [fId, setFId] = useState('');
  const [fHost, setFHost] = useState('127.0.0.1');
  const [fPort, setFPort] = useState('7313');
  const [fEndpoint, setFEndpoint] = useState('http://127.0.0.1:7313');
  const [fRemoteEnv, setFRemoteEnv] = useState('');
  const [fAutoRestart, setFAutoRestart] = useState(true);
  const [fCap, setFCap] = useState('0');
  const [fIdle, setFIdle] = useState('90');
  const [fText, setFText] = useState('');
  const [fLogLevel, setFLogLevel] = useState<LogLevel>('info');
  const [fMaxClients, setFMaxClients] = useState('1024');
  const [fVisRadius, setFVisRadius] = useState('120');
  const [fSaveMs, setFSaveMs] = useState('5000');

  const canManage = api.realm.can('admin.servers.manage');
  const canLifecycle = api.realm.can('admin.servers.lifecycle');
  const canAnnounce = api.realm.can('admin.servers.announce');
  const canConsole = api.realm.can('admin.console.read');

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.listServers();
      setServers(res.items);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => clearInterval(timer);
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return servers.filter((s) => {
      if (stateFilter !== 'all' && s.state !== stateFilter) return false;
      if (q && !s.id.toLowerCase().includes(q) && !s.endpoint.toLowerCase().includes(q) && !s.zones.some((z) => z.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });
  }, [servers, search, stateFilter]);

  async function run(fn: () => Promise<void>, okMsg?: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      if (okMsg) setNotice(okMsg);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<AdminServerEntry>[] = [
    {
      key: 'id',
      label: 'Node',
      render: (s) => (
        <div>
          <strong>{s.id}</strong>
          <div style={{ fontSize: 10.5, color: '#8fa6b8' }}>{s.endpoint}</div>
        </div>
      ),
    },
    {
      key: 'state',
      label: 'State',
      width: '105px',
      render: (s) => <span className={`adm-pill ${s.state}`}>{s.state}</span>,
    },
    {
      key: 'mode',
      label: 'Control',
      width: '90px',
      render: (s) => <span className="adm-pill neutral">{s.managed ? 'managed' : 'remote'}</span>,
    },
    {
      key: 'zones',
      label: 'Zones',
      render: (s) => s.hostedZones.join(', ') || s.zones.join(', ') || '—',
    },
    {
      key: 'players',
      label: 'Players',
      width: '68px',
      align: 'right',
      render: (s) => s.players,
    },
    {
      key: 'pockets',
      label: 'Pockets',
      width: '78px',
      align: 'right',
      render: (s) => `${s.pocketsLoaded}/${s.pocketCapacity}`,
    },
    {
      key: 'metrics',
      label: 'Metrics',
      width: '170px',
      render: (s) =>
        s.metrics ? (
          <span style={{ fontSize: 11, color: '#cbd5e1' }}>
            {fmtBytes(s.metrics.memoryRssBytes)} · {s.metrics.tickAvgMs.toFixed(1)}ms avg · {fmtDuration(s.uptimeMs)}
          </span>
        ) : (
          <span style={{ fontSize: 11, color: '#7c93a3' }}>{s.lastHeartbeat ? fmtTime(s.lastHeartbeat) : '—'}</span>
        ),
    },
    {
      key: 'actions',
      label: 'Actions',
      width: '260px',
      render: (s) => (
        <div className="adm-actions">
          {canLifecycle && s.managed && s.state === 'offline' && (
            <button
              type="button"
              className="adm-btn xs primary"
              disabled={busy}
              onClick={() => void run(() => api.serverAction(s.id, 'start').then(() => {}), `Started ${s.id}`)}
            >
              <Play size={11} /> Start
            </button>
          )}
          {canLifecycle && s.managed && (s.state === 'online' || s.state === 'unhealthy') && (
            <button
              type="button"
              className="adm-btn xs"
              disabled={busy}
              onClick={() => {
                if (!confirm(`Restart managed node "${s.id}"?`)) return;
                void run(() => api.serverAction(s.id, 'restart').then(() => {}), `Restarting ${s.id}`);
              }}
            >
              <RotateCw size={11} />
            </button>
          )}
          {canLifecycle && s.state !== 'offline' && (
            <button
              type="button"
              className="adm-btn xs danger"
              disabled={busy}
              title={s.managed ? 'Stop managed node' : 'Request remote graceful shutdown'}
              onClick={() => {
                if (!confirm(`Gracefully stop node "${s.id}"?`)) return;
                void run(() => api.serverAction(s.id, 'stop', { reason: 'Stopped by administrator' }).then(() => {}), `Stopping ${s.id}`);
              }}
            >
              <Square size={11} />
            </button>
          )}
          {canAnnounce && s.state === 'online' && (
            <button
              type="button"
              className="adm-btn xs"
              title="Send node announcement"
              onClick={() => {
                setFText('');
                setModal({ kind: 'announce', node: s });
              }}
            >
              <Send size={11} />
            </button>
          )}
          {canManage && s.state === 'online' && (
            <button
              type="button"
              className="adm-btn xs"
              title="Live runtime settings"
              onClick={() => {
                setFLogLevel(s.metrics?.logLevel ?? 'info');
                setModal({ kind: 'settings', node: s });
              }}
            >
              <Settings size={11} />
            </button>
          )}
          {canManage && (
            <button
              type="button"
              className="adm-btn xs"
              onClick={() => {
                setFHost(s.host);
                setFPort(String(s.port));
                setFEndpoint(s.endpoint);
                setFAutoRestart(s.autoRestart);
                setFCap(String(s.pocketCapacity));
                setFIdle(String(s.pocketIdleSeconds ?? 90));
                setModal({ kind: 'edit', node: s });
              }}
            >
              Edit
            </button>
          )}
          {canConsole && (
            <button
              type="button"
              className="adm-btn xs"
              title="Open node console & logs"
              onClick={() => onOpenConsole(s.id)}
            >
              <Terminal size={11} />
            </button>
          )}
          {canManage && s.state === 'offline' && (
            <button
              type="button"
              className="adm-btn xs danger"
              title="Remove node config"
              onClick={() => {
                if (!confirm(`Remove node configuration "${s.id}"?`)) return;
                void run(() => api.deleteServer(s.id).then(() => {}), `Removed ${s.id}`);
              }}
            >
              <Trash2 size={11} />
            </button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <div className="adm-toolbar">
        <h3>Game Servers ({filtered.length})</h3>
        <input placeholder="Search node, endpoint, zone…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={stateFilter} onChange={(e) => setStateFilter(e.target.value)}>
          <option value="all">All states</option>
          <option value="online">Online</option>
          <option value="offline">Offline</option>
          <option value="starting">Starting</option>
          <option value="unhealthy">Unhealthy</option>
        </select>
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
        {canManage && (
          <button
            type="button"
            className="adm-btn primary"
            onClick={() => {
              setFId('');
              setFHost('127.0.0.1');
              setFPort('7313');
              setFEndpoint('http://127.0.0.1:7313');
              setFRemoteEnv('');
              setFCap('0');
              setFIdle('90');
              setModal({ kind: 'add' });
            }}
          >
            <Plus size={13} /> Add node
          </button>
        )}
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      {notice && <div className="adm-banner ok">{notice}</div>}
      <DataTable
        rows={filtered}
        rowKey={(s) => s.id}
        columns={columns}
        empty="No configured game server nodes."
      />

      {modal && (
        <div className="adm-subdialog-backdrop" onClick={() => setModal(null)}>
          <div className="adm-subdialog" onClick={(e) => e.stopPropagation()}>
            <header>
              <h4>
                {modal.kind === 'add'
                  ? 'Add Server Node'
                  : modal.kind === 'edit'
                    ? `Edit Node — ${modal.node.id}`
                    : modal.kind === 'settings'
                      ? `Live Node Settings — ${modal.node.id}`
                      : `Announce to Node — ${modal.node.id}`}
              </h4>
              <button type="button" className="adm-btn xs" onClick={() => setModal(null)}>
                <X size={12} />
              </button>
            </header>

            {modal.kind === 'add' && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>Node ID</label>
                  <input value={fId} onChange={(e) => setFId(e.target.value)} placeholder="north" />
                </div>
                <div className="adm-form-grid">
                  <div className="adm-field">
                    <label>Host</label>
                    <input value={fHost} onChange={(e) => setFHost(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Port</label>
                    <input type="number" value={fPort} onChange={(e) => setFPort(e.target.value)} />
                  </div>
                </div>
                <div className="adm-field">
                  <label>Advertised endpoint</label>
                  <input value={fEndpoint} onChange={(e) => setFEndpoint(e.target.value)} />
                </div>
                <div className="adm-field">
                  <label>Remote key env var (blank = gateway-managed child)</label>
                  <input value={fRemoteEnv} onChange={(e) => setFRemoteEnv(e.target.value)} placeholder="INK_NORTH_KEY" />
                </div>
                <div className="adm-form-grid">
                  <div className="adm-field">
                    <label>Pocket capacity (0 = disabled)</label>
                    <input type="number" min={0} max={128} value={fCap} onChange={(e) => setFCap(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Pocket idle seconds</label>
                    <input type="number" min={1} value={fIdle} onChange={(e) => setFIdle(e.target.value)} />
                  </div>
                </div>
              </div>
            )}

            {modal.kind === 'edit' && (
              <div className="adm-form">
                <div className="adm-form-grid">
                  <div className="adm-field">
                    <label>Host</label>
                    <input value={fHost} onChange={(e) => setFHost(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Port</label>
                    <input type="number" value={fPort} onChange={(e) => setFPort(e.target.value)} />
                  </div>
                </div>
                <div className="adm-field">
                  <label>Advertised endpoint</label>
                  <input value={fEndpoint} onChange={(e) => setFEndpoint(e.target.value)} />
                </div>
                {modal.node.managed && (
                  <>
                    <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input type="checkbox" checked={fAutoRestart} onChange={(e) => setFAutoRestart(e.target.checked)} />
                      Auto-restart on unexpected exit
                    </label>
                    <div className="adm-form-grid">
                      <div className="adm-field">
                        <label>Pocket capacity (0 = disabled)</label>
                        <input type="number" min={0} max={128} value={fCap} onChange={(e) => setFCap(e.target.value)} />
                      </div>
                      <div className="adm-field">
                        <label>Pocket idle seconds</label>
                        <input type="number" min={1} value={fIdle} onChange={(e) => setFIdle(e.target.value)} />
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {modal.kind === 'settings' && (
              <div className="adm-form">
                <div className="adm-form-grid">
                  <div className="adm-field">
                    <label>Log level</label>
                    <select value={fLogLevel} onChange={(e) => setFLogLevel(e.target.value as LogLevel)}>
                      <option value="debug">debug</option>
                      <option value="info">info</option>
                      <option value="warn">warn</option>
                      <option value="error">error</option>
                    </select>
                  </div>
                  <div className="adm-field">
                    <label>Max clients</label>
                    <input type="number" value={fMaxClients} onChange={(e) => setFMaxClients(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Visibility radius</label>
                    <input type="number" value={fVisRadius} onChange={(e) => setFVisRadius(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Save interval (ms)</label>
                    <input type="number" value={fSaveMs} onChange={(e) => setFSaveMs(e.target.value)} />
                  </div>
                </div>
              </div>
            )}

            {modal.kind === 'announce' && (
              <div className="adm-field">
                <label>Announcement sent to all players on {modal.node.id}</label>
                <textarea rows={3} maxLength={300} value={fText} onChange={(e) => setFText(e.target.value)} />
              </div>
            )}

            <footer>
              <button type="button" className="adm-btn" onClick={() => setModal(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="adm-btn primary"
                disabled={busy}
                onClick={() => {
                  const m = modal;
                  setModal(null);
                  void run(async () => {
                    if (m.kind === 'add') {
                      const cap = Number(fCap) || 0;
                      await api.createServer({
                        id: fId.trim(),
                        host: fHost.trim(),
                        port: Number(fPort),
                        endpoint: fEndpoint.trim(),
                        zones: [],
                        ...(fRemoteEnv.trim() ? { remoteKeyEnv: fRemoteEnv.trim() } : {}),
                        ...(cap > 0 && !fRemoteEnv.trim()
                          ? { pocketHost: { capacity: cap, idleSeconds: Number(fIdle) || 90 } }
                          : {}),
                      });
                    } else if (m.kind === 'edit') {
                      const cap = Number(fCap) || 0;
                      await api.updateServer(m.node.id, {
                        host: fHost.trim(),
                        port: Number(fPort),
                        endpoint: fEndpoint.trim(),
                        ...(m.node.managed
                          ? {
                              autoRestart: fAutoRestart,
                              pocketHost: cap > 0 ? { capacity: cap, idleSeconds: Number(fIdle) || 90 } : null,
                            }
                          : {}),
                      });
                    } else if (m.kind === 'settings') {
                      await api.updateServerSettings(m.node.id, {
                        logLevel: fLogLevel,
                        maxClients: Number(fMaxClients),
                        visibilityRadius: Number(fVisRadius),
                        saveIntervalMs: Number(fSaveMs),
                      });
                    } else if (m.kind === 'announce') {
                      await api.serverAction(m.node.id, 'announce', { text: fText.trim() });
                    }
                  }, 'Updated.');
                }}
              >
                Confirm
              </button>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}
