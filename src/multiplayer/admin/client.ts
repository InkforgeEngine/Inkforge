import type {
  AdminAccountDetail,
  AdminAccountSummary,
  AdminAuditEntry,
  AdminConsoleResult,
  AdminGatewayInfo,
  AdminOverviewLite,
  AdminPlayerEntry,
  AdminPocketTemplate,
  AdminServerEntry,
  AdminWorldEntry,
  LogEntry,
  PaginatedResult,
} from '../../../Server/packages/shared/admin';
import type { LogLevel, ServerSettings } from '../../../Server/packages/shared/settings';
import type { NodeConfig, PocketTemplate } from '../../../Server/packages/shared/deployment';
import type { ContentListResponse, ContentResourceDetail } from '../../../Server/packages/shared/content';
import type { Ref } from '../../resources/catalog';
import type { RealmSession } from '../client';

async function adminFetch<T>(
  realm: RealmSession,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(new URL(path, realm.gateway.url), {
    ...init,
    headers: {
      Authorization: 'Bearer ' + realm.token,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(realm.timeout),
  });
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const msg = (data as { error?: string })?.error || `HTTP ${res.status}`;
    throw Error(msg);
  }
  return data as T;
}

export class AdminClient {
  constructor(readonly realm: RealmSession) {}

  overview() {
    return adminFetch<AdminOverviewLite>(this.realm, '/admin/overview');
  }

