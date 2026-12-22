import { expect, test } from 'bun:test';
import { normalizeGateway, parseGateways } from '../src/multiplayer/gateways';

test('desktop and bundled lists require distinct valid gateway origins', () => {
  const entry = { name: 'Local', url: 'http://127.0.0.1:7310/' };
  expect(parseGateways([entry])).toEqual([{ name: 'Local', url: 'http://127.0.0.1:7310' }]);
  expect(parseGateways([], { allowEmpty: true })).toEqual([]);
  for (const list of [
    [],
    [entry, entry],
    [{ ...entry, url: 'file:///map' }],
    [{ ...entry, url: 'https://example.org/path' }],
  ]) {
    expect(() => parseGateways(list)).toThrow();
  }
});

test('normalizeGateway prepends http scheme and validates origin', () => {
  expect(normalizeGateway({ name: '  Svalbard ', url: 'play.example.com:7310/' })).toEqual({
    name: 'Svalbard',
    url: 'http://play.example.com:7310',
  });
  expect(normalizeGateway({ name: 'Prod', url: 'https://realm.example.org/' })).toEqual({
    name: 'Prod',
    url: 'https://realm.example.org',
  });
  expect(() => normalizeGateway({ name: ' ', url: 'http://127.0.0.1:7310' })).toThrow();
  expect(() => normalizeGateway({ name: 'Bad', url: 'file:///map' })).toThrow();
  expect(() => normalizeGateway({ name: 'Bad', url: 'https://example.org/subpath' })).toThrow();
});
