import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Download, Pause, Play, RefreshCw, Send } from 'lucide-react';
import type { LogEntry } from '../../../Server/packages/shared/admin';
import type { LogLevel } from '../../../Server/packages/shared/settings';
import type { AdminClient } from './client';

type DisplayLine = LogEntry & { kind?: 'cmd' };

export function ConsoleTab({
  api,
  initialTarget = 'gateway',
}: {
  api: AdminClient;
  initialTarget?: string;
}) {
  const [target, setTarget] = useState(initialTarget);
  const [targets, setTargets] = useState<string[]>(['gateway']);
  const [minLevel, setMinLevel] = useState<LogLevel>('info');
  const [search, setSearch] = useState('');
  const [paused, setPaused] = useState(false);
  const [connected, setConnected] = useState(false);
  const [lines, setLines] = useState<DisplayLine[]>([]);
  const [draft, setDraft] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const [error, setError] = useState('');
  const logRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);

  const canExec = api.realm.can('admin.console.exec');

  useEffect(() => {
    setTarget(initialTarget);
  }, [initialTarget]);

  useEffect(() => {
    if (!api.realm.can('admin.servers.read')) return;
    void api
      .listServers()
      .then((res) => setTargets(['gateway', ...res.items.map((s) => s.id)]))
      .catch(() => {});
  }, [api]);

  const loadHistory = useCallback(async () => {
    setError('');
    try {
      const res = await api.fetchLogs(target, 0, 250, minLevel);
      setLines(res.items);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api, target, minLevel]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    const ws = api.openLogStream(
      target,
      minLevel,
      (_t, entry) => {
        setLines((prev) => [...prev.slice(-999), entry]);
      },
      setConnected,
    );
    return () => ws.close();
  }, [api, target, minLevel]);

  useEffect(() => {
    if (paused) return;
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, paused]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return lines.filter(
      (l) => !q || l.message.toLowerCase().includes(q) || l.source.toLowerCase().includes(q),
    );
  }, [lines, search]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const cmd = draft.trim();
    if (!cmd) return;
    setDraft('');
    setHistory((h) => [cmd, ...h.filter((x) => x !== cmd)].slice(0, 50));
    setHistIdx(-1);
    setError('');
    setLines((prev) => [
      ...prev.slice(-999),
      { seq: --seqRef.current, timestamp: Date.now(), level: 'info', source: target, message: `> ${cmd}`, kind: 'cmd' },
    ]);
    try {
      const res = await api.execConsole(target, cmd);
      setLines((prev) => [
        ...prev.slice(-999),
        {
          seq: --seqRef.current,
          timestamp: Date.now(),
          level: res.ok ? 'info' : 'error',
          source: target,
          message: res.ok ? res.output || 'OK' : res.error || 'Command failed',
        },
      ]);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function formatExport() {
    return visible
      .map((l) => `[${new Date(l.timestamp).toISOString()}] [${l.level.toUpperCase()}] [${l.source}] ${l.message}`)
      .join('\n');
  }

  return (
    <>
      <div className="adm-toolbar">
        <h3>Console & Logs</h3>
        <span className={`adm-pill ${connected ? 'online' : 'offline'}`}>
          {connected ? 'live' : 'disconnected'}
        </span>
        <select aria-label="Console target" value={target} onChange={(e) => setTarget(e.target.value)}>
          {targets.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <select aria-label="Log level" value={minLevel} onChange={(e) => setMinLevel(e.target.value as LogLevel)}>
          <option value="debug">debug+</option>
          <option value="info">info+</option>
          <option value="warn">warn+</option>
          <option value="error">error</option>
        </select>
        <input placeholder="Filter logs…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button type="button" className="adm-btn" onClick={() => setPaused((p) => !p)}>
          {paused ? <Play size={13} /> : <Pause size={13} />} {paused ? 'Resume' : 'Pause'}
        </button>
        <button
          type="button"
          className="adm-btn"
          onClick={() => void navigator.clipboard?.writeText(formatExport())}
        >
          <Copy size={13} /> Copy
        </button>
        <button
          type="button"
          className="adm-btn"
          onClick={() => {
            const blob = new Blob([formatExport()], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `inkforge-${target}.log`;
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          <Download size={13} /> Export
        </button>
        <button type="button" className="adm-btn" onClick={() => void loadHistory()}>
          <RefreshCw size={13} />
        </button>
      </div>
      {error && <div className="adm-banner error">{error}</div>}
      <div ref={logRef} className="adm-console-log" role="log">
        {visible.map((l, i) => (
          <div key={`${l.seq}-${i}`} className={`adm-log-line ${l.kind ?? l.level}`}>
            <span className="ts">{new Date(l.timestamp).toLocaleTimeString()}</span>
            <span className="src">[{l.source}]</span>
            <span className="msg">{l.message}</span>
          </div>
        ))}
        {visible.length === 0 && <div style={{ color: '#6b8191' }}>No log entries matching filters.</div>}
      </div>
      {canExec && (
        <form className="adm-console-input" onSubmit={(e) => void submit(e)}>
          <input
            placeholder={`Run command on ${target} (try "help")…`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp' && history.length) {
                e.preventDefault();
                const next = Math.min(history.length - 1, histIdx + 1);
                setHistIdx(next);
                setDraft(history[next]);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                const next = histIdx - 1;
                if (next < 0) {
                  setHistIdx(-1);
                  setDraft('');
                } else {
                  setHistIdx(next);
                  setDraft(history[next]);
                }
              }
            }}
          />
          <button type="submit" className="adm-btn primary" disabled={!draft.trim()}>
            <Send size={13} /> Execute
          </button>
        </form>
      )}
    </>
  );
}
