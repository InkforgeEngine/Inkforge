import type { Point } from '../../../src/engine/terrain';
import type { Route } from './protocol';
import type { Access } from './permissions';
export type ZoneConfig = {
  id: string;
  file: string;
  publicExits?: string[];
  packs?: string[];
  dependencies?: string[];
  channels?: Record<string, string[]>;
  approve?: string[];
};
export type NodeConfig = {
  id: string;
  host: string;
  port: number;
  endpoint: string;
  remoteKeyEnv?: string;
  zones: ZoneConfig[];
};
export type Deployment = {
  realm: string;
  host: string;
  port: number;
  database: string;
  start: string;
  registration: boolean;
  nodes: NodeConfig[];
};
export type State = { zone: string; point?: Point; spawn?: string; yaw?: number };
export type Grant = { lease: string; account: string; state: State; access: Access };
export type AccessUpdate = { lease: string; access: Access | null };
export type Command =
  | { op: 'ready'; version: number; zones: string[] }
  | { op: 'pulse' }
  | { op: 'claim'; ticket: string }
  | { op: 'save' | 'release' | 'transfer'; lease: string; state: State; destination?: State };
export type Result = Grant | Route | true;
export const token = () => crypto.randomUUID() + crypto.randomUUID();
export function makeHeaders(corsOrigin = '*'): Record<string, string> {
  const result: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
