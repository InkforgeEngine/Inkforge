import { useEffect, useState } from 'react';
import { Box, ChevronRight, House, Plus, RefreshCw, Users } from 'lucide-react';
import type { Session } from '../engine/session';
import type { RealmSession } from './client';
import type { PocketAccess } from '../../Server/packages/shared/permissions';
import type { PocketRequest } from '../../Server/packages/gateway/pockets';
import type { Realm } from '../../Server/packages/gateway/realm';
import { ZonePanel } from './ZonePanel';

type Directory = Awaited<ReturnType<Realm['dimensions']>>;
export function Dimensions({
  s,
  realm,
  onDone,
}: {
  s: Session;
  realm: RealmSession;
  onDone: () => void;
}) {
  const [data, set] = useState<Directory>(),
    [busy, wait] = useState(false),
    [error, report] = useState('');
  const [selected, select] = useState(''),
    [name, title] = useState(''),
    [org, group] = useState('');
  const [account, user] = useState(''),
    [rights, grant] = useState<PocketAccess[]>(['visit']);
  const [query, search] = useState('');
  async function request(body: PocketRequest = { op: 'list' }) {
    wait(true);
    report('');
    try {
      const res = await fetch(new URL('/dimensions', realm.gateway.url), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + realm.token, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(realm.timeout),
        body: JSON.stringify(body),
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error);
      set(result);
      if (body.op === 'create') {
        select(
          result.spaces.find((v: { id: string }) => !data?.spaces.some((old) => old.id === v.id))?.id ??
            '',
        );
        title('');
      }
      if (body.op === 'grant') {
        user('');
        grant(['visit']);
      }
    } catch (e) {
      report((e as Error).message);
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    void request();
  }, [realm]);
  const space = data?.spaces.find((p) => p.id === selected),
    template = data?.templates.find((t) => 'new:' + t.id === selected);
  const matches = (name: string) => name.toLowerCase().includes(query.toLowerCase());
  return (
    <section className="pocket-list">
      <div className="zone-heading">
        <h3>{space?.name ?? template?.name ?? 'Dimensions'}</h3>
        {selected && (
          <button
            onClick={() => {
              select('');
              user('');
              grant(['visit']);
              void request();
            }}
          >
            All dimensions
          </button>
        )}
        <button disabled={busy} aria-label="Refresh dimensions" onClick={() => void request()}>
          <RefreshCw size={14} />
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {data && !space && !template && (
        <>
          {data.spaces.length + data.templates.length > 6 && (
            <input
              type="search"
              placeholder="Search dimensions"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          )}
          {[true, false].map((own) => {
            const list = data.spaces.filter(
              (p) => (p.owner === realm.account) === own && matches(p.name),
            );
            const Icon = own ? House : Users;
            return list.length ? (
              <section key={String(own)}>
                <h3>{own ? 'My dimensions' : 'Shared dimensions'}</h3>
                {list.map((p) => (
                  <button className="destination" key={p.id} onClick={() => select(p.id)}>
                    <Icon size={17} />
                    <span>
                      {p.name}
                      <small>
                        {p.template} · {p.state} · {p.rights.join(', ')}
                      </small>
                    </span>
                    <ChevronRight size={16} />
                  </button>
                ))}
              </section>
            ) : null;
          })}
          {!!data.templates.length && (
            <section>
              <h3>Available templates</h3>
              {data.templates
                .filter((t) => matches(t.name))
                .map((t) => (
                  <button
                    className="destination"
                    key={t.id}
                    onClick={() => {
                      select('new:' + t.id);
                      group(data.collectives[0] ?? '');
                    }}
                  >
                    <Box size={17} />
                    <span>
                      {t.name}
                      <small>
                        {t.extent} × {t.extent} · {t.preset} · limit {t.maxOwned}
                      </small>
                    </span>
                    <Plus size={16} />
                  </button>
                ))}
            </section>
          )}
          {!data.templates.length && !data.spaces.length && (
            <p>This account has no shared spaces or available templates.</p>
          )}
        </>
      )}
      {template && (
        <>
          <label>
            Name
            <input value={name} maxLength={64} onChange={(e) => title(e.target.value)} />
          </label>
          {template.collective && (
            <label>
              Collective
              <select value={org} onChange={(e) => group(e.target.value)}>
                {data!.collectives.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
          )}
          <button
            className="confirm"
            disabled={busy || !name.trim()}
            onClick={() => void request({ op: 'create', name, template: template.id, collective: org })}
          >
            Create dimension
          </button>
        </>
      )}
      {space && (
        <>
          <small>
            {space.owner} · {space.extent} m · {space.limits.entities} entities · {space.limits.scale}×
            scale · {space.terrain ? 'terrain editing' : 'fixed terrain'}
            {space.geometry ? ' · dungeon editing' : ''}
          </small>
          <small>{space.id}</small>
          {space.rights.includes('visit') && s.remote && realm.zone !== space.id && (
            <button
              className="confirm"
              disabled={space.state === 'maintenance' || !s.remote.can('server.travel')}
              onClick={() => {
                s.remote!.travel(space.id);
                onDone();
              }}
            >
              Visit {space.name}
            </button>
          )}
          {space.grants && (
            <details>
              <summary>Access · {Object.keys(space.grants).length} collaborators</summary>
              {Object.entries(space.grants).map(([id, r]) => (
                <button
                  key={id}
                  onClick={() => {
                    user(id);
                    grant(r);
                  }}
                >
                  {id} · {r.join(', ')}
                </button>
              ))}
              <label>
                Account
                <input
                  value={account}
                  onChange={(e) => user(e.target.value)}
                  placeholder="Account name"
                />
              </label>
              <div className="zone-actions">
                {(['visit', 'edit', 'publish', 'manage'] as const).map((r) => (
                  <label key={r}>
                    <input
                      type="checkbox"
                      checked={rights.includes(r)}
                      onChange={(e) =>
                        grant(e.target.checked ? [...rights, r] : rights.filter((k) => k !== r))
                      }
                    />
                    {r}
                  </label>
                ))}
              </div>
              <p>Manage grants full control. Clear every box to revoke direct access.</p>
              <button
                disabled={!account.trim() || busy}
                onClick={() =>
                  void request({ op: 'grant', id: space.id, account: account.trim(), rights })
                }
              >
                Save access
              </button>
            </details>
          )}
          {space.rights.some((r) => r !== 'visit') && (
            <ZonePanel
              s={s}
              realm={realm}
              onDone={onDone}
              only={space.id}
              onStatus={({ id, state }) => {
                if (id === space.id && state !== space.state)
                  set(
                    (current) =>
                      current && {
                        ...current,
                        spaces: current.spaces.map((p) => (p.id === id ? { ...p, state } : p)),
                      },
                  );
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