  listAccounts(params: {
    search?: string;
    status?: string;
    role?: string;
    sort?: string;
    dir?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  }) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') q.set(k, String(v));
    }
    return adminFetch<PaginatedResult<AdminAccountSummary>>(this.realm, `/admin/accounts?${q}`);
  }

  async representations() {
    const resources: ContentListResponse['resources'] = [];
    for (;;) {
      const page = await adminFetch<ContentListResponse>(this.realm,
        '/content?kind=representation&limit=100&offset=' + resources.length);
      resources.push(...page.resources);
      if (!page.resources.length || resources.length >= page.total) return resources;
    }
  }

  representation(id: string) {
    return adminFetch<ContentResourceDetail>(this.realm, '/content/resources/' + encodeURIComponent(id));
  }

  async setAppearance(name: string, ref?: Ref) {
    await adminFetch(this.realm, '/admin/accounts/' + encodeURIComponent(name) + '/appearance',
      ref ? { method: 'PUT', body: JSON.stringify(ref) } : { method: 'DELETE' });
  }

  accountDetail(name: string) {
    return adminFetch<AdminAccountDetail>(this.realm, `/admin/accounts/${encodeURIComponent(name)}`);
  }

  createAccount(body: { name: string; password: string; roles?: string[]; note?: string; status?: 'active' | 'disabled' }) {
    return adminFetch<AdminAccountDetail>(this.realm, '/admin/accounts', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  editAccount(name: string, patch: { status?: 'active' | 'disabled'; note?: string }) {
    return adminFetch<AdminAccountDetail>(this.realm, `/admin/accounts/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  resetPassword(name: string, password: string, revokeSessions = true) {
    return adminFetch<{ ok: boolean }>(this.realm, `/admin/accounts/${encodeURIComponent(name)}/password`, {
      method: 'POST',
      body: JSON.stringify({ password, revokeSessions }),
    });
  }

  banAccount(name: string, reason: string, durationSeconds?: number) {
    return adminFetch<AdminAccountDetail>(this.realm, `/admin/accounts/${encodeURIComponent(name)}/ban`, {
      method: 'POST',
      body: JSON.stringify({ reason, durationSeconds }),
    });
  }

  unbanAccount(name: string, reason?: string) {
    return adminFetch<AdminAccountDetail>(this.realm, `/admin/accounts/${encodeURIComponent(name)}/unban`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  revokeSessions(name: string) {
    return adminFetch<{ ok: boolean; revoked: number }>(
      this.realm,
      `/admin/accounts/${encodeURIComponent(name)}/revoke-sessions`,
      { method: 'POST' },
    );
  }

  deleteAccount(name: string) {
    return adminFetch<{ ok: boolean }>(this.realm, `/admin/accounts/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  }

  moveOffline(name: string, zone: string, point?: { x: number; y: number; z: number }) {
    return adminFetch<{ ok: boolean }>(this.realm, `/admin/accounts/${encodeURIComponent(name)}/move`, {
      method: 'POST',
      body: JSON.stringify({ zone, ...(point ? { point } : {}) }),
    });
  }

  listPlayers() {
    return adminFetch<{ items: AdminPlayerEntry[]; total: number }>(this.realm, '/admin/players');
  }

  playerAction(
    account: string,
    action: 'kick' | 'ban' | 'kill' | 'message' | 'teleport' | 'summon' | 'goto',
    body: Record<string, unknown> = {},
  ) {
    return adminFetch<{ ok: boolean }>(
      this.realm,
      `/admin/players/${encodeURIComponent(account)}/${action}`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  gatewayInfo() {
    return adminFetch<AdminGatewayInfo>(this.realm, '/admin/gateway');
  }

  updateGateway(patch: {
    registration?: boolean;
    logLevel?: LogLevel;
    gateway?: Partial<ServerSettings['gateway']>;
  }) {
    return adminFetch<AdminGatewayInfo>(this.realm, '/admin/gateway', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  broadcast(text: string) {
    return adminFetch<{ ok: boolean; nodes: number }>(this.realm, '/admin/gateway/broadcast', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
  }

  shutdownGateway(reason?: string) {
    return adminFetch<{ ok: boolean }>(this.realm, '/admin/gateway/shutdown', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  listServers() {
    return adminFetch<{ items: AdminServerEntry[] }>(this.realm, '/admin/servers');
  }

  createServer(node: NodeConfig) {
    return adminFetch<{ ok: boolean; server: AdminServerEntry }>(this.realm, '/admin/servers', {
      method: 'POST',
      body: JSON.stringify(node),
    });
  }

  updateServer(
    id: string,
    patch: {
      host?: string;
      port?: number;
      endpoint?: string;
      autoRestart?: boolean;
      pocketHost?: { capacity: number; idleSeconds: number } | null;
    },
  ) {
    return adminFetch<{ ok: boolean; server: AdminServerEntry }>(
      this.realm,
      `/admin/servers/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    );
  }

  deleteServer(id: string) {
    return adminFetch<{ ok: boolean }>(this.realm, `/admin/servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  serverAction(id: string, action: 'start' | 'stop' | 'restart' | 'announce', body: Record<string, unknown> = {}) {
    return adminFetch<{ ok: boolean }>(
      this.realm,
      `/admin/servers/${encodeURIComponent(id)}/${action}`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  updateServerSettings(id: string, patch: Partial<ServerSettings['server']> & { logLevel?: LogLevel }) {
    return adminFetch<{ ok: boolean }>(this.realm, `/admin/servers/${encodeURIComponent(id)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  listWorlds() {
    return adminFetch<{
      items: AdminWorldEntry[];
      capacity: { total: number; loaded: number; capacity: number };
      pocketHosts: { id: string; ready: boolean; loaded: number; capacity: number }[];
    }>(this.realm, '/admin/worlds');
  }

  createPocket(body: {
    template: string;
    name: string;
    owner?: string;
    nodeId?: string;
    startNow?: boolean;
  }) {
    return adminFetch<{ ok: boolean; id: string; started: boolean; node: string }>(
      this.realm,
      '/admin/pockets',
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  startPocket(id: string, nodeId?: string) {
    return adminFetch<{ ok: boolean; node: string }>(
      this.realm,
      `/admin/pockets/${encodeURIComponent(id)}/start`,
      { method: 'POST', body: JSON.stringify(nodeId ? { nodeId } : {}) },
    );
  }

  resetPocket(id: string) {
    return adminFetch<{ ok: boolean }>(
      this.realm,
      `/admin/pockets/${encodeURIComponent(id)}/reset`,
      { method: 'POST' },
    );
  }

  unloadPocket(id: string) {
    return adminFetch<{ ok: boolean }>(this.realm, `/admin/pockets/${encodeURIComponent(id)}/unload`, {
      method: 'POST',
    });
  }

  listPocketTemplates() {
    return adminFetch<{ items: AdminPocketTemplate[] }>(this.realm, '/admin/pocket-templates');
  }

  savePocketTemplate(id: string, tpl: PocketTemplate) {
    return adminFetch<AdminPocketTemplate>(this.realm, `/admin/pocket-templates/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(tpl),
    });
  }

  deletePocketTemplate(id: string) {
    return adminFetch<{ ok: boolean }>(this.realm, `/admin/pocket-templates/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  fetchLogs(target: string, sinceSeq = 0, limit = 200, level?: LogLevel) {
    const q = new URLSearchParams({ target, sinceSeq: String(sinceSeq), limit: String(limit) });
    if (level) q.set('level', level);
    return adminFetch<{ target: string; items: LogEntry[] }>(this.realm, `/admin/logs?${q}`);
  }

  execConsole(target: string, command: string) {
    return adminFetch<AdminConsoleResult>(this.realm, '/admin/console', {
      method: 'POST',
      body: JSON.stringify({ target, command }),
    });
  }

  listAudit(params: {
    search?: string;
    category?: string;
    actor?: string;
    outcome?: string;
    page?: number;
    pageSize?: number;
  }) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') q.set(k, String(v));
    }
    return adminFetch<PaginatedResult<AdminAuditEntry>>(this.realm, `/admin/audit?${q}`);
  }

  openLogStream(
    target: string,
    level: LogLevel,
    onEntry: (target: string, entry: LogEntry) => void,
    onState?: (connected: boolean) => void,
  ): WebSocket {
    const url = new URL('/admin/stream', this.realm.gateway.url);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('token', this.realm.token);
    url.searchParams.set('target', target);
    url.searchParams.set('level', level);
    const ws = new WebSocket(url.toString());
    ws.onopen = () => onState?.(true);
    ws.onclose = () => onState?.(false);
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(String(e.data));
        if (msg.op === 'log' && msg.entry) onEntry(msg.target, msg.entry);
      } catch {
        // Ignore malformed frame
      }
    };
    return ws;
  }
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

export function fmtTime(ts?: number): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
