import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, RefreshCw, RotateCw, Power, Clock3, PencilRuler, Server } from 'lucide-react';
import type { MaintenanceRequest, WorldSummary } from '../../Server/packages/shared/authoring';
import type { Session } from '../engine/session';
import { downloads } from '../host';
import { MaintenanceError, requestAuthorRoute, worldMaintenance, type RealmSession } from './client';

export function formatCountdown(endsAt?: number, now = Date.now()) {
  if (!endsAt) return '';
  const secs = Math.max(0, Math.ceil((endsAt - now) / 1000));
  return secs < 60 ? secs + 's' : Math.floor(secs / 60) + 'm ' + (secs % 60) + 's';
}

export async function editZone(s: Session, realm: RealmSession, w: WorldSummary) {
  if (!s.access.can('editor.access')) throw Error('Studio editor access is required.');
  if (w.state !== 'maintenance') throw Error('Studio requires a zone in maintenance.');
  if (!w.permissions.read) throw Error('This account lacks read access to this zone.');
  if (s.remoteAuthor || s.loading || s.dirty)
    throw Error('Finish the current edit or loading operation first.');
  const route = await requestAuthorRoute(realm.gateway.url, realm.token, w.id, realm.timeout);
  if (s.remote) s.leave(undefined, true);
  realm.zone = w.id;
  s.realm = realm;
  await s.openRemote(realm.gateway, realm.token, route, downloads, realm.gateway.name);
}

