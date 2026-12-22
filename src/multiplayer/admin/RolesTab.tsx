import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { Access, Permissions } from '../../../Server/packages/shared/permissions';
import type { AdminClient } from './client';

export function RolesTab({ api }: { api: AdminClient }) {
  const [roles, setRoles] = useState<Record<string, Permissions>>({});
  const [selectedRole, setSelectedRole] = useState('player');
  const [filter, setFilter] = useState('');
  const [newRole, setNewRole] = useState('');
  const [newKey, setNewKey] = useState('');
  const [lookupAccount, setLookupAccount] = useState('');
  const [inspected, setInspected] = useState<Access>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const canWrite = api.realm.can('admin.access.manage');
  const canInspect = api.realm.can('gm.inspect');

  const load = useCallback(async () => {
    setError('');
    try {
      const r = (await api.realm.manage({ op: 'roles' })) as Record<string, Permissions>;
      setRoles(r);
      if (!Object.hasOwn(r, selectedRole)) setSelectedRole(Object.keys(r)[0] ?? 'player');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, selectedRole]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(fn: () => Promise<void>, okMsg?: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      if (okMsg) setNotice(okMsg);
      await load();
      if (lookupAccount.trim() && canInspect && inspected) {
        setInspected((await api.realm.manage({ op: 'inspect', account: lookupAccount.trim().toLowerCase() })) as Access);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const activeRules = roles[selectedRole] ?? {};
  const visibleEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return Object.entries(activeRules)
      .filter(([k]) => !q || k.toLowerCase().includes(q))
      .sort(([a], [b]) => a.localeCompare(b));
  }, [activeRules, filter]);

  return (
    <>
      <div className="adm-toolbar">
        <h3>Roles & Permissions</h3>
        <input placeholder="Filter permission keys…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      {notice && <div className="adm-banner ok">{notice}</div>}

      <div className="adm-split" style={{ gridTemplateColumns: '240px 1fr 310px' }}>
        <div className="adm-panel">
          <h4>Roles</h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            {Object.keys(roles)
              .sort()
              .map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`adm-btn ${selectedRole === r ? 'primary' : ''}`}
                  style={{ justifyContent: 'space-between' }}
                  onClick={() => setSelectedRole(r)}
                >
                  <span>{r}</span>
                  <small>{Object.keys(roles[r]).length}</small>
                </button>
              ))}
          </div>
          {canWrite && (
            <div className="adm-form" style={{ marginTop: 'auto', paddingTop: 8, borderTop: '1px solid #ffffff16' }}>
              <input
                placeholder="New role name…"
                value={newRole}
                maxLength={64}
                onChange={(e) => setNewRole(e.target.value.trim().toLowerCase())}
              />
              <button
                type="button"
                className="adm-btn"
                disabled={busy || !newRole || Object.hasOwn(roles, newRole)}
                onClick={() =>
                  void run(async () => {
                    await api.realm.manage({ op: 'createRole', role: newRole });
                    setSelectedRole(newRole);
                    setNewRole('');
                  }, `Created role "${newRole}"`)
                }
              >
                <Plus size={13} /> Create role
              </button>
            </div>
          )}
        </div>

        <div className="adm-panel">
          <div className="adm-toolbar">
            <h4>{selectedRole} rules</h4>
            {canWrite && selectedRole !== 'player' && (
              <button
                type="button"
                className="adm-btn xs danger"
                style={{ marginLeft: 'auto' }}
                onClick={() => {
                  if (!confirm(`Delete role "${selectedRole}"?`)) return;
                  void run(async () => {
                    await api.realm.manage({ op: 'deleteRole', role: selectedRole });
                  }, `Deleted role "${selectedRole}"`);
                }}
              >
                <Trash2 size={11} /> Delete role
              </button>
            )}
          </div>
          <p style={{ margin: 0, color: '#8fa6b8', fontSize: 11 }}>
            Supports wildcards like <code className="adm-code">admin.*</code>, <code className="adm-code">gm.*</code>, <code className="adm-code">world.&lt;id&gt;.*</code>. Exact rules override wildcards; user overrides win last.
          </p>
          <div style={{ flex: 1, overflow: 'auto' }}>
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Permission key</th>
                  <th style={{ width: 120 }}>Decision</th>
                </tr>
              </thead>
              <tbody>
                {visibleEntries.map(([k, v]) => (
                  <tr key={k}>
                    <td>
                      <code className="adm-code">{k}</code>
                    </td>
                    <td>
                      {canWrite ? (
                        <select
                          aria-label={k}
                          value={String(v)}
                          onChange={(e) => {
                            const val = e.target.value === 'clear' ? null : e.target.value === 'true';
                            void run(async () => {
                              await api.realm.manage({ op: 'rule', role: selectedRole, key: k, value: val });
                            });
                          }}
                        >
                          <option value="true">Allow</option>
                          <option value="false">Deny</option>
                          <option value="clear">Remove</option>
                        </select>
                      ) : (
                        <span className={`adm-pill ${v ? 'ok' : 'denied'}`}>{v ? 'Allow' : 'Deny'}</span>
                      )}
                    </td>
                  </tr>
                ))}
                {visibleEntries.length === 0 && (
                  <tr>
                    <td colSpan={2} className="adm-empty-row">
                      No rules match filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {canWrite && (
            <div className="adm-actions" style={{ paddingTop: 6, borderTop: '1px solid #ffffff16' }}>
              <input
                style={{ flex: 1 }}
                placeholder="e.g. gm.teleport or castle.gates.*"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
              />
              <button
                type="button"
                className="adm-btn primary xs"
                disabled={busy || !newKey.trim()}
                onClick={() =>
                  void run(async () => {
                    await api.realm.manage({ op: 'rule', role: selectedRole, key: newKey.trim(), value: true });
                    setNewKey('');
                  })
                }
              >
                Allow
              </button>
              <button
                type="button"
                className="adm-btn danger xs"
                disabled={busy || !newKey.trim()}
                onClick={() =>
                  void run(async () => {
                    await api.realm.manage({ op: 'rule', role: selectedRole, key: newKey.trim(), value: false });
                    setNewKey('');
                  })
                }
              >
                Deny
              </button>
            </div>
          )}
        </div>

        <div className="adm-panel">
          <h4>Effective Permissions Lookup</h4>
          {canInspect ? (
            <>
              <div className="adm-actions">
                <input
                  style={{ flex: 1 }}
                  placeholder="Account name"
                  value={lookupAccount}
                  onChange={(e) => setLookupAccount(e.target.value)}
                />
                <button
                  type="button"
                  className="adm-btn xs"
                  disabled={!lookupAccount.trim()}
                  onClick={() =>
                    void run(async () => {
                      const res = (await api.realm.manage({
                        op: 'inspect',
                        account: lookupAccount.trim().toLowerCase(),
                      })) as Access;
                      setInspected(res);
                    })
                  }
                >
                  Inspect
                </button>
              </div>
              {inspected && (
                <>
                  <div className="adm-actions">
                    {inspected.roles.map((r) => (
                      <span key={r} className="adm-pill role">
                        {r}
                      </span>
                    ))}
                  </div>
                  <div style={{ flex: 1, overflow: 'auto' }}>
                    <table className="adm-table">
                      <tbody>
                        {Object.entries(inspected.effective.permissions)
                          .filter(([k]) => !filter.trim() || k.toLowerCase().includes(filter.trim().toLowerCase()))
                          .sort(([a], [b]) => a.localeCompare(b))
                          .map(([k, v]) => (
                            <tr key={k}>
                              <td>
                                <code className="adm-code">{k}</code>
                              </td>
                              <td style={{ textAlign: 'right' }}>
                                <span className={`adm-pill ${v ? 'ok' : 'denied'}`}>{v ? 'Allow' : 'Deny'}</span>
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </>
          ) : (
            <p style={{ color: '#8fa6b8', margin: 0 }}>Requires gm.inspect permission.</p>
          )}
        </div>
      </div>
    </>
  );
}
