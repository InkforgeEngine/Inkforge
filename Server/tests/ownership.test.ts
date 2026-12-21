import { test, expect } from 'bun:test';
import { Realm, type NodeLink } from '../packages/gateway/realm';
import type { Grant, NodeConfig } from '../packages/shared/deployment';
import { version, type Route } from '../packages/shared/protocol';

test('leases fence stale writes and unclaimed transfers resume from the committed source', async () => {
  const config: NodeConfig = {
    id: 'west',
    host: '127.0.0.1',
    port: 7311,
    endpoint: 'http://127.0.0.1:7311',
    zones: ['a', 'b'].map((id) => ({ id, file: id })),
  };
  const realm = new Realm({
    realm: 'one',
    host: '127.0.0.1',
    port: 7310,
    database: ':memory:',
    registration: true,
    start: 'a',
    nodes: [config],
  });
  const link = { data: { config, last: Date.now(), ready: false } } as NodeLink;
  realm.nodes.set(config.id, link);
  const expire = () => {
    const now = Date.now() + 16000;
    link.data.last = now;
    realm.sweep(now);
  };
  const claim = (route: Route) => realm.handle(link, { op: 'claim', ticket: route.ticket }) as Grant;
  try {
    const { session } = await realm.authenticate('acct', crypto.randomUUID(), true);
    expect(() => realm.enter(session)).toThrow();
    realm.handle(link, { op: 'ready', version, zones: ['a', 'b'] });
    const pending = realm.enter(session);
    expire();
    expect(() => claim(pending)).toThrow();
    const { lease } = claim(realm.enter(session));
    const state = { zone: 'a', point: { x: 3, y: 1, z: 9 } };
    expect(() => realm.handle(link, { op: 'save', lease, state: { zone: 'b' } })).toThrow();
    const route = realm.handle(link, {
      op: 'transfer',
      lease,
      state,
      destination: { zone: 'b' },
    }) as Route;
    expect(route.zone).toBe('b');
    expect(() => realm.enter(session)).toThrow();
    expect(() => realm.handle(link, { op: 'release', lease, state })).toThrow();
    expire();
    const reconnect = claim(realm.enter(session));
    expect(reconnect.state).toEqual(state);
    expect(() => claim(route)).toThrow();
    realm.handle(link, { op: 'release', lease: reconnect.lease, state });
    link.data.last = Date.now() + 3600001;
    realm.sweep(link.data.last);
    expect(() => realm.enter(session)).toThrow();
  } finally {
    realm.close();
  }
});
