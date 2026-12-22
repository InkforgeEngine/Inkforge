import { useCallback, useEffect, useMemo, useState } from 'react';
import { Ban, MessageSquare, Navigation, RefreshCw, Skull, UserMinus, X } from 'lucide-react';
import type { AdminPlayerEntry } from '../../../Server/packages/shared/admin';
import { DataTable, type Column } from './DataTable';
import { fmtDuration, type AdminClient } from './client';

export function PlayersTab({ api }: { api: AdminClient }) {
  const [players, setPlayers] = useState<AdminPlayerEntry[]>([]);
  const [search, setSearch] = useState('');
  const [nodeFilter, setNodeFilter] = useState('all');
  const [zoneFilter, setZoneFilter] = useState('all');
  const [sort, setSort] = useState('account');
  const [dir, setDir] = useState<'asc' | 'desc'>('asc');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<
    | null
    | { kind: 'kick' | 'ban' | 'kill' | 'message' | 'teleport'; account: string; zone?: string }
  >(null);
  const [reason, setReason] = useState('');
  const [duration, setDuration] = useState('0');
  const [text, setText] = useState('');
  const [destZone, setDestZone] = useState('');
  const [destX, setDestX] = useState('');
  const [destY, setDestY] = useState('');
  const [destZ, setDestZ] = useState('');

  const canKick = api.realm.can('gm.kick');
  const canBan = api.realm.can('gm.ban');
  const canKill = api.realm.can('gm.kill');
  const canMsg = api.realm.can('gm.message');
  const canTp = api.realm.can('gm.teleport');
  const canSummon = api.realm.can('gm.summon');

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await api.listPlayers();
      setPlayers(res.items);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 4000);
    return () => clearInterval(timer);
  }, [load]);

  const nodes = useMemo(() => [...new Set(players.map((p) => p.node))].sort(), [players]);
  const zones = useMemo(() => [...new Set(players.map((p) => p.zone))].sort(), [players]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = players.filter((p) => {
      if (nodeFilter !== 'all' && p.node !== nodeFilter) return false;
      if (zoneFilter !== 'all' && p.zone !== zoneFilter) return false;
      if (q && !p.account.includes(q) && !p.zone.toLowerCase().includes(q) && !p.node.toLowerCase().includes(q)) return false;
      return true;
    });
    const k = dir === 'desc' ? -1 : 1;
    out.sort((a, b) => {
      if (sort === 'node') return a.node.localeCompare(b.node) * k;
      if (sort === 'zone') return a.zone.localeCompare(b.zone) * k;
      if (sort === 'duration') return (a.sessionDurationMs - b.sessionDurationMs) * k;
      return a.account.localeCompare(b.account) * k;
    });
    return out;
  }, [players, search, nodeFilter, zoneFilter, sort, dir]);

  async function runAction(fn: () => Promise<void>, okMsg?: string) {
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

  const columns: Column<AdminPlayerEntry>[] = [
    { key: 'account', label: 'Player', sortable: true, render: (p) => <strong>{p.account}</strong> },
    { key: 'node', label: 'Node', sortable: true, width: '90px', render: (p) => p.node },
    {
      key: 'zone',
      label: 'Zone / Dimension',
      sortable: true,
      render: (p) => (
        <span>
          <span className="adm-pill online">{p.zone}</span>
        </span>
      ),
    },
    {
      key: 'position',
      label: 'Position',
      width: '145px',
      render: (p) => (
        <span className="adm-code">
          {p.position.x.toFixed(1)}, {p.position.y.toFixed(1)}, {p.position.z.toFixed(1)}
        </span>
      ),
    },
    {
      key: 'vitals',
      label: 'Vitals',
      width: '150px',
      render: (p) => {
        const hp = p.vitals.health ?? p.vitals.hp ?? Object.values(p.vitals)[0];
        if (!hp) return <span style={{ color: '#7c93a3' }}>—</span>;
        const pct = hp.max > 0 ? Math.max(0, Math.min(100, (hp.current / hp.max) * 100)) : 0;
        return (
          <span>
            <span className="adm-vitals-bar">
              <div style={{ width: `${pct}%` }} />
            </span>
            {Math.round(hp.current)}/{Math.round(hp.max)}
          </span>
        );
      },
    },
    {
      key: 'duration',
      label: 'Session',
      sortable: true,
      width: '85px',
      render: (p) => fmtDuration(p.sessionDurationMs),
    },
    {
      key: 'actions',
      label: 'Actions',
      width: '280px',
      render: (p) => (
        <div className="adm-actions">
          {canMsg && (
            <button
              type="button"
              className="adm-btn xs"
              title="Private message"
              onClick={() => {
                setText('');
                setModal({ kind: 'message', account: p.account });
              }}
            >
              <MessageSquare size={11} />
            </button>
          )}
          {canTp && (
            <button
              type="button"
              className="adm-btn xs"
              onClick={() => {
                setDestZone(p.zone);
                setDestX('');
                setDestY('');
                setDestZ('');
                setModal({ kind: 'teleport', account: p.account, zone: p.zone });
              }}
            >
              <Navigation size={11} /> TP
            </button>
          )}
          {canTp && p.account !== api.realm.account && (
            <button
              type="button"
              className="adm-btn xs"
              onClick={() =>
                void runAction(async () => void (await api.playerAction(p.account, 'goto')), `Teleported to ${p.account}`)
              }
            >
              Goto
            </button>
          )}
          {canSummon && p.account !== api.realm.account && (
            <button
              type="button"
              className="adm-btn xs"
              onClick={() =>
                void runAction(async () => void (await api.playerAction(p.account, 'summon')), `Summoned ${p.account}`)
              }
            >
              Summon
            </button>
          )}
          {canKill && (
            <button
              type="button"
              className="adm-btn xs danger"
              title="Kill via Vitals lifecycle"
              onClick={() => {
                setReason('');
                setModal({ kind: 'kill', account: p.account });
              }}
            >
              <Skull size={11} />
            </button>
          )}
          {canKick && !p.protected && (
            <button
              type="button"
              className="adm-btn xs"
              title="Kick player"
              onClick={() => {
                setReason('');
                setModal({ kind: 'kick', account: p.account });
              }}
            >
              <UserMinus size={11} />
            </button>
          )}
          {canBan && !p.protected && (
            <button
              type="button"
              className="adm-btn xs danger"
              title="Ban player"
              onClick={() => {
                setReason('');
                setDuration('0');
                setModal({ kind: 'ban', account: p.account });
              }}
            >
              <Ban size={11} />
            </button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <div className="adm-toolbar">
        <h3>Online Players ({filtered.length})</h3>
        <input placeholder="Search player, node, zone…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={nodeFilter} onChange={(e) => setNodeFilter(e.target.value)}>
          <option value="all">All nodes</option>
          {nodes.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <select value={zoneFilter} onChange={(e) => setZoneFilter(e.target.value)}>
          <option value="all">All zones</option>
          {zones.map((z) => (
            <option key={z} value={z}>
              {z}
            </option>
          ))}
        </select>
        {selected.size > 0 && canKick && (
          <button
            type="button"
            className="adm-btn danger"
            disabled={busy}
            onClick={() =>
              void runAction(async () => {
                for (const acc of selected) await api.playerAction(acc, 'kick', { reason: 'Bulk administrative kick' });
                setSelected(new Set());
              }, `Kicked ${selected.size} player(s).`)
            }
          >
            Kick ({selected.size})
          </button>
        )}
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      {notice && <div className="adm-banner ok">{notice}</div>}
      <DataTable
        rows={filtered}
        rowKey={(p) => p.account}
        columns={columns}
        sortKey={sort}
        sortDir={dir}
        onSort={(k) => {
          if (sort === k) setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
          else {
            setSort(k);
            setDir('asc');
          }
        }}
        selected={selected}
        onToggleSelect={(k) =>
          setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(k)) next.delete(k);
            else next.add(k);
            return next;
          })
        }
        onToggleAll={(checked) => setSelected(checked ? new Set(filtered.map((p) => p.account)) : new Set())}
        empty="No players currently connected across the realm."
      />

      {modal && (
        <div className="adm-subdialog-backdrop" onClick={() => setModal(null)}>
          <div className="adm-subdialog" onClick={(e) => e.stopPropagation()}>
            <header>
              <h4>
                {modal.kind.toUpperCase()} — {modal.account}
              </h4>
              <button type="button" className="adm-btn xs" onClick={() => setModal(null)}>
                <X size={12} />
              </button>
            </header>
            {modal.kind === 'message' && (
              <div className="adm-field">
                <label>Private message (delivered via chat)</label>
                <textarea rows={3} maxLength={300} value={text} onChange={(e) => setText(e.target.value)} />
              </div>
            )}
            {(modal.kind === 'kick' || modal.kind === 'ban' || modal.kind === 'kill') && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>Reason</label>
                  <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional reason" />
                </div>
                {modal.kind === 'ban' && (
                  <div className="adm-field">
                    <label>Duration seconds (0 = permanent)</label>
                    <input type="number" min={0} value={duration} onChange={(e) => setDuration(e.target.value)} />
                  </div>
                )}
              </div>
            )}
            {modal.kind === 'teleport' && (
              <div className="adm-form">
                <div className="adm-field">
                  <label>Target zone or dimension ID</label>
                  <input value={destZone} onChange={(e) => setDestZone(e.target.value)} />
                </div>
                <div className="adm-form-grid">
                  <div className="adm-field">
                    <label>X (optional)</label>
                    <input value={destX} onChange={(e) => setDestX(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Y (optional)</label>
                    <input value={destY} onChange={(e) => setDestY(e.target.value)} />
                  </div>
                  <div className="adm-field">
                    <label>Z (optional)</label>
                    <input value={destZ} onChange={(e) => setDestZ(e.target.value)} />
                  </div>
                </div>
              </div>
            )}
            <footer>
              <button type="button" className="adm-btn" onClick={() => setModal(null)}>
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                className={`adm-btn ${modal.kind === 'ban' || modal.kind === 'kill' ? 'danger' : 'primary'}`}
                onClick={() => {
                  const m = modal;
                  setModal(null);
                  void runAction(async () => {
                    if (m.kind === 'message') {
                      await api.playerAction(m.account, 'message', { text: text.trim() });
                    } else if (m.kind === 'kick') {
                      await api.playerAction(m.account, 'kick', { reason: reason.trim() });
                    } else if (m.kind === 'kill') {
                      await api.playerAction(m.account, 'kill', { reason: reason.trim() });
                    } else if (m.kind === 'ban') {
                      const secs = Number(duration) || 0;
                      await api.playerAction(m.account, 'ban', {
                        reason: reason.trim() || 'Banned by GM',
                        ...(secs > 0 ? { durationSeconds: secs } : {}),
                      });
                    } else if (m.kind === 'teleport') {
                      const hasCoords = destX.trim() !== '' && destZ.trim() !== '';
                      await api.playerAction(m.account, 'teleport', {
                        zone: destZone.trim(),
                        ...(hasCoords
                          ? { point: { x: Number(destX), y: Number(destY) || 0, z: Number(destZ) } }
                          : {}),
                      });
                    }
                  }, `Executed ${m.kind} on ${m.account}.`);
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
