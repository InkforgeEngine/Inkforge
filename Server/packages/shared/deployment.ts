import type { Point } from '../../../src/engine/terrain';
import type { ModelRepresentation } from '../../../src/engine/representation';
import type { Ref } from '../../../src/resources/catalog';
import type { Route } from './protocol';
import type { Access, WorldPermissionSet, WorldSpaceConfig } from './permissions';
import type { WorldStatus } from './protocol';
import type { LogEntry, NodeRuntimeMetrics } from './admin';
import type { LogLevel, ServerSettings } from './settings';
export type ZoneConfig = {
  id: string;
  file: string;
  publicExits?: string[];
  packs?: string[];
  dependencies?: string[];
  channels?: Record<string, string[]>;
  space?: WorldSpaceConfig;
};
export type NodeConfig = {
  id: string;
  host: string;
  port: number;
  endpoint: string;
  remoteKeyEnv?: string;
  zones: ZoneConfig[];
  spaces?: ZoneConfig[];
  pocketHost?: { capacity: number; idleSeconds: number };
};
export type PocketTemplate = {
  name: string;
  preset: import('../../../src/engine/world').Preset;
  extent: number;
  createPermission: string;
  source?: string;
  collective?: boolean;
  maxOwned: number;
  allowTerrain?: boolean;
  allowGeometry?: boolean;
  limits: WorldSpaceConfig['limits'] & { sections?: number };
  minY?: number;
  maxY?: number;
};
export type Deployment = {
  pocketDimensions?: { collectives?: Record<string, string>; templates: Record<string, PocketTemplate> };
  realm: string;
  host: string;
  port: number;
  database: string;
  start: string;
  registration: boolean;
  nodes: NodeConfig[];
};
export type State = { zone: string; point?: Point; spawn?: string; yaw?: number };
export type Grant = {
  lease: string;
  account: string;
  state: State;
  access: Access;
  playerData?: Record<string, unknown>;
  appearanceId?: string | null;
  appearanceCleared?: boolean;
};
export type AuthorGrant = {
  account: string;
  zone: string;
  access: Access;
  permissions: WorldPermissionSet;
  space?: WorldSpaceConfig;
  /** Gateway-issued token authorizing this editor session to save authored revisions. */
  saveToken?: string;
};
export type AccessUpdate = { lease: string; appearanceId: string | null } | { lease: string; access: Access | null };
export type WorldStatEntry = { players: number; editors: number; dirty: boolean };
export type Command =
  | { op: 'prepareTravel'; lease: string; zone: string }
  | { op: 'ready'; capacity?: number; version: number; zones: string[] }
  | { op: 'appearanceInterest'; lease: string; targets: string[] }
  | { op: 'pulse' }
  | { op: 'claim'; ticket: string }
  | { op: 'claimAuthor'; ticket: string }
  | { op: 'leaveAuthor'; saveToken: string }
  | { op: 'draftReset'; zone: string }
  | {
      op: 'save' | 'release' | 'transfer' | 'adminTransfer';
      lease: string;
      state: State;
      destination?: State;
      playerData?: Record<string, unknown>;
    }
  | {
      op: 'establishAppearance';
      lease: string;
      representation: ModelRepresentation;
      dependencies: Ref[];
    }
  | {
      op: 'registerEntityAppearance';
      worldId: string;
      worldRevision: string;
      representation: ModelRepresentation;
      dependencies: Ref[];
    }
  | { op: 'worldSaved'; zone: string; revision: number; authoredHash: string }
  | { op: 'worldStats'; stats: Record<string, WorldStatEntry> }
  | { op: 'nodeMetrics'; metrics: NodeRuntimeMetrics }
  | { op: 'nodeLog'; entries: LogEntry[] };
export type NodeAction =
  | {
      op: 'mountPocket';
      config: ZoneConfig;
      state: WorldStatus;
      revision: number;
      endsAt?: number;
      reason?: string;
    }
  | { op: 'unmountPocket'; zone: string }
  | { op: 'syncPocketHost'; pocketHost: { capacity: number; idleSeconds: number } | null }
  | { op: 'announce'; zone: string; message: string; state?: WorldStatus; remainingSeconds?: number }
  | { op: 'enterMaintenance'; zone: string; reason: string }
  | { op: 'bringOnline'; zone: string }
  | { op: 'maintenanceList'; zones: string[] }
  | {
      op: 'lifecycleSync';
      zone: string;
      state: WorldStatus;
      revision: number;
      authoredHash?: string;
      endsAt?: number;
      reason?: string;
    }
  | {
      op: 'authorAccess';
      account: string;
      zone: string;
      permissions: WorldPermissionSet | null;
      access?: Access;
    }
  | { op: 'adminPlayers' }
  | { op: 'adminKick'; account: string; reason: string }
  | { op: 'adminKill'; account: string; actor: string; reason?: string }
  | {
      op: 'adminMessage';
      account?: string;
      text: string;
      sender: string;
      channel?: 'system' | 'whisper';
    }
  | { op: 'adminTeleport'; account: string; destination: State }
  | { op: 'adminLogs'; sinceSeq?: number; limit?: number; level?: LogLevel }
  | { op: 'adminConsole'; actor: string; command: string; access: Access }
  | { op: 'adminMetrics' }
  | { op: 'adminSettings'; patch: Partial<ServerSettings['server']> & { logLevel?: LogLevel } }
  | { op: 'adminShutdown'; reason: string };
export type NodeActionResult = {
  ok?: boolean;
  revision?: number;
  authoredHash?: string;
  environmentRevision?: string;
  diagnostics?: string[];
  error?: string;
  data?: unknown;
};
export type Result = Grant | AuthorGrant | Route | { appearanceId: string | null } | true;
export const token = () => crypto.randomUUID() + crypto.randomUUID();
export function makeHeaders(corsOrigin = '*'): Record<string, string> {
  const result: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, content-type, x-inkforge-sha256',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
    'Cache-Control': 'no-store',
  };
  if (corsOrigin) result['Access-Control-Allow-Origin'] = corsOrigin;
  return result;
}
export function makeReply(corsOrigin = '*') {
  const h = makeHeaders(corsOrigin);
  return (data: unknown, status = 200) => Response.json(data, { headers: h, status });
}
export const headers = makeHeaders('*');
export const reply = makeReply('*');
export const bearer = (req: Request) =>
  req.headers.get('authorization')?.match(/^Bearer ([\w.-]+)$/)?.[1];
export function origin(host: string, port: number) {
  return 'http://' + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' + port;
}

export function expandLocations(node: NodeConfig) {
  node.zones = [...(node.zones ?? []), ...(node.spaces ?? [])];
  delete node.spaces;
}
