import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Send, Terminal } from 'lucide-react';
import type { AdminOverviewLite } from '../../../Server/packages/shared/admin';
import { fmtBytes, fmtDuration, fmtTime, type AdminClient } from './client';

export function OverviewTab({
  api,
  onJump,
}: {
  api: AdminClient;
  onJump: (tab: string) => void;
}) {
  const [data, setData] = useState<AdminOverviewLite>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [broadcast, setBroadcast] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      setData(await api.overview());
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);

  const g = data?.gateway;

  async function sendBroadcast(e: React.FormEvent) {
    e.preventDefault();
    if (!broadcast.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const r = await api.broadcast(broadcast.trim());
      setBroadcast('');
      setNotice(`Announcement sent to ${r.nodes} node(s).`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="adm-toolbar">
        <h3>Realm Overview</h3>
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      {notice && <div className="adm-banner ok">{notice}</div>}
      {g && (
        <div className="adm-kpi-grid">
          <div className="adm-kpi">
            <small>Connected Players</small>
            <strong>{g.connectedPlayers}</strong>
            <span>{g.activeSessions} active session(s)</span>
          </div>
          <div className="adm-kpi">
            <small>Registered Accounts</small>
            <strong>{g.totalAccounts}</strong>
            <span>{g.activeBans} banned · reg {g.registration ? 'open' : 'closed'}</span>
          </div>
          <div className="adm-kpi">
            <small>Server Nodes</small>
            <strong>
              {g.nodesOnline} / {g.nodesTotal}
            </strong>
            <span>Gateway uptime {fmtDuration(g.uptimeMs)}</span>
          </div>
          <div className="adm-kpi">
            <small>Worlds & Dimensions</small>
            <strong>
              {g.worldsOnline} / {g.worldsTotal}
            </strong>
            <span>
              Pockets: {g.pocketsLoaded}/{g.pocketsCapacity} ({g.pocketsTotal} total)
            </span>
          </div>
          <div className="adm-kpi">
            <small>Gateway Memory</small>
            <strong>{fmtBytes(g.memoryRssBytes)}</strong>
            <span>Heap {fmtBytes(g.heapUsedBytes)}</span>
          </div>
        </div>
      )}

      {api.realm.can('admin.gateway.broadcast') && (
        <form className="adm-toolbar" onSubmit={(e) => void sendBroadcast(e)}>
          <input
            style={{ flex: 1, minWidth: 220 }}
            placeholder="Send realm-wide announcement via chat…"
            value={broadcast}
            maxLength={300}
            onChange={(e) => setBroadcast(e.target.value)}
          />
          <button type="submit" className="adm-btn primary" disabled={busy || !broadcast.trim()}>
            <Send size={13} /> Broadcast
          </button>
          <button type="button" className="adm-btn" onClick={() => onJump('Console')}>
            <Terminal size={13} /> Console
          </button>
        </form>
      )}

      <div className="adm-split">
        <div className="adm-panel">
          <h4>Server Nodes</h4>
          {data?.servers.length ? (
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Node</th>
                  <th>State</th>
                  <th>Players</th>
                  <th>Pockets</th>
                </tr>
              </thead>
              <tbody>
                {data.servers.map((s) => (
                  <tr key={s.id} className="clickable" onClick={() => onJump('Servers')}>
                    <td>
                      <strong>{s.id}</strong> <small style={{ color: '#8fa6b8' }}>({s.managed ? 'managed' : 'remote'})</small>
                    </td>
                    <td>
                      <span className={`adm-pill ${s.state}`}>{s.state}</span>
                    </td>
                    <td>{s.players}</td>
                    <td>
                      {s.pocketsLoaded}/{s.pocketCapacity}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p style={{ color: '#8fa6b8', margin: 0 }}>No server node telemetry available.</p>
          )}
        </div>

        <div className="adm-panel">
          <h4>Recent Audit Activity</h4>
          {data?.recentAudit.length ? (
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Target</th>
                </tr>
              </thead>
              <tbody>
                {data.recentAudit.map((a) => (
                  <tr key={a.id} className="clickable" onClick={() => onJump('Audit')}>
                    <td>{fmtTime(a.timestamp)}</td>
                    <td>{a.actor}</td>
                    <td>
                      <span className="adm-code">
                        {a.category}.{a.action}
                      </span>
                    </td>
                    <td>{a.target}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p style={{ color: '#8fa6b8', margin: 0 }}>No recent audit entries.</p>
          )}
        </div>
      </div>
    </>
  );
}
