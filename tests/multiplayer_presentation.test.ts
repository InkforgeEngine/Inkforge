import { describe, expect, test } from 'bun:test';
import { Presentation } from '../src/multiplayer/presentation';

const pose = (x: number, yaw = 0) => ({ x, y: 0, z: 0, yaw });
function setup() {
  let ms = 0;
  const p = new Presentation(() => ms);
  return {
    p,
    elapse: (seconds: number) => {
      ms += seconds * 1000;
      p.advance(seconds);
    },
  };
}

describe('multiplayer presentation', () => {
  test('sparse NPC motion interpolates at its observed cadence, then holds when updates end', () => {
    const { p, elapse } = setup();
    for (let tick = 0; tick <= 120; tick++) {
      if (tick % 6 === 0) p.push('n:scout', tick, pose(tick * 0.2));
      elapse(0.05);
      if (tick >= 60) expect(p.sample('n:scout')!.speed).toBeCloseTo(4);
    }
    expect(p.diagnostics.bufferMs).toBeCloseTo(350);
    expect(p.diagnostics.jitterMs).toBeCloseTo(0);
    elapse(1);
    expect(p.sample('n:scout')).toMatchObject({ x: 24, speed: 0 });
  });
  test('batched snapshots cannot rewind playback or leave a starved actor running', () => {
    const { p, elapse } = setup();
    let x = 0;
    for (let tick = 0; tick <= 24; tick++) {
      if (tick % 3 === 0) {
        for (let i = Math.max(0, tick - 2); i <= tick; i++) {
          p.push('n:1', i, pose(i / 4));
          p.push('p:2', i, pose(i / 4));
        }
      }
      for (let frame = 0; frame < 3; frame++) {
        elapse(1 / 60);
        const sample = p.sample('n:1')!;
        expect(sample.x).toBeGreaterThanOrEqual(x);
        expect(sample).toEqual(p.sample('p:2')!);
        x = sample.x;
      }
    }
    elapse(1);
    expect(p.sample('n:1')).toMatchObject({ x: 6, speed: 0 });
    p.push('p:2', 25, pose(5), true);
    expect(p.sample('p:2')).toMatchObject({ x: 5, speed: 0 });
    p.reset();
    expect(p.diagnostics.snapshotCount).toBe(0);
  });
  test('interpolates timestamped snapshots and wraps yaw on the short arc', () => {
    const { p, elapse } = setup();
    p.push('p:2', 0, pose(0, Math.PI - 0.1));
    elapse(0.1);
    p.push('p:2', 2, pose(2, -Math.PI + 0.1));
    elapse(0.1);
    p.push('p:2', 4, pose(4, -Math.PI + 0.3));
    elapse(0.1);
    p.push('p:2', 6, pose(6, -Math.PI + 0.5));
    // At the default 100 ms delay, tick 4 is the presentation time.
    const sample = p.sample('p:2')!;
    expect(sample.x).toBeCloseTo(4);
    expect(sample.yaw).toBeCloseTo(-Math.PI + 0.3);
    expect(sample.speed).toBeCloseTo(20);
  });

  test('sorts late snapshots, replaces duplicate ticks, and removes histories', () => {
    const { p, elapse } = setup();
    p.push('n:3', 8, pose(8));
    p.push('n:3', 4, pose(4));
    p.push('n:3', 8, pose(10));
    elapse(0.2);
    p.push('n:3', 12, pose(12));
    expect(p.sample('n:3')?.x).toBeGreaterThanOrEqual(4);
    p.remove('n:3');
    expect(p.sample('n:3')).toBeUndefined();
  });

  test('bounds history and reports arrival jitter separately from RTT', () => {
    const { p, elapse } = setup();
    p.pong(140, 0);
    expect(p.diagnostics.rttMs).toBe(140);
    expect(p.diagnostics.jitterMs).toBe(0);
    for (let tick = 0; tick < 40; tick++) {
      elapse(tick % 2 ? 0.08 : 0.02);
      p.push('p:1', tick, pose(tick));
    }
    expect(p.diagnostics.snapshotCount).toBe(12);
    expect(p.diagnostics.jitterMs).toBeGreaterThan(0);
    expect(p.diagnostics.bufferMs).toBeLessThanOrEqual(400);
  });

  test('smooths local prediction and decays reconciliation without moving simulation state', () => {
    const { p, elapse } = setup();
    p.predicted({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
    expect(p.local({ x: 1, y: 0, z: 0 }, 0)).toEqual({ x: 0, y: 0, z: 0 });
    expect(p.local({ x: 1, y: 0, z: 0 }, 1)).toEqual({ x: 1, y: 0, z: 0 });

    p.reconcile({ x: 1, y: 0, z: 0 }, { x: 0.8, y: 0, z: 0 }, false);
    expect(p.local({ x: 0.8, y: 0, z: 0 }, 1).x).toBeCloseTo(1);
    elapse(0.12);
    expect(p.local({ x: 0.8, y: 0, z: 0 }, 1).x).toBeCloseTo(0.8 + 0.2 / Math.E);
    p.predicted({ x: 0.8, y: 0, z: 0 }, { x: 0.8, y: 0, z: 0 });
    expect(p.local({ x: 0.8, y: 0, z: 0 }, 1).x).toBeCloseTo(0.8 + 0.2 / Math.E);
    p.reconcile({ x: 0.8, y: 0, z: 0 }, { x: 20, y: 0, z: 0 }, false);
    expect(p.local({ x: 20, y: 0, z: 0 }, 1).x).toBe(20);
    p.reconcile({ x: 20, y: 0, z: 0 }, { x: 19, y: 0, z: 0 }, true);
    expect(p.local({ x: 19, y: 0, z: 0 }, 1).x).toBe(19);
  });

  test('steady RTT does not become jitter and playout clock never rewinds on pong', () => {
    const { p, elapse } = setup();
    p.pong(120, 0);
    p.push('p:9', 0, pose(0));
    for (let tick = 1; tick <= 6; tick++) {
      elapse(0.05);
      p.push('p:9', tick, pose(tick));
      p.pong(120, tick);
    }
    const before = p.sample('p:9')!.x;
    expect(p.diagnostics.jitterMs).toBeCloseTo(0);
    elapse(0.05);
    p.pong(120, 5);
    expect(p.sample('p:9')!.x).toBeGreaterThanOrEqual(before);
  });

  test('holds through sparse snapshots and stopped snapshots, and snaps large discontinuities', () => {
    const { p, elapse } = setup();
    p.push('n:5', 0, pose(0));
    elapse(0.3);
    p.push('n:5', 6, pose(0));
    elapse(0.3);
    expect(p.sample('n:5')).toMatchObject({ x: 0, speed: 0 });
    elapse(0.2);
    p.push('n:5', 16, pose(20));
    expect(p.sample('n:5')).toMatchObject({ x: 20, speed: 0 });
    expect(p.diagnostics.extrapolatedMs).toBe(0);
  });
});
