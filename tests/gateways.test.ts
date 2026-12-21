import { expect, test } from 'bun:test';
import { parseGateways } from '../src/multiplayer/gateways';

test('desktop and bundled lists use distinct gateway origins and explicit script approvals', () => {
  const entry = { name: 'Local', url: 'http://127.0.0.1:7310/' };
  expect(parseGateways([entry])).toEqual([
    { name: 'Local', url: 'http://127.0.0.1:7310', approvedScripts: [] },
  ]);
  for (const list of [
    [],
    [entry, entry],
    [{ ...entry, url: 'file:///map' }],
    [{ ...entry, url: 'https://example.org/path' }],
    [{ ...entry, approvedScripts: ['*'] }],
  ]) {
    expect(() => parseGateways(list)).toThrow();
  }
});
