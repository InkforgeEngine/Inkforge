import { useCallback, useEffect, useMemo, useState } from 'react';
import { Boxes, PencilRuler, Plus, RefreshCw, RotateCw, Trash2, Unplug, X } from 'lucide-react';
import type { AdminPocketTemplate, AdminWorldEntry } from '../../../Server/packages/shared/admin';
import type { Session } from '../../engine/session';
import type { WorldSummary } from '../../../Server/packages/shared/authoring';
import { MaintenanceError, worldMaintenance } from '../client';
import { editZone, formatCountdown } from '../ZonePanel';
import { DataTable, type Column } from './DataTable';
import type { AdminClient } from './client';

export function WorldsTab({
  api,
  s,
  onCloseAll,
}: {
  api: AdminClient;
  s: Session;
  onCloseAll: () => void;
}) {
  const [worlds, setWorlds] = useState<AdminWorldEntry[]>([]);
  const [capacity, setCapacity] = useState({ total: 0, loaded: 0, capacity: 0 });
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState('all');
  const [stateFilter, setStateFilter] = useState('all');
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const [showTemplates, setShowTemplates] = useState(false);
  const [templates, setTemplates] = useState<AdminPocketTemplate[]>([]);
  const [tplId, setTplId] = useState('');
  const [tplName, setTplName] = useState('');
  const [tplPreset, setTplPreset] = useState<'interior' | 'exterior' | 'dungeon'>('interior');
  const [tplExtent, setTplExtent] = useState('32');
  const [tplPerm, setTplPerm] = useState('space.create.cottage');
  const [tplMaxOwned, setTplMaxOwned] = useState('1');
  const [tplEntities, setTplEntities] = useState('250');
  const [tplScale, setTplScale] = useState('4');

  const canPocketsRead = api.realm.can('admin.pockets.read');
  const canPocketsManage = api.realm.can('admin.pockets.manage');

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.listWorlds();
      setWorlds(res.items);
      setCapacity(res.capacity);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  const loadTemplates = useCallback(async () => {
    if (!canPocketsRead) return;
    try {
      const res = await api.listPocketTemplates();
      setTemplates(res.items);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, canPocketsRead]);

  useEffect(() => {
    void load();
    const poll = setInterval(() => void load(), 4000);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return worlds.filter((w) => {
      if (kindFilter !== 'all' && w.kind !== kindFilter) return false;
      if (stateFilter !== 'all' && w.state !== stateFilter) return false;
      if (q && !w.id.toLowerCase().includes(q) && !w.name.toLowerCase().includes(q) && !(w.owner ?? '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [worlds, search, kindFilter, stateFilter]);

  async function run(fn: () => Promise<void>, okMsg?: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      if (okMsg) setNotice(okMsg);
      await load();
    } catch (e) {
      setError(
        e instanceof MaintenanceError
          ? [e.message, ...e.diagnostics].join('\n')
          : (e as Error).message,
      );
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<AdminWorldEntry>[] = [
    {
      key: 'name',
      label: 'World / Dimension',
      render: (w) => (
        <div>
          <strong>{w.name}</strong>
          <div className="adm-code">{w.id}</div>
        </div>
      ),
    },
    {
      key: 'kind',
      label: 'Type',
      width: '88px',
      render: (w) => <span className="adm-pill neutral">{w.kind}</span>,
    },
    {
      key: 'state',
      label: 'State',
      width: '120px',
      render: (w) => (
        <span className={`adm-pill ${w.state}`}>
          {w.state === 'closing' ? `closing ${formatCountdown(w.endsAt, now)}` : w.state}
        </span>
      ),
    },
    {
      key: 'node',
      label: 'Node',
      width: '95px',
      render: (w) => w.node || <span style={{ color: '#7c93a3' }}>unloaded</span>,
    },
    {
      key: 'owner',
      label: 'Owner / Template',
      render: (w) =>
        w.owner ? (
          <span>
            {w.owner} {w.template && <small style={{ color: '#8fa6b8' }}>({w.template})</small>}
          </span>
        ) : (
          <span style={{ color: '#7c93a3' }}>—</span>
        ),
    },
    {
      key: 'players',
      label: 'Stats',
      width: '115px',
      render: (w) => `r${w.revision} · ${w.players}p · ${w.editors}e`,
    },
    {
      key: 'actions',
      label: 'Actions',
      width: '260px',
      render: (w) => (
        <div className="adm-actions">
          {w.state === 'online' && w.permissions.maintenance && (
            <button
              type="button"
              className="adm-btn xs"
              disabled={busy}
              onClick={() => {
                if (!confirm(`Take "${w.id}" offline for maintenance?`)) return;
                void run(async () => {
                  await worldMaintenance(api.realm.gateway.url, api.realm.token, w.id, {
                    op: 'enter',
                    reason: 'Maintenance from admin console',
                  });
                }, `${w.id} entered maintenance.`);
              }}
            >
              Maintenance
            </button>
          )}
          {w.state === 'online' && w.permissions.maintenance && w.permissions.publish && (
            <button
              type="button"
              className="adm-btn xs"
              disabled={busy}
              title="Restart world"
              onClick={() =>
                void run(async () => {
                  await worldMaintenance(api.realm.gateway.url, api.realm.token, w.id, { op: 'restart' });
                }, `Restarted ${w.id}.`)
              }
            >
              <RotateCw size={11} />
            </button>
          )}
          {w.state === 'closing' && w.permissions.maintenance && (
            <button
              type="button"
              className="adm-btn xs"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await worldMaintenance(api.realm.gateway.url, api.realm.token, w.id, { op: 'cancel' });
                }, `Cancelled maintenance for ${w.id}.`)
              }
            >
              Cancel
            </button>
          )}
          {w.state === 'maintenance' && w.permissions.publish && (
            <button
              type="button"
              className="adm-btn xs primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await worldMaintenance(api.realm.gateway.url, api.realm.token, w.id, { op: 'online' });
                }, `${w.id} is online.`)
              }
            >
              Bring online
            </button>
          )}
          {w.state === 'maintenance' && w.permissions.read && s.access.can('editor.access') && (
            <button
              type="button"
              className="adm-btn xs"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await editZone(s, api.realm, w as unknown as WorldSummary);
                  onCloseAll();
                })
              }
            >
              <PencilRuler size={11} /> Studio
            </button>
          )}
          {w.kind === 'pocket' && w.loaded && canPocketsManage && (
            <button
              type="button"
              className="adm-btn xs"
              disabled={busy}
              title="Unload idle pocket dimension"
              onClick={() =>
                void run(async () => {
                  await api.unloadPocket(w.id);
                }, `Unloaded ${w.id}.`)
              }
            >
              <Unplug size={11} />
            </button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <div className="adm-toolbar">
        <h3>
          Worlds & Dimensions ({filtered.length}) · Pockets {capacity.loaded}/{capacity.capacity} loaded ({capacity.total} total)
        </h3>
        <input placeholder="Search id, name, owner…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}>
          <option value="all">All types</option>
          <option value="zone">Zones</option>
          <option value="dimension">Dimensions</option>
          <option value="pocket">Pockets</option>
        </select>
        <select value={stateFilter} onChange={(e) => setStateFilter(e.target.value)}>
          <option value="all">All states</option>
          <option value="online">Online</option>
          <option value="closing">Closing</option>
          <option value="maintenance">Maintenance</option>
        </select>
        {canPocketsRead && (
          <button
            type="button"
            className="adm-btn"
            onClick={() => {
              setShowTemplates(true);
              void loadTemplates();
            }}
          >
            <Boxes size={13} /> Templates
          </button>
        )}
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error && <div className="adm-banner error" style={{ whiteSpace: 'pre-wrap' }}>{error}</div>}
      {notice && <div className="adm-banner ok">{notice}</div>}
      <DataTable rows={filtered} rowKey={(w) => w.id} columns={columns} />

      {showTemplates && (
        <div className="adm-subdialog-backdrop" onClick={() => setShowTemplates(false)}>
          <div className="adm-subdialog wide" onClick={(e) => e.stopPropagation()}>
            <header>
              <h4>Pocket Dimension Templates</h4>
              <button type="button" className="adm-btn xs" onClick={() => setShowTemplates(false)}>
                <X size={12} />
              </button>
            </header>
            <table className="adm-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Name</th>
                  <th>Preset</th>
                  <th>Extent</th>
                  <th>Max Owned</th>
                  <th>Instances</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {templates.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <code className="adm-code">{t.id}</code>
                    </td>
                    <td>{t.name}</td>
                    <td>{t.preset}</td>
                    <td>{t.extent}</td>
                    <td>{t.maxOwned}</td>
                    <td>{t.instanceCount}</td>
                    <td style={{ textAlign: 'right' }}>
                      {canPocketsManage && (
                        <button
                          type="button"
                          className="adm-btn xs danger"
                          disabled={t.instanceCount > 0}
                          onClick={() =>
                            void api
                              .deletePocketTemplate(t.id)
                              .then(() => loadTemplates())
                              .catch((err) => setError((err as Error).message))
                          }
                        >
                          <Trash2 size={11} />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {canPocketsManage && (
              <div className="adm-form" style={{ borderTop: '1px solid #ffffff16', paddingTop: 10 }}>
                <div className="adm-form-grid">
                  <div className="adm-field">
                    <label>Template ID</label>
                    <input value={tplId} onChange={(e) => setTplId(e.target.value)} placeholder="island" />
                  </div>
                  <div className="adm-field">
                    <label>Display Name</label>
                    <input value={tplName} onChange={(e) => setTplName(e.target.value)} placeholder="Private Island" />
                  </div>
                  <div className="adm-field">
                    <label>Preset</label>
                    <select value={tplPreset} onChange={(e) => setTplPreset(e.target.value as 'interior' | 'exterior' | 'dungeon')}>
                      <option value="interior">interior</option>
                      <option value="exterior">exterior</option>
                      <option value="dungeon">dungeon</option>
                    </select>
                  </div>
                  <div className="adm-field">
                    <label>Extent</label>
                    <input type="number" value={tplExtent} onChange={(e) => setTplExtent(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Create permission</label>
                    <input value={tplPerm} onChange={(e) => setTplPerm(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Max owned</label>
                    <input type="number" value={tplMaxOwned} onChange={(e) => setTplMaxOwned(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Entity limit</label>
                    <input type="number" value={tplEntities} onChange={(e) => setTplEntities(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Scale limit</label>
                    <input type="number" value={tplScale} onChange={(e) => setTplScale(e.target.value)} />
                  </div>
                </div>
                <div className="adm-actions">
                  <button
                    type="button"
                    className="adm-btn primary"
                    disabled={!tplId.trim() || !tplName.trim()}
                    onClick={() =>
                      void api
                        .savePocketTemplate(tplId.trim().toLowerCase(), {
                          name: tplName.trim(),
                          preset: tplPreset,
                          extent: Number(tplExtent) || 32,
                          createPermission: tplPerm.trim(),
                          maxOwned: Number(tplMaxOwned) || 1,
                          limits: {
                            entities: Number(tplEntities) || 250,
                            scale: Number(tplScale) || 4,
                            scripts: 0,
                          },
                        })
                        .then(() => {
                          setTplId('');
                          setTplName('');
                          void loadTemplates();
                        })
                        .catch((err) => setError((err as Error).message))
                    }
                  >
                    <Plus size={13} /> Save template
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
