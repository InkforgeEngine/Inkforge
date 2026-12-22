import { useCallback, useEffect, useState } from 'react';
import { Power, RefreshCw, Save, Send } from 'lucide-react';
import type { AdminGatewayInfo } from '../../../Server/packages/shared/admin';
import type { LogLevel } from '../../../Server/packages/shared/settings';
import { fmtBytes, fmtDuration, type AdminClient } from './client';

export function GatewayTab({ api }: { api: AdminClient }) {
  const [info, setInfo] = useState<AdminGatewayInfo>();
  const [registration, setRegistration] = useState(true);
  const [logLevel, setLogLevel] = useState<LogLevel>('info');
  const [sessionTTL, setSessionTTL] = useState('3600');
  const [ticketTTL, setTicketTTL] = useState('15');
  const [rateLimit, setRateLimit] = useState('30');
  const [hbTimeout, setHbTimeout] = useState('10000');
  const [startTimeout, setStartTimeout] = useState('45000');
  const [shutdownTimeout, setShutdownTimeout] = useState('5000');
  const [broadcast, setBroadcast] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const canManage = api.realm.can('admin.gateway.manage');
  const canBroadcast = api.realm.can('admin.gateway.broadcast');
  const canLifecycle = api.realm.can('admin.gateway.lifecycle');

  const load = useCallback(async () => {
    setError('');
    try {
      const g = await api.gatewayInfo();
      setInfo(g);
      setRegistration(g.registration);
      setLogLevel(g.logLevel);
      setSessionTTL(String(g.settings.sessionTTLSeconds));
      setTicketTTL(String(g.settings.ticketTTLSeconds));
      setRateLimit(String(g.settings.authRateLimitPerMinute));
      setHbTimeout(String(g.settings.nodeHeartbeatTimeoutMs));
      setStartTimeout(String(g.settings.nodeStartTimeoutMs));
      setShutdownTimeout(String(g.settings.shutdownTimeoutMs));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await api.updateGateway({
        registration,
        logLevel,
        gateway: {
          sessionTTLSeconds: Number(sessionTTL),
          ticketTTLSeconds: Number(ticketTTL),
          authRateLimitPerMinute: Number(rateLimit),
          nodeHeartbeatTimeoutMs: Number(hbTimeout),
          nodeStartTimeoutMs: Number(startTimeout),
          shutdownTimeoutMs: Number(shutdownTimeout),
        },
      });
      setInfo(next);
      setNotice('Gateway settings applied live and persisted to configuration.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="adm-toolbar">
        <h3>Gateway Management</h3>
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      {notice && <div className="adm-banner ok">{notice}</div>}

      {info && (
        <>
          <div className="adm-kpi-grid">
            <div className="adm-kpi">
              <small>Realm</small>
              <strong>{info.realm}</strong>
              <span>Protocol v{info.version}</span>
            </div>
            <div className="adm-kpi">
              <small>Endpoint (restart to change)</small>
              <strong>{info.port}</strong>
              <span>{info.host}</span>
            </div>
            <div className="adm-kpi">
              <small>Uptime</small>
              <strong>{fmtDuration(info.uptimeMs)}</strong>
              <span>{info.activeSessions} sessions</span>
            </div>
            <div className="adm-kpi">
              <small>Memory</small>
              <strong>{fmtBytes(info.memoryRssBytes)}</strong>
              <span>Heap {fmtBytes(info.heapUsedBytes)} / {fmtBytes(info.heapTotalBytes)}</span>
            </div>
          </div>

          <div className="adm-split">
            <div className="adm-panel">
              <h4>Live Settings (apply immediately)</h4>
              <div className="adm-form">
                <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={registration}
                    disabled={!canManage}
                    onChange={(e) => setRegistration(e.target.checked)}
                  />
                  Allow new account registration
                </label>
                <div className="adm-form-grid">
                  <div className="adm-field">
                    <label>Log level</label>
                    <select disabled={!canManage} value={logLevel} onChange={(e) => setLogLevel(e.target.value as LogLevel)}>
                      <option value="debug">debug</option>
                      <option value="info">info</option>
                      <option value="warn">warn</option>
                      <option value="error">error</option>
                    </select>
                  </div>
                  <div className="adm-field">
                    <label>Session TTL (s)</label>
                    <input disabled={!canManage} type="number" value={sessionTTL} onChange={(e) => setSessionTTL(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Ticket TTL (s)</label>
                    <input disabled={!canManage} type="number" value={ticketTTL} onChange={(e) => setTicketTTL(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Auth rate limit / min</label>
                    <input disabled={!canManage} type="number" value={rateLimit} onChange={(e) => setRateLimit(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Node heartbeat timeout (ms)</label>
                    <input disabled={!canManage} type="number" value={hbTimeout} onChange={(e) => setHbTimeout(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Node start timeout (ms)</label>
                    <input disabled={!canManage} type="number" value={startTimeout} onChange={(e) => setStartTimeout(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Shutdown timeout (ms)</label>
                    <input disabled={!canManage} type="number" value={shutdownTimeout} onChange={(e) => setShutdownTimeout(e.target.value)} />
                  </div>
                </div>
                {canManage && (
                  <div className="adm-actions">
                    <button type="button" className="adm-btn primary" disabled={busy} onClick={() => void save()}>
                      <Save size={13} /> Save & Apply
                    </button>
                  </div>
                )}
              </div>
              <p style={{ margin: 0, color: '#8fa6b8', fontSize: 11 }}>
                Read-only (requires restart): host <code className="adm-code">{info.host}</code>, port <code className="adm-code">{info.port}</code>, database <code className="adm-code">{info.database}</code>, CORS <code className="adm-code">{info.corsOrigin}</code>.
              </p>
            </div>

            <div className="adm-panel">
              <h4>Announcements & Lifecycle</h4>
              {canBroadcast && (
                <form
                  className="adm-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!broadcast.trim()) return;
                    void (async () => {
                      setBusy(true);
                      setError('');
                      try {
                        const r = await api.broadcast(broadcast.trim());
                        setBroadcast('');
                        setNotice(`Broadcast delivered to ${r.nodes} node(s).`);
                      } catch (err) {
                        setError((err as Error).message);
                      } finally {
                        setBusy(false);
                      }
                    })();
                  }}
                >
                  <div className="adm-field">
                    <label>Realm-wide announcement</label>
                    <textarea rows={3} maxLength={300} value={broadcast} onChange={(e) => setBroadcast(e.target.value)} />
                  </div>
                  <div className="adm-actions">
                    <button type="submit" className="adm-btn primary" disabled={busy || !broadcast.trim()}>
                      <Send size={13} /> Send announcement
                    </button>
                  </div>
                </form>
              )}

              {canLifecycle && (
                <div style={{ marginTop: 'auto', paddingTop: 10, borderTop: '1px solid #ffffff16' }}>
                  <p style={{ margin: '0 0 8px', color: '#fca5a5', fontSize: 11 }}>
                    Shutting down the gateway disconnects all players and stops managed game server nodes after flushing persistent state.
                  </p>
                  <button
                    type="button"
                    className="adm-btn danger"
                    disabled={busy}
                    onClick={() => {
                      if (!confirm('Gracefully shut down the entire gateway and all managed nodes?')) return;
                      void api.shutdownGateway('Administrator initiated realm shutdown').then(
                        () => setNotice('Shutdown initiated.'),
                        (err) => setError((err as Error).message),
                      );
                    }}
                  >
                    <Power size={13} /> Graceful Shutdown
                  </button>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}
