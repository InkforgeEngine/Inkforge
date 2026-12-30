import { expect, test } from 'bun:test';
import { GameplayTraffic } from '../src/multiplayer/traffic';

test('gameplay traffic counts UTF-8 and binary payloads and ages out bursts without more traffic', () => {
  let ms = 0;
  const traffic = new GameplayTraffic(() => ms);
  traffic.record('in', '雪');
  traffic.record('out', new Uint8Array(19));
  ms = 150;
  traffic.record('in', new ArrayBuffer(35));
  ms = 350;
  expect(traffic.snapshot()).toEqual({
    incomingPacketsPerSecond: 2,
    outgoingPacketsPerSecond: 1,
    incomingBytesPerSecond: 38,
    outgoingBytesPerSecond: 19,
    lastPacketAgeMs: 200,
  });
  ms = 1000;
  expect(traffic.snapshot()).toMatchObject({ incomingBytesPerSecond: 35, outgoingPacketsPerSecond: 0 });
  ms = 1650;
  expect(traffic.snapshot()).toMatchObject({ incomingPacketsPerSecond: 0, lastPacketAgeMs: 1500 });
  for (let i = 0; i < 2000; i++) traffic.record('out', new Uint8Array(10));
  expect(traffic.snapshot().outgoingBytesPerSecond).toBe(20000);
  ms += 1000;
  traffic.record('out', new Uint8Array(5));
  expect(traffic.snapshot().outgoingBytesPerSecond).toBe(5);
});