export function ZonePanel({
  s,
  realm,
  onDone,
  only,
  onStatus,
}: {
  onStatus?: (world: WorldSummary) => void;
  only?: string;
  s: Session;
  realm: RealmSession;
  onDone: () => void;
}) {
  const [worlds, set] = useState<WorldSummary[]>();
  const [selected, select] = useState(s.remoteAuthor?.zoneId ?? realm.zone);
  const [reason, explain] = useState('');
  const [delay, seconds] = useState(30);
  const [now, tick] = useState(Date.now());
  const [error, report] = useState('');
  const [status, say] = useState('');
  const [busy, wait] = useState(false);
  const [confirm, ask] = useState<'restart' | 'enter' | 'schedule'>();
  const request = useRef(0);
  const w = worlds?.find((world) => world.id === selected) ?? worlds?.[0];
  const author = s.remoteAuthor;
  const current = author?.zoneId === w?.id && author;
  const locked = !!current && (s.dirty || current.syncStatus !== 'ready');
  async function refresh() {
    const id = ++request.current;
    try {
      const data = await realm.worlds();
      if (request.current === id) set(only ? data.worlds.filter((w) => w.id === only) : data.worlds);
    } catch (e) {
      if (request.current === id) report((e as Error).message);
    }
  }
  useEffect(() => {
    if (busy) return;
    void refresh();
    const poll = setInterval(refresh, 3000);
    const clock = setInterval(() => tick(Date.now()), 1000);
    return () => {
      request.current++;
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [realm, busy, only]);
  useEffect(() => {
    if (w && w.id === only) onStatus?.(w);
  }, [w, only, onStatus]);
  useLayoutEffect(() => ask(undefined), [w?.id, w?.state]);
  async function run(fn: () => Promise<void>) {
    report('');
    say('');
    wait(true);
    ask(undefined);
    try {
      await fn();
    } catch (e) {
      report([(e as Error).message, ...(e instanceof MaintenanceError ? e.diagnostics : [])].join('\n'));
    } finally {
      wait(false);
    }
  }
  function change(action: MaintenanceRequest) {
    if (!w) return;
    void run(async () => {
      const next = current
        ? await current.maintenance(action)
        : await worldMaintenance(realm.gateway.url, realm.token, w.id, action, realm.timeout);
      set((list) => list?.map((item) => (item.id === next.id ? next : item)));
      say(
        action.op === 'restart'
          ? 'Restarted ' + w.id + '. Players can rejoin.'
          : action.op === 'cancel'
            ? 'Maintenance cancelled.'
            : action.op === 'online'
              ? w.id + ' is online.'
              : action.op === 'schedule'
                ? 'Maintenance scheduled.'
                : w.id + ' is offline for maintenance.',
      );
    });
  }
  const title =
    confirm === 'restart'
      ? 'Restart zone'
      : confirm === 'schedule'
        ? 'Schedule maintenance'
        : 'Take offline';
  return (
    <section className="zone-panel">
      <div className="zone-heading">
        <h3>{only ? 'Maintenance' : 'Zones'}</h3>
        <button
          aria-label="Refresh zones"
          disabled={busy}
          onClick={() => {
            report('');
            void refresh();
          }}
        >
          <RefreshCw size={14} />
          Refresh
        </button>
      </div>
      {!worlds && !error && <p>Loading zones…</p>}
      {worlds && !worlds.length && (
        <p>No zones visible to this account. Ask a realm admin for world access.</p>
      )}
      {w && (
        <div className={only ? '' : 'zone-grid'}>
          <div className="zone-picker" style={only ? { display: 'none' } : undefined}>
            {worlds?.map((item) => (
              <button
                key={item.id}
                aria-pressed={w.id === item.id}
                disabled={busy}
                onClick={() => {
                  select(item.id);
                  report('');
                  say('');
                }}
              >
                <span>
                  <strong>{item.name}</strong>
                  <small className={'zone-state ' + item.state}>
                    {item.state === 'maintenance'
                      ? 'Offline'
                      : item.state === 'closing'
                        ? 'Closing ' + formatCountdown(item.endsAt, now)
                        : 'Online'}
                  </small>
                </span>
                <ChevronRight size={14} />
              </button>
            ))}
          </div>
          <div className="zone-details">
            <div className="zone-heading">
              <strong>{w.name}</strong>
              {realm.zone === w.id && s.remote && <small>Playing here</small>}
            </div>
            <p className="zone-stats">
              <Server size={14} />
              {w.node || 'On demand'} · {w.players} playing · {w.editors} editing ·{' '}
              <span title="Current saved world revision">World revision r{w.revision}</span>
            </p>
            {w.state === 'closing' && (
              <p>
                {w.reason} · {formatCountdown(w.endsAt, now)}
              </p>
            )}
            {w.state === 'maintenance' ? (
              <>
                <p>
                  {w.dirty || locked
                    ? 'Save all pending changes before bringing the zone online.'
                    : w.reason || 'Offline for maintenance.'}
                </p>
                {!w.permissions.read && <p>This account lacks read access to this zone.</p>}
                {w.permissions.read &&
                  !w.permissions.edit &&
                  !w.permissions.resources &&
                  !w.permissions.scripts && (
                    <p>Read-only access: this account can view the zone in Studio but cannot edit it.</p>
                  )}
                {w.permissions.read &&
                  (w.permissions.edit || w.permissions.resources || w.permissions.scripts) &&
                  !w.permissions.save && (
                    <p>Editing is available, but saving changes requires world.save permission.</p>
                  )}
                {w.permissions.read && !w.permissions.publish && (
                  <p>Bringing this zone online requires world publish permission.</p>
                )}
                {w.permissions.read && s.access.can('editor.access') && !author && (
                  <button
                    className="confirm"
                    disabled={busy || s.loading}
                    onClick={() =>
                      void run(async () => {
                        await editZone(s, realm, w);
                        onDone();
                      })
                    }
                  >
                    <PencilRuler size={15} />
                    {s.remote ? 'Leave game & open Studio' : 'Open in Studio'}
                  </button>
                )}
                {current && <button onClick={onDone}>Return to editor</button>}
                {w.permissions.publish && (
                  <button
                    disabled={busy || !!locked || (current ? current.dirty : w.dirty)}
                    onClick={() => change({ op: 'online' })}
                  >
                    <Power size={15} />
                    Bring online
                  </button>
                )}
              </>
            ) : (
              <>
                {w.permissions.maintenance && !confirm && (
                  <>
                    <p>Take this zone offline for editing. Other zones stay open.</p>
                    <div className="zone-actions">
                      <button disabled={busy} onClick={() => ask('enter')}>
                        <Power size={15} />
                        Take offline
                      </button>
                      {w.state === 'online' ? (
                        <button disabled={busy} onClick={() => ask('schedule')}>
                          <Clock3 size={15} />
                          Schedule
                        </button>
                      ) : (
                        <button disabled={busy} onClick={() => change({ op: 'cancel' })}>
                          Cancel maintenance
                        </button>
                      )}
                      {w.state === 'online' && w.permissions.publish && (
                        <button disabled={busy} onClick={() => ask('restart')}>
                          <RotateCw size={15} />
                          Restart zone
                        </button>
                      )}
                    </div>
                  </>
                )}
                {!w.permissions.maintenance && (
                  <p>Only accounts with maintenance permission can take this zone offline.</p>
                )}
                {confirm && (
                  <div className="zone-confirm">
                    <p>
                      {confirm === 'restart'
                        ? 'Save and disconnect players, then reload the saved zone. If validation fails, it stays offline.'
                        : confirm === 'schedule'
                          ? 'Only this zone will go offline when the delay ends. Players will be saved and disconnected at that time.'
                          : 'Only this zone will go offline. Players will be saved and disconnected when maintenance begins.'}
                    </p>
                    {confirm === 'schedule' && (
                      <label>
                        Delay in seconds
                        <input
                          type="number"
                          min={1}
                          max={86400}
                          value={delay}
                          onChange={(e) => seconds(Number(e.target.value))}
                        />
                      </label>
                    )}
                    {confirm !== 'restart' && (
                      <input
                        aria-label="Maintenance reason"
                        placeholder="Reason for players (optional)"
                        maxLength={160}
                        value={reason}
                        onChange={(e) => explain(e.target.value)}
                      />
                    )}
                    <div className="zone-actions">
                      <button
                        className="confirm"
                        disabled={busy || (confirm === 'schedule' && !(delay >= 1 && delay <= 86400))}
                        onClick={() =>
                          change(
                            confirm === 'schedule'
                              ? { op: 'schedule', delaySeconds: delay, reason }
                              : confirm === 'restart'
                                ? { op: 'restart' }
                                : { op: 'enter', reason },
                          )
                        }
                      >
                        {title}
                      </button>
                      <button onClick={() => ask(undefined)}>Cancel</button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {status && (
        <p className="zone-success" role="status">
          {status}
        </p>
      )}
    </section>
  );
}
