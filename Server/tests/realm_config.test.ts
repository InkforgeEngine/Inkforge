import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Realm } from '../packages/gateway/realm';
import type { Deployment } from '../packages/shared/deployment';

function deployment(): Deployment {
  return {
    realm: 'config-test',
    host: '127.0.0.1',
    port: 7310,
    database: ':memory:',
    start: 'alpha',
    registration: false,
    nodes: [
      {
        id: 'west',
        host: '127.0.0.1',
        port: 7311,
        endpoint: 'http://127.0.0.1:7311',
        zones: [{ id: 'alpha', file: 'alpha.inkforge' }],
      },
      {
        id: 'east',
        host: '127.0.0.1',
        port: 7312,
        endpoint: 'http://127.0.0.1:7312',
        zones: [{ id: 'beta', file: 'beta.inkforge' }],
      },
    ],
  };
}

test('realm configuration rejects duplicate zone IDs across nodes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-realm-config-'));
  try {
    const config = deployment();
    const realm = new Realm(config, { dataDir: dir });
    expect(realm.zoneConfigs.has('alpha')).toBe(true);
    expect(realm.zoneConfigs.has('beta')).toBe(true);
    expect(() => new Realm(deployment(), { dataDir: dir })).not.toThrow();
    config.nodes[1]!.zones.push({ id: 'alpha', file: 'alpha.inkforge' });
    expect(() => new Realm(config, { dataDir: dir })).toThrow('Duplicate zone id: alpha');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
