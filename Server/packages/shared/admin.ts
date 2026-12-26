import type { LogLevel, ServerSettings } from './settings';
import type { WorldStatus } from './protocol';
import type { Access, Permissions, WorldPermissionSet } from './permissions';
import type { PocketTemplate } from './deployment';

export type LogEntry = {
  seq: number;
  timestamp: number;
  level: LogLevel;
  source: string;
  message: string;
};

export type NodeRuntimeMetrics = {
  uptimeMs: number;
  startedAt: number;
  memoryRssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  tickCount: number;
  tickAvgMs: number;
  tickMaxMs: number;
  players: number;
  worlds: number;
  pocketsLoaded: number;
  pocketsCapacity: number;
  logLevel: LogLevel;
  cpuUserMs?: number;
  cpuSystemMs?: number;
};

export type PaginatedResult<T> = {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
};

export type AdminBanRecord = {
  id: number;
  account: string;
  reason: string;
  actor: string;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  revokedBy?: string;
  active: boolean;
};

export type AdminAccountSummary = {
  name: string;
  status: string;
  note?: string;
  roles: string[];
  createdAt?: number;
  lastLoginAt?: number;
  lastSeenAt?: number;
  activeSessions: number;
  online: boolean;
  zone?: string;
  banned: boolean;
  banExpiresAt?: number;
  banReason?: string;
  protected: boolean;
};

import type { AdminAppearanceSummary } from './appearance';

export type AdminAccountDetail = AdminAccountSummary & {
  access: Access;
  appearance?: AdminAppearanceSummary;
  character?: {
    zone: string;
    point?: { x: number; y: number; z: number };
    yaw?: number;
    spawn?: string;
  };
  sessions: { id: string; expiresAt: number }[];
  bans: AdminBanRecord[];
  pocketCount: number;
};

export type AdminPlayerEntry = {
  account: string;
  node: string;
  zone: string;
  zoneName?: string;
  ready: boolean;
  position: { x: number; y: number; z: number };
  yaw: number;
  vitals: Record<string, { current: number; max: number }>;
  sessionDurationMs: number;
  roles: string[];
  protected: boolean;
};

export type AdminGatewayInfo = {
  realm: string;
  version: number;
  uptimeMs: number;
  startedAt: number;
  registration: boolean;
  startZone: string;
  host: string;
  port: number;
  database: string;
  corsOrigin: string;
  logLevel: LogLevel;
  memoryRssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  activeSessions: number;
  connectedPlayers: number;
  totalAccounts: number;
  activeBans: number;
  nodesOnline: number;
  nodesTotal: number;
  worldsOnline: number;
  worldsTotal: number;
  pocketsTotal: number;
  pocketsLoaded: number;
  pocketsCapacity: number;
  settings: ServerSettings['gateway'];
  content: ServerSettings['content'];
  contentStoragePath?: string;
  /** Outer HTTP request limit. Runtime upload changes are enforced with bounded reads; no restart required. */
  contentHttpLimitBytes?: number;
  contentEffectiveUploadLimitBytes?: number;
  logging: ServerSettings['logging'];
  settingsPath?: string;
  realmPath?: string;
  canReload: boolean;
};

export type AdminServerEntry = {
  id: string;
  host: string;
  port: number;
  endpoint: string;
  managed: boolean;
  autoRestart: boolean;
  state: 'online' | 'offline' | 'starting' | 'stopping' | 'unhealthy';
  zones: string[];
  hostedZones: string[];
  players: number;
  lastHeartbeat?: number;
  startedAt?: number;
  uptimeMs: number;
  restartCount: number;
  pocketCapacity: number;
  pocketsLoaded: number;
  pocketIdleSeconds?: number;
  metrics?: NodeRuntimeMetrics;
  lastError?: string;
};

export type AdminWorldEntry = {
  id: string;
  name: string;
  kind: 'zone' | 'dimension' | 'pocket';
  node: string;
  file: string;
  state: WorldStatus;
  loaded: boolean;
  revision: number;
  authoredHash?: string;
  endsAt?: number;
  reason?: string;
  players: number;
  editors: number;
  dirty: boolean;
  permissions: WorldPermissionSet;
  owner?: string;
  collaborators?: string[];
  template?: string;
  collective?: string;
  limits?: { entities: number; scripts: number; scale: number; maxAssetBytes?: number };
};

export type AdminPocketTemplate = PocketTemplate & { id: string; instanceCount: number };

export type AdminAuditEntry = {
  id: number;
  timestamp: number;
  actor: string;
  category: string;
  action: string;
  target: string;
  reason?: string;
  outcome: 'ok' | 'denied' | 'error';
  details?: Record<string, unknown>;
};

export type AdminOverview = {
  gateway: AdminGatewayInfo;
  servers: AdminServerEntry[];
  worlds: AdminWorldEntry[];
  recentAudit: AdminAuditEntry[];
  roles: Record<string, Permissions>;
};

export type AdminConsoleResult = {
  ok: boolean;
  target: string;
  output: string;
  lines?: string[];
  error?: string;
};

export type AdminOverviewLite = Pick<AdminOverview, 'gateway' | 'servers' | 'worlds' | 'recentAudit'>;
