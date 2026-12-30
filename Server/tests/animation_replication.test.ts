import { describe, expect, test } from 'bun:test';
import { animPacket, AnimFlag, readAnim } from '../packages/shared/entity';
import { Op, Reader, version } from '../packages/shared/protocol';
import { AnimationController } from '../../src/engine/animation/controller';

describe('Op.Anim protocol v7 codec', () => {
  test('movement protocol v7 preserves Op.Anim at 15', () => {
    expect(version).toBe(7);
    expect(Op.Anim).toBe(15);
  });

  test('round-trips active playing, held, and inactive packets within bounded size', () => {
    const playing = animPacket({
      index: 42,
      revision: 7,
      active: true,
      playing: true,
      loop: false,
      hold: false,
      clip: 'Chest_Open',
      speed: 1.5,
      phase: 0.25,
      duration: 0.633,
      fade: 0.15,
    });
    expect(playing.byteLength).toBeLessThan(160);
    expect(readAnim(new Reader(playing))).toEqual({
      index: 42,
      revision: 7,
      active: true,
      playing: true,
      loop: false,
      hold: false,
      clip: 'Chest_Open',
      speed: 1.5,
      phase: 0.25,
      duration: expect.closeTo(0.633, 4),
      fade: expect.closeTo(0.15, 4),
    });

    const held = animPacket({
      index: 42,
      revision: 7,
      active: true,
      playing: false,
      loop: false,
      hold: true,
      clip: 'Chest_Open',
      phase: 0.633,
    });
    const decodedHeld = readAnim(new Reader(held));
    expect(decodedHeld.active).toBe(true);
    expect(decodedHeld.playing).toBe(false);
    expect(decodedHeld.hold).toBe(true);
    expect(decodedHeld.clip).toBe('Chest_Open');
    expect(decodedHeld.phase).toBeCloseTo(0.633, 4);

    const stopped = animPacket({
      index: 42,
      revision: 8,
      active: false,
      playing: false,
      loop: false,
      hold: false,
    });
    expect(stopped.byteLength).toBe(11);
    expect(readAnim(new Reader(stopped))).toEqual({
      index: 42,
      revision: 8,
      active: false,
      playing: false,
      loop: false,
      hold: false,
    });
  });

  test('rejects inactive packets with playback flags, trailing bytes, and out-of-range fields', () => {
    const badInactive = new Uint8Array([
      version,
      Op.Anim,
      1, 0, 0, 0,
      1, 0, 0, 0,
      AnimFlag.Playing,
    ]);
    expect(() => readAnim(new Reader(badInactive))).toThrow();

    const valid = animPacket({
      index: 1,
      revision: 1,
      active: false,
      playing: false,
      loop: false,
      hold: false,
    });
    expect(() => readAnim(new Reader(new Uint8Array([...valid, 0])))).toThrow();

    expect(() =>
      animPacket({
        index: 1,
        revision: 1,
        active: true,
        playing: true,
        loop: false,
        hold: false,
        clip: 'a'.repeat(129),
      }),
    ).toThrow();

    expect(() =>
      animPacket({
        index: 1,
        revision: 1,
        active: true,
        playing: true,
        loop: false,
        hold: false,
        clip: 'Walk',
        speed: 99,
      }),
    ).toThrow();
  });

  test('coalesces transitions, restarts bump revision, and late join receives live phase and held pose', () => {
    const dirty = new Map<string, ReturnType<AnimationController['getState']>>();
    const controller = new AnimationController({
      resolveClipDuration: (_, spec) => (spec.clip === 'Chest_Open' ? 1.0 : 0.5),
      onChanged: (id, snap) => {
        dirty.set(id, snap);
      },
    });

    // Two transitions within one tick coalesce to the latest snapshot.
    controller.play('chest', { clip: 'Chest_Close', onComplete: 'hold', owner: 'script' });
    controller.play('chest', { clip: 'Chest_Open', onComplete: 'hold', owner: 'script' });
    expect(dirty.size).toBe(1);
    const first = dirty.get('chest')!;
    expect(first.clip).toBe('Chest_Open');
    expect(first.revision).toBe(2);
    dirty.clear();

    // Ticking mid-clip emits zero packets while playing.
    controller.tick(0.4, () => true);
    expect(dirty.size).toBe(0);

    // Late join snapshot reflects elapsed phase accurately.
    const midSnap = controller.getActiveSnapshots()[0]!;
    const midWire = readAnim(
      new Reader(
        animPacket({
          index: 10,
          revision: midSnap.revision,
          active: midSnap.active,
          playing: midSnap.playing,
          loop: midSnap.loop,
          hold: midSnap.hold,
          clip: midSnap.stateId,
          phase: midSnap.phase,
          duration: midSnap.duration,
          speed: midSnap.speed,
          fade: midSnap.fadeIn,
        }),
      ),
    );
    expect(midWire.playing).toBe(true);
    expect(midWire.hold).toBe(false);
    expect(midWire.phase).toBeCloseTo(0.4, 4);

    // Completing into hold emits one transition snapshot; late join sees held pose.
    controller.tick(0.7, () => true);
    expect(dirty.size).toBe(1);
    const heldSnap = dirty.get('chest')!;
    expect(heldSnap.playing).toBe(false);
    expect(heldSnap.hold).toBe(true);
    expect(heldSnap.phaseOmitted).toBe(true);
    dirty.clear();

    // Explicit same-clip restart bumps revision.
    controller.play('chest', { clip: 'Chest_Open', onComplete: 'hold', owner: 'script' });
    expect(dirty.get('chest')!.revision).toBeGreaterThan(heldSnap.revision);
    expect(dirty.get('chest')!.playing).toBe(true);
    expect(dirty.get('chest')!.phase).toBe(0);

    // Clearing entity emits inactive snapshot with higher revision.
    const prevRev = dirty.get('chest')!.revision;
    controller.clearEntity('chest', 'destroy');
    expect(dirty.get('chest')!.active).toBe(false);
    expect(dirty.get('chest')!.revision).toBeGreaterThan(prevRev);
  });
});
