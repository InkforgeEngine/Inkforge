import { useCallback, useEffect, useState } from 'react';
import { Ban, KeyRound, Plus, RefreshCw, ShieldCheck, Trash2, UserX, X } from 'lucide-react';
import type {
  AdminAccountDetail,
  AdminAccountSummary,
  PaginatedResult,
} from '../../../Server/packages/shared/admin';
import type { Permissions } from '../../../Server/packages/shared/permissions';
import { GatewayModelPreview } from '../../editor/GatewayModelPreview';
import type { GatewayContentSession } from '../../resources/gatewayContent';
import { ResourcePicker } from '../../editor/ResourcePicker';
import type { ContentResourceDetail, ContentResourceSummary } from '../../../Server/packages/shared/content';
import type { Ref } from '../../resources/catalog';
import { DataTable, type Column } from './DataTable';
import { fmtTime, type AdminClient } from './client';

function AppearanceField({
  api,
  detail,
  busy,
  save,
  content,
}: {
  content?: GatewayContentSession;
  api: AdminClient;
  detail: AdminAccountDetail;
  busy: boolean;
  save: (ref?: Ref) => void;
}) {
  const [items, setItems] = useState<ContentResourceSummary[]>([]);
  const [id, setId] = useState<string>();
  const [resource, setResource] = useState<ContentResourceDetail>();
  const [revision, setRevision] = useState('');
  const [error, setError] = useState('');
  const source = detail.appearance?.source;
  const editable =
    api.realm.can('admin.accounts.edit') ||
    (api.realm.account === detail.name && api.realm.can('character.appearance.assign'));
  useEffect(() => {
    let active = true;
    if (editable)
      api.representations().then(
        (list) => {
          if (active)
            setItems(list.filter((item) => item.audience === 'client' && item.publishedRevision));
        },
        (e) => {
          if (active) setError(e.message);
        },
      );
    return () => {
      active = false;
    };
  }, [api, editable]);
  useEffect(() => {
    let active = true;
    if (id)
      api.representation(id).then(
        (value) => {
          if (!active) return;
          setResource(value);
          setRevision(value.publishedRevision ?? '');
        },
        (e) => {
          if (active) setError(e.message);
        },
      );
    return () => {
      active = false;
    };
  }, [api, id]);
  const versions = resource?.revisions.filter((r) => r.state === 'published') ?? [];
  const selected = versions.find((r) => r.revision === revision);
  return (
    <section>
      <strong>Appearance</strong>
      <p style={{ overflowWrap: 'anywhere' }}>
        {source
          ? source.id + ' @ ' + source.revision
          : detail.appearance
            ? 'World default'
            : 'No saved appearance'}
      </p>
      {editable && (
        <>
          <ResourcePicker
            title="Published representations"
            placeholder="Choose representation"
            disabled={busy}
            value={id}
            items={items.map((item) => ({
              id: item.id,
              name: item.title || item.id,
              subtitle: item.id,
              group: item.namespace,
            }))}
            onChange={(value) => {
              if (value === id) return;
              setId(value);
              setResource(undefined);
              setError('');
            }}
          />
          {resource && (
            <select
              aria-label="Representation revision"
              value={revision}
              disabled={busy}
              onChange={(e) => setRevision(e.target.value)}
            >
              {versions.map((r) => (
                <option key={r.revision} value={r.revision}>
                  {r.revision}
                </option>
              ))}
            </select>
          )}
          {content && selected && (
            <GatewayModelPreview session={content} id={selected.id} revision={selected.revision} />
          )}
          {selected && (
            <p>{selected.dependencies.map((dep) => dep.id + ' @ ' + dep.revision).join(', ')}</p>
          )}
          <div className="adm-actions">
            <button
              className="adm-btn xs"
              disabled={busy || !selected}
              onClick={() =>
                selected && resource && save({ id: resource.id, revision, sha256: selected.sha256 })
              }
            >
              {detail.appearance ? 'Replace' : 'Assign'}
            </button>
            <button className="adm-btn xs" disabled={busy || !detail.appearance} onClick={() => save()}>
              Clear
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}

export function AccountsTab({ api, content }: { api: AdminClient; content?: GatewayContentSession }) {
  const [data, setData] = useState<PaginatedResult<AdminAccountSummary>>({
    items: [],
    total: 0,
    page: 1,
    pageSize: 25,
  });
  const [roles, setRoles] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [roleFilter, setRoleFilter] = useState('all');
  const [sort, setSort] = useState('name');
  const [dir, setDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<AdminAccountDetail>();
  const [modal, setModal] = useState<
    | null
    | { kind: 'create' }
    | { kind: 'edit'; account: AdminAccountDetail }
    | { kind: 'password'; name: string }
    | { kind: 'ban'; name: string }
    | { kind: 'delete'; name: string }
    | { kind: 'move'; name: string; zone: string }
  >(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // Modal fields
  const [fName, setFName] = useState('');
  const [fPass, setFPass] = useState('');
  const [fStatus, setFStatus] = useState<'active' | 'disabled'>('active');
  const [fNote, setFNote] = useState('');
  const [fReason, setFReason] = useState('');
  const [fDuration, setFDuration] = useState('0');
  const [fRoles, setFRoles] = useState<string[]>([]);
  const [fRevoke, setFRevoke] = useState(true);
  const [fZone, setFZone] = useState('');
  const [fRuleKey, setFRuleKey] = useState('');

  const canCreate = api.realm.can('admin.accounts.create');
  const canEdit = api.realm.can('admin.accounts.edit');
  const canBan = api.realm.can('admin.accounts.ban');
  const canPass = api.realm.can('admin.accounts.password');
  const canSess = api.realm.can('admin.accounts.sessions');
  const canDel = api.realm.can('admin.accounts.delete');
  const canAccess = api.realm.can('admin.access.manage');
  const canTp = api.realm.can('gm.teleport');

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.listAccounts({
        search: search || undefined,
        status,
        role: roleFilter,
        sort,
        dir,
        page,
        pageSize: 25,
      });
      setData(res);
      if (api.realm.can('admin.roles.read')) {
        const g = (await api.realm.manage({ op: 'roles' })) as Record<string, Permissions>;
        setRoles(Object.keys(g).sort());
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, search, status, roleFilter, sort, dir, page]);

  useEffect(() => {
    void load();
  }, [load]);

  async function openDetail(name: string) {
    setError('');
    try {
      setDetail(await api.accountDetail(name));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function runAction(fn: () => Promise<void>, okMsg?: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      if (okMsg) setNotice(okMsg);
      await load();
      if (detail) {
        await api
          .accountDetail(detail.name)
          .then(setDetail)
          .catch(() => setDetail(undefined));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function handleSort(key: string) {
    if (sort === key) setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(key);
      setDir('asc');
    }
  }

  const columns: Column<AdminAccountSummary>[] = [
    {
      key: 'name',
      label: 'Account',
      sortable: true,
      render: (r) => (
        <span>
          <strong>{r.name}</strong> {r.protected && <ShieldCheck size={12} style={{ color: '#ffc676', verticalAlign: 'middle' }} />}
        </span>
      ),
    },
    {
      key: 'status',
      label: 'Status',
      sortable: true,
      width: '100px',
      render: (r) => <span className={`adm-pill ${r.status}`}>{r.status}</span>,
    },
    {
      key: 'online',
      label: 'Presence',
      sortable: true,
      width: '130px',
      render: (r) =>
        r.online ? <span className="adm-pill online">{r.zone || 'online'}</span> : <span className="adm-pill offline">offline</span>,
    },
    {
      key: 'roles',
      label: 'Roles',
      render: (r) => (
        <span style={{ display: 'flex', gap: 3, flexWrap: 'wrap' }}>
          {r.roles.map((role) => (
            <span key={role} className="adm-pill role">
              {role}
            </span>
          ))}
        </span>
      ),
    },
    {
      key: 'activeSessions',
      label: 'Sessions',
      width: '72px',
      align: 'right',
      render: (r) => r.activeSessions,
    },
    {
      key: 'lastLoginAt',
      label: 'Last login',
      sortable: true,
      width: '135px',
      render: (r) => fmtTime(r.lastLoginAt),
    },
    {
      key: 'actions',
      label: 'Actions',
      width: '210px',
      render: (r) => (
        <div className="adm-actions" onClick={(e) => e.stopPropagation()}>
          <button type="button" className="adm-btn xs" onClick={() => void openDetail(r.name)}>
            Details
          </button>
          {canBan && !r.protected && (
            r.banned ? (
              <button
                type="button"
                className="adm-btn xs"
                onClick={() => void runAction(async () => void (await api.unbanAccount(r.name)), `Unbanned ${r.name}`)}
              >
                Unban
              </button>
            ) : (
              <button
                type="button"
                className="adm-btn xs danger"
                onClick={() => {
                  setFReason('');
                  setFDuration('0');
                  setModal({ kind: 'ban', name: r.name });
                }}
              >
                <Ban size={11} /> Ban
              </button>
            )
          )}
          {canPass && (
            <button
              type="button"
              className="adm-btn xs"
              title="Reset password"
              onClick={() => {
                setFPass('');
                setFRevoke(true);
                setModal({ kind: 'password', name: r.name });
              }}
            >
              <KeyRound size={11} />
            </button>
          )}
          {canDel && !r.protected && (
            <button
              type="button"
              className="adm-btn xs danger"
              title="Delete account"
              onClick={() => setModal({ kind: 'delete', name: r.name })}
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
        <h3>Accounts</h3>
        <input
          placeholder="Search name or role…"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <select
          aria-label="Status filter"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="all">All statuses</option>
          <option value="active">Active</option>
          <option value="online">Online</option>
          <option value="banned">Banned</option>
          <option value="disabled">Disabled</option>
        </select>
        <select
          aria-label="Role filter"
          value={roleFilter}
          onChange={(e) => {
            setRoleFilter(e.target.value);
            setPage(1);
          }}
        >
          <option value="all">All roles</option>
          {roles.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        {selected.size > 0 && canSess && (
          <button
            type="button"
            className="adm-btn"
            disabled={busy}
            onClick={() =>
              void runAction(async () => {
                for (const n of selected) await api.revokeSessions(n);
                setSelected(new Set());
              }, `Revoked sessions for ${selected.size} account(s).`)
            }
          >
            <UserX size={13} /> Revoke ({selected.size})
          </button>
        )}
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
        {canCreate && (
          <button
            type="button"
            className="adm-btn primary"
            onClick={() => {
              setFName('');
              setFPass('');
              setFNote('');
              setFStatus('active');
              setFRoles([]);
              setModal({ kind: 'create' });
            }}
          >
            <Plus size={13} /> New account
          </button>
        )}
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      {notice && <div className="adm-banner ok">{notice}</div>}

      <div className="adm-split" style={{ gridTemplateColumns: detail ? '1.35fr 0.85fr' : '1fr' }}>
        <DataTable
          rows={data.items}
          rowKey={(r) => r.name}
          columns={columns}
          sortKey={sort}
          sortDir={dir}
          onSort={handleSort}
          selected={selected}
          onToggleSelect={(k) =>
            setSelected((prev) => {
              const next = new Set(prev);
              if (next.has(k)) next.delete(k);
              else next.add(k);
              return next;
            })
          }
          onToggleAll={(checked) =>
            setSelected(checked ? new Set(data.items.map((i) => i.name)) : new Set())
          }
          page={data.page}
          pageSize={data.pageSize}
          total={data.total}
          onPageChange={setPage}
          activeKey={detail?.name}
          onRowClick={(r) => void openDetail(r.name)}
        />

        {detail && (
          <div className="adm-panel">
            <div className="adm-toolbar">
              <h4>{detail.name}</h4>
              <span className={`adm-pill ${detail.status}`}>{detail.status}</span>
              <button
                type="button"
                className="adm-btn xs"
                style={{ marginLeft: 'auto' }}
                onClick={() => setDetail(undefined)}
              >
                <X size={12} />
              </button>
            </div>
            <p style={{ margin: 0, color: '#9cb2c2' }}>
              Created: {fmtTime(detail.createdAt)} · Last seen: {fmtTime(detail.lastSeenAt)} · Pockets: {detail.pocketCount}
            </p>
            {detail.note && <p style={{ margin: 0, color: '#dce6ee' }}>Note: {detail.note}</p>}
            <AppearanceField content={content} key={detail.name} api={api} detail={detail} busy={busy}
              save={ref => void runAction(() => api.setAppearance(detail.name, ref), 'Appearance updated')} />
            {detail.character && (
              <p style={{ margin: 0, color: '#dce6ee' }}>
                Character: <code>{detail.character.zone}</code>
                {detail.character.point
                  ? ` (${detail.character.point.x.toFixed(1)}, ${detail.character.point.y.toFixed(1)}, ${detail.character.point.z.toFixed(1)})`
                  : ''}
              </p>
            )}
            <div className="adm-actions">
              {canEdit && (
                <button
                  type="button"
                  className="adm-btn xs"
                  onClick={() => {
                    setFStatus(detail.status === 'disabled' ? 'disabled' : 'active');
                    setFNote(detail.note ?? '');
                    setModal({ kind: 'edit', account: detail });
                  }}
                >
                  Edit
                </button>
              )}
              {canSess && detail.activeSessions > 0 && (
                <button
                  type="button"
                  className="adm-btn xs"
                  onClick={() =>
                    void runAction(async () => {
                      await api.revokeSessions(detail.name);
                    }, `Revoked sessions for ${detail.name}`)
                  }
                >
                  Revoke sessions ({detail.activeSessions})
                </button>
              )}
              {canTp && !detail.online && (
                <button
                  type="button"
                  className="adm-btn xs"
                  onClick={() => {
                    setFZone(detail.character?.zone ?? '');
                    setModal({ kind: 'move', name: detail.name, zone: detail.character?.zone ?? '' });
                  }}
                >
                  Move offline character
                </button>
              )}
            </div>

            <h4>Roles</h4>
            <div className="adm-actions">
              {detail.roles.map((r) => (
                <span key={r} className="adm-pill role">
                  {r}
                  {canAccess && r !== 'player' && (
                    <button
                      type="button"
                      style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0 }}
                      onClick={() =>
                        void runAction(async () => {
                          await api.realm.manage({ op: 'remove', account: detail.name, role: r });
                        }, `Removed ${r}`)
                      }
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
              {canAccess && (
                <select
                  aria-label="Assign role"
                  value=""
                  onChange={(e) => {
                    const role = e.target.value;
                    if (!role) return;
                    void runAction(async () => {
                      await api.realm.manage({ op: 'add', account: detail.name, role });
                    }, `Assigned ${role}`);
                  }}
                >
                  <option value="">+ Assign role…</option>
                  {roles
                    .filter((r) => r !== 'player' && !detail.roles.includes(r))
                    .map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                </select>
              )}
            </div>

            <h4>Permission overrides</h4>
            {Object.entries(detail.access.permissions).map(([k, v]) => (
              <div key={k} className="adm-actions" style={{ justifyContent: 'space-between' }}>
                <code className="adm-code">{k}</code>
                {canAccess ? (
                  <select
                    value={String(v)}
                    onChange={(e) => {
                      const val = e.target.value === 'clear' ? null : e.target.value === 'true';
                      void runAction(async () => {
                        await api.realm.manage({ op: 'rule', account: detail.name, key: k, value: val });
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
              </div>
            ))}
            {canAccess && (
              <div className="adm-actions">
                <input
                  style={{ flex: 1 }}
                  placeholder="world.build"
                  value={fRuleKey}
                  onChange={(e) => setFRuleKey(e.target.value)}
                />
                <button
                  type="button"
                  className="adm-btn xs"
                  disabled={!fRuleKey.trim()}
                  onClick={() =>
                    void runAction(async () => {
                      await api.realm.manage({ op: 'rule', account: detail.name, key: fRuleKey.trim(), value: true });
                      setFRuleKey('');
                    })
                  }
                >
                  Allow
                </button>
                <button
                  type="button"
                  className="adm-btn xs danger"
                  disabled={!fRuleKey.trim()}
                  onClick={() =>
                    void runAction(async () => {
                      await api.realm.manage({ op: 'rule', account: detail.name, key: fRuleKey.trim(), value: false });
                      setFRuleKey('');
                    })
                  }
                >
                  Deny
                </button>
              </div>
            )}

            {detail.bans.length > 0 && (
              <>
                <h4>Ban history</h4>
                {detail.bans.map((b) => (
                  <div key={b.id} style={{ fontSize: 11, color: '#cbd5e1', borderTop: '1px solid #ffffff12', paddingTop: 4 }}>
                    <span className={`adm-pill ${b.active ? 'banned' : 'neutral'}`}>{b.active ? 'active' : 'ended'}</span>{' '}
                    <strong>{b.reason}</strong> · by {b.actor} · {fmtTime(b.createdAt)}
                    {b.expiresAt ? ` → ${fmtTime(b.expiresAt)}` : ' (permanent)'}
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </div>

      {modal && (
        <div className="adm-subdialog-backdrop" onClick={() => setModal(null)}>
          <div className="adm-subdialog" onClick={(e) => e.stopPropagation()}>
            <header>
              <h4>
                {modal.kind === 'create'
                  ? 'Create Account'
                  : modal.kind === 'edit'
                    ? `Edit ${modal.account.name}`
                    : modal.kind === 'password'
                      ? `Reset Password — ${modal.name}`
                      : modal.kind === 'ban'
                        ? `Ban Account — ${modal.name}`
                        : modal.kind === 'move'
                          ? `Move Offline Character — ${modal.name}`
                          : `Delete Account — ${modal.name}`}
              </h4>
              <button type="button" className="adm-btn xs" onClick={() => setModal(null)}>
                <X size={12} />
              </button>
            </header>

            {modal.kind === 'create' && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>Account name (3–32 chars)</label>
                  <input value={fName} onChange={(e) => setFName(e.target.value)} />
                </div>
                <div className="adm-field">
                  <label>Password (10+ chars)</label>
                  <input type="password" value={fPass} onChange={(e) => setFPass(e.target.value)} />
                </div>
                <div className="adm-field">
                  <label>Status</label>
                  <select value={fStatus} onChange={(e) => setFStatus(e.target.value as 'active' | 'disabled')}>
                    <option value="active">Active</option>
                    <option value="disabled">Disabled</option>
                  </select>
                </div>
                <div className="adm-field">
                  <label>Initial roles (comma separated)</label>
                  <input
                    placeholder="gm, builder"
                    value={fRoles.join(', ')}
                    onChange={(e) => setFRoles(e.target.value.split(',').map((s) => s.trim()).filter(Boolean))}
                  />
                </div>
                <div className="adm-field">
                  <label>Note</label>
                  <textarea rows={2} value={fNote} onChange={(e) => setFNote(e.target.value)} />
                </div>
              </div>
            )}

            {modal.kind === 'edit' && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>Status</label>
                  <select
                    value={fStatus}
                    disabled={modal.account.protected}
                    onChange={(e) => setFStatus(e.target.value as 'active' | 'disabled')}
                  >
                    <option value="active">Active</option>
                    <option value="disabled">Disabled</option>
                  </select>
                </div>
                <div className="adm-field">
                  <label>Operator note</label>
                  <textarea rows={3} value={fNote} onChange={(e) => setFNote(e.target.value)} />
                </div>
              </div>
            )}

            {modal.kind === 'password' && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>New password (10–128 characters)</label>
                  <input type="password" value={fPass} onChange={(e) => setFPass(e.target.value)} />
                </div>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="checkbox" checked={fRevoke} onChange={(e) => setFRevoke(e.target.checked)} />
                  Revoke existing sessions immediately
                </label>
              </div>
            )}

            {modal.kind === 'ban' && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>Reason</label>
                  <input value={fReason} onChange={(e) => setFReason(e.target.value)} placeholder="Policy violation" />
                </div>
                <div className="adm-field">
                  <label>Duration in seconds (0 = permanent)</label>
                  <input type="number" min={0} value={fDuration} onChange={(e) => setFDuration(e.target.value)} />
                </div>
              </div>
            )}

            {modal.kind === 'move' && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>Destination zone ID</label>
                  <input value={fZone} onChange={(e) => setFZone(e.target.value)} />
                </div>
              </div>
            )}

            {modal.kind === 'delete' && (
              <p style={{ margin: 0, color: '#fca5a5' }}>
                Permanently delete account <strong>{modal.name}</strong>, its memberships, permission overrides, character location, and realm PlayerData? This cannot be undone.
              </p>
            )}

            <footer>
              <button type="button" className="adm-btn" onClick={() => setModal(null)}>
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                className={`adm-btn ${modal.kind === 'ban' || modal.kind === 'delete' ? 'danger' : 'primary'}`}
                onClick={() => {
                  const m = modal;
                  setModal(null);
                  void runAction(async () => {
                    if (m.kind === 'create') {
                      await api.createAccount({ name: fName, password: fPass, status: fStatus, note: fNote, roles: fRoles });
                    } else if (m.kind === 'edit') {
                      await api.editAccount(m.account.name, { status: fStatus, note: fNote });
                    } else if (m.kind === 'password') {
                      await api.resetPassword(m.name, fPass, fRevoke);
                    } else if (m.kind === 'ban') {
                      const secs = Number(fDuration) || 0;
                      await api.banAccount(m.name, fReason || 'Banned by administrator', secs > 0 ? secs : undefined);
                    } else if (m.kind === 'move') {
                      await api.moveOffline(m.name, fZone.trim());
                    } else if (m.kind === 'delete') {
                      await api.deleteAccount(m.name);
                      if (detail?.name === m.name) setDetail(undefined);
                    }
                  }, m.kind === 'delete' ? `Deleted ${m.name}` : 'Saved.');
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
