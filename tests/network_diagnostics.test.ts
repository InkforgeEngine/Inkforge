import { expect, test } from 'bun:test';
import { formatRate, networkRatePolyline } from '../src/editor/NetworkDiagnosticsPanel';

test('network traffic rates use readable byte units', () => {
  expect(formatRate(0)).toBe('0 B/s');
  expect(formatRate(1536)).toBe('1.5 KB/s');
  expect(formatRate(2 * 1024 * 1024)).toBe('2.00 MB/s');
  expect(formatRate(undefined)).toBe('—');
});

test('traffic graph shares a scale between incoming and outgoing series', () => {
  const samples = [
    { at: 0, incoming: 10, outgoing: 100 },
    { at: 1, incoming: 100, outgoing: 10 },
  ];
  expect(networkRatePolyline(samples, 'incoming')).toBe('0,50.9 280,5');
  expect(networkRatePolyline(samples, 'outgoing')).toBe('0,5 280,50.9');
  expect(networkRatePolyline([], 'incoming')).toBe('');
});
