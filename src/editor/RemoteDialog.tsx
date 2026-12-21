import { useEffect, useState } from 'react';
import { Cloud, Play, RefreshCw, Shield, Wrench, X } from 'lucide-react';
import type { WorldSummary } from '../../Server/packages/shared/authoring';
import type { Session } from '../engine/session';
import { downloads, gatewayList, settingsManager } from '../host';
import {
  MaintenanceError,
  account,
  listWorlds,
  requestAuthorRoute,
  worldMaintenance,
  type Gateway,
} from '../multiplayer/client';

export function formatCountdown(endsAt?: number, now = Date.now()): string {
  if (!endsAt) return '';
  const secs = Math.max(0, Math.ceil((endsAt - now) / 1000));
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}m ${s}s`;
}

export function RemoteDialog({
  s,
  open,
  onClose,
}: {
  s: Session;
  open: boolean;
  onClose: () => void;
}) {
  const [gateways, setGateways] = useState<Gateway[]>([]);
  const [gwIndex, setGwIndex] = useState('0');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState(s.remoteAuthor?.token ?? '');
  const [activeGateway, setActiveGateway] = useState<Gateway | undefined>(s.remoteAuthor?.gateway);
  const [realmName, setRealmName] = useState(s.remoteAuthor?.realmName ?? '');
  const [worlds, setWorlds] = useState<WorldSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const [delaySeconds, setDelaySeconds] = useState(30);
  const [reason, setReason] = useState('Scheduled world maintenance');
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setError('');
    setDiagnostics([]);
    if (s.remoteAuthor) {
      setToken(s.remoteAuthor.token);
      setActiveGateway(s.remoteAuthor.gateway);
      setRealmName(s.remoteAuthor.realmName);
    }
    gatewayList()
      .then((list) => {
        setGateways(list);
        const preferred = settingsManager.current.online.defaultGateway.trim().toLowerCase();
        const idx = preferred
          ? list.findIndex(
              (g) => g.name.toLowerCase() === preferred || g.url.toLowerCase() === preferred,
            )
          : 0;
        setGwIndex(String(idx >= 0 ? idx : 0));
      })
      .catch(() => setError('Could not load gateways.json'));
  }, [open, s.remoteAuthor]);

  const refresh = async (gw = activeGateway, tok = token) => {
    if (!gw || !tok) return;
    setBusy(true);
    setError('');
    try {
      const data = await listWorlds(gw.url, tok, settingsManager.current.online.requestTimeoutMs);
      setRealmName(data.realm);
      setWorlds(data.worlds);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (open && activeGateway && token) void refresh(activeGateway, token);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeGateway?.url, token]);

  if (!open) return null;

  const signIn = async (e: React.FormEvent) => {
    e.preventDefault();
    const gw = gateways[Number(gwIndex)];
    if (!gw) return;
    setBusy(true);
    setError('');
    try {
      const auth = await account(
        gw.url,
        'login',
        name,
        password,
        settingsManager.current.online.requestTimeoutMs,
      );
      setActiveGateway(gw);
      setToken(auth.session);
      setPassword('');
    } catch (err) {
      setError(
        err instanceof TypeError
          ? `Cannot reach ${gw.name} at ${gw.url}.`
          : (err as Error).message,
      );
    } finally {
      setBusy(false);
    }
  };

  const openWorld = async (w: WorldSummary) => {
    if (!activeGateway || !token) return;
    setBusy(true);
    setError('');
    setDiagnostics([]);
    try {
      const route = await requestAuthorRoute(
        activeGateway.url,
        token,
        w.id,
        settingsManager.current.online.requestTimeoutMs,
      );
      await s.openRemote(activeGateway, token, route, downloads, realmName || activeGateway.name);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const runMaintenance = async (
    w: WorldSummary,
    op: 'schedule' | 'cancel' | 'enter' | 'online',
  ) => {
    if (!activeGateway || !token) return;
    setBusy(true);
    setError('');
    setDiagnostics([]);
    try {
      const body =
        op === 'schedule'
          ? { op, delaySeconds, reason }
          : op === 'enter'
            ? { op, reason }
            : { op };
      const updated = await worldMaintenance(
        activeGateway.url,
        token,
        w.id,
        body,
        settingsManager.current.online.requestTimeoutMs,
      );
      setWorlds((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      if (s.remoteAuthor?.zoneId === updated.id) {
        s.remoteAuthor.state = updated.state;
        s.remoteAuthor.endsAt = updated.endsAt;
        s.remoteAuthor.reason = updated.reason;
        s.notify();
      }
    } catch (err) {
      setError((err as Error).message);
      if (err instanceof MaintenanceError) setDiagnostics(err.diagnostics);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="remote-backdrop" role="dialog" aria-modal="true" aria-label="Remote Worlds">
      <div className="remote-dialog">
        <div className="title">
          <h2>
            <Cloud /> Remote Worlds {realmName ? `· ${realmName}` : ''}
          </h2>
          <div className="row">
            {token && (
              <button type="button" disabled={busy} onClick={() => void refresh()}>
                <RefreshCw /> Refresh
              </button>
            )}
            <button type="button" aria-label="Close remote worlds" onClick={onClose}>
              <X />
            </button>
          </div>
        </div>

        {!token ? (
          <form className="remote-login" onSubmit={(e) => void signIn(e)}>
            <label>
              Gateway
              <select value={gwIndex} onChange={(e) => setGwIndex(e.target.value)}>
                {gateways.map((g, i) => (
                  <option key={g.url} value={i}>
                    {g.name} ({g.url})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Account
              <input required value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              Password
              <input
                required
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <div className="row">
              <button type="submit" className="primary" disabled={busy || !gateways.length}>
                Sign in &amp; Browse Worlds
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="remote-maint-bar">
              <label>
                Notice (sec)
                <input
                  type="number"
                  min={1}
                  max={86400}
                  value={delaySeconds}
                  onChange={(e) => setDelaySeconds(Number(e.target.value))}
                />
              </label>
              <label>
                Reason
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
              <button
                type="button"
                onClick={() => {
                  setToken('');
                  setActiveGateway(undefined);
                  setWorlds([]);
                }}
              >
                Sign out
              </button>
            </div>

            <div className="remote-world-list">
              {worlds.length === 0 && (
                <p>No worlds visible to your account on this realm.</p>
              )}
              {worlds.map((w) => (
                <div className="remote-world-row" key={w.id}>
                  <div className="remote-world-info">
                    <div className="row">
                      <strong>{w.id}</strong>
                      <span className={`state-pill ${w.state}`}>
                        {w.state === 'closing'
                          ? `Closing ${formatCountdown(w.endsAt, now)}`
                          : w.state}
                      </span>
                      <span className="rev-badge">r{w.revision}</span>
                      {w.space && (
                        <span className="space-badge">
                          <Shield /> Space ({w.space.owner})
                        </span>
                      )}
                    </div>
                    <small>
                      Node: {w.node} · {w.players} players · {w.editors} editors
                      {w.dirty ? ' · unsaved changes' : ''}
                    </small>
                  </div>
                  <div className="row">
                    {w.permissions.maintenance && w.state === 'online' && (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runMaintenance(w, 'schedule')}
                        >
                          Schedule
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runMaintenance(w, 'enter')}
                        >
                          <Wrench /> Maintain
                        </button>
                      </>
                    )}
                    {w.permissions.maintenance && w.state === 'closing' && (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runMaintenance(w, 'cancel')}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void runMaintenance(w, 'enter')}
                        >
                          Enter Now
                        </button>
                      </>
                    )}
                    {w.permissions.publish && w.state === 'maintenance' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void runMaintenance(w, 'online')}
                      >
                        <Play /> Bring Online
                      </button>
                    )}
                    {w.permissions.read && (
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => void openWorld(w)}
                      >
                        Open
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {error && (
          <div className="remote-error" role="alert">
            <strong>{error}</strong>
            {diagnostics.length > 0 && (
              <ul>
                {diagnostics.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
