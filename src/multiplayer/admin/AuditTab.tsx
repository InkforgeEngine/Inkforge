import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { AdminAuditEntry, PaginatedResult } from '../../../Server/packages/shared/admin';
import { DataTable, type Column } from './DataTable';
import { fmtTime, type AdminClient } from './client';

export function AuditTab({ api }: { api: AdminClient }) {
  const [data, setData] = useState<PaginatedResult<AdminAuditEntry>>({
    items: [],
    total: 0,
    page: 1,
    pageSize: 50,
  });
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [outcome, setOutcome] = useState('');
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<AdminAuditEntry>();

  const load = useCallback(async () => {
    setError('');
    try {
      setData(
        await api.listAudit({
          search: search || undefined,
          category: category || undefined,
          outcome: outcome || undefined,
          page,
          pageSize: 50,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, search, category, outcome, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const columns: Column<AdminAuditEntry>[] = [
    { key: 'timestamp', label: 'Timestamp', width: '140px', render: (r) => fmtTime(r.timestamp) },
    { key: 'actor', label: 'Actor', width: '120px', render: (r) => <strong>{r.actor}</strong> },
    {
      key: 'action',
      label: 'Action',
      width: '180px',
      render: (r) => (
        <span className="adm-code">
          {r.category}.{r.action}
        </span>
      ),
    },
    { key: 'target', label: 'Target', render: (r) => r.target },
    {
      key: 'outcome',
      label: 'Outcome',
      width: '90px',
      render: (r) => <span className={`adm-pill ${r.outcome}`}>{r.outcome}</span>,
    },
    { key: 'reason', label: 'Reason', render: (r) => r.reason || '—' },
  ];

  return (
    <>
      <div className="adm-toolbar">
        <h3>Audit History</h3>
        <input
          placeholder="Search actor, action, target…"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <select
          aria-label="Category filter"
          value={category}
          onChange={(e) => {
            setCategory(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All categories</option>
          <option value="accounts">accounts</option>
          <option value="players">players</option>
          <option value="access">access</option>
          <option value="gateway">gateway</option>
          <option value="servers">servers</option>
          <option value="pockets">pockets</option>
          <option value="console">console</option>
          <option value="security">security</option>
        </select>
        <select
          aria-label="Outcome filter"
          value={outcome}
          onChange={(e) => {
            setOutcome(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All outcomes</option>
          <option value="ok">ok</option>
          <option value="denied">denied</option>
          <option value="error">error</option>
        </select>
        <button type="button" className="adm-btn" onClick={() => void load()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      <DataTable
        rows={data.items}
        rowKey={(r) => String(r.id)}
        columns={columns}
        page={data.page}
        pageSize={data.pageSize}
        total={data.total}
        onPageChange={setPage}
        activeKey={selected ? String(selected.id) : undefined}
        onRowClick={setSelected}
        empty="No audit records match the current filters."
      />
      {selected?.details && (
        <div className="adm-panel" style={{ maxHeight: 130, flex: 'none' }}>
          <h4>
            Event #{selected.id} details ({selected.category}.{selected.action})
          </h4>
          <pre style={{ margin: 0, fontSize: 11, color: '#cbd5e1', whiteSpace: 'pre-wrap' }}>
            {JSON.stringify(selected.details, null, 2)}
          </pre>
        </div>
      )}
    </>
  );
}
