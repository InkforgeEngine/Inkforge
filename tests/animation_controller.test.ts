import { describe, expect, test } from 'bun:test';
import { AnimationController } from '../src/engine/animation/controller';
import { LocomotionTracker } from '../src/engine/animation/locomotion';
import { validateAnimationProfile } from '../src/engine/animation/profile';

describe('AnimationController & LocomotionTracker', () => {
  test('wooden chest transitions Closed -> Opening -> Held Open -> Closing -> Held Closed with exact-once completion', () => {
    const chestProfile = validateAnimationProfile({
      format: 1,
      default: 'closed',
      clips: [
        { id: 'closed', clip: 'Chest_Closed', loop: false, onComplete: 'hold' },
        { id: 'open', clip: 'Chest_Open', loop: false, onComplete: 'hold' },
        { id: 'close', clip: 'Chest_Close', loop: false, onComplete: 'hold' },
      ],
    });
    const durations: Record<string, number> = {
      Chest_Closed: 0.333,
      Chest_Open: 0.633,
      Chest_Close: 0.5,
    };
    const completed: string[] = [];
    const interrupted: string[] = [];
    const changes: Array<{ clip?: string; playing: boolean; hold: boolean; rev: number }> = [];

    const controller = new AnimationController({
      resolveProfile: () => chestProfile,
      resolveClipDuration: (_, spec) => durations[spec.clip],
      onComplete: (_, clip) => completed.push(clip),
      onInterrupted: (_, clip, reason) => interrupted.push(`${clip}:${reason}`),
      onChanged: (_, snap) =>
        changes.push({ clip: snap.clip, playing: snap.playing, hold: snap.hold, rev: snap.revision }),
    });

    // Initial Closed pose
    expect(controller.play('chest', { state: 'closed', owner: 'default' })).toBe(true);
    controller.tick(0.5, () => true);
    expect(controller.getState('chest')?.hold).toBe(true);
    expect(controller.getState('chest')?.playing).toBe(false);
    expect(completed).toEqual(['Chest_Closed']);

    // Open chest via script interaction
    expect(controller.play('chest', { state: 'open', owner: 'script' })).toBe(true);
    controller.tick(0.3, () => true);
    expect(controller.getState('chest')?.playing).toBe(true);
    expect(controller.getState('chest')?.hold).toBe(false);
    controller.tick(0.4, () => true);
    // Natural completion fires EXACTLY once even when ticking further in held pose.
    controller.tick(1.0, () => true);
    expect(completed).toEqual(['Chest_Closed', 'Chest_Open']);
    expect(controller.getState('chest')?.hold).toBe(true);
    expect(controller.getState('chest')?.playing).toBe(false);
    expect(controller.getState('chest')?.clip).toBe('Chest_Open');
    expect(interrupted).toEqual([]);

    // Close chest and hold closed
    expect(controller.play('chest', { state: 'close', owner: 'script' })).toBe(true);
    controller.tick(0.6, () => true);
    expect(completed).toEqual(['Chest_Closed', 'Chest_Open', 'Chest_Close']);
    expect(controller.getState('chest')?.hold).toBe(true);
    expect(controller.getState('chest')?.clip).toBe('Chest_Close');
    expect(changes.length).toBe(6);
  });

  test('return completion restores profile default and avoids stuck one-shot clips', () => {
    const profile = validateAnimationProfile({
      format: 1,
      default: 'idle',
      clips: [
        { id: 'idle', clip: 'Idle_Loop', loop: true },
        { id: 'hit', clip: 'Hit_Chest', loop: false, onComplete: 'return' },
      ],
    });
    const completed: string[] = [];
    const controller = new AnimationController({
      resolveProfile: () => profile,
      resolveClipDuration: (_, spec) => (spec.clip === 'Hit_Chest' ? 0.5 : 2.5),
      onComplete: (_, clip) => completed.push(clip),
    });

    controller.play('hero', { state: 'hit', speed: 2, owner: 'script' });
    // 0.5s intrinsic at speed 2 => 0.25s wall duration.
    controller.tick(0.24, () => true);
    expect(controller.getState('hero')?.clip).toBe('Hit_Chest');
    controller.tick(0.02, () => true);
    expect(completed).toEqual(['Hit_Chest']);
    expect(controller.getState('hero')?.stateId).toBe('idle');
    expect(controller.getState('hero')?.owner).toBe('default');
  });

  test('explicit durationSec is wall-clock time and never double-applies speed', () => {
    const completed: string[] = [];
    const controller = new AnimationController({
      resolveClipDuration: () => 2.0,
      onComplete: (_, clip) => completed.push(clip),
    });
    controller.play('prop', { clip: 'Spin', speed: 4, durationSec: 1.0, owner: 'script' });
    controller.tick(0.9, () => true);
    expect(completed).toEqual([]);
    controller.tick(0.2, () => true);
    expect(completed).toEqual(['Spin']);
  });

  test('ownership arbitration: script interrupts AI with event; locomotion never overwrites AI/script/held', () => {
    const interrupted: Array<{ clip: string; reason: string; token?: string }> = [];
    const controller = new AnimationController({
      resolveClipDuration: () => 1.0,
      onInterrupted: (_, clip, reason, slot) => interrupted.push({ clip, reason, token: slot.token }),
    });

    expect(controller.play('npc', { clip: 'Attack', owner: 'ai', token: 'tok-1' })).toBe(true);
    // Locomotion cannot preempt AI.
    expect(controller.play('npc', { clip: 'Walk', owner: 'locomotion', loop: true })).toBe(false);
    expect(controller.getState('npc')?.clip).toBe('Attack');

    // Script preempts AI and emits interruption so AI step can settle cleanly.
    expect(controller.play('npc', { clip: 'Wave', owner: 'script', token: 'tok-2' })).toBe(true);
    expect(interrupted).toEqual([{ clip: 'Attack', reason: 'replace', token: 'tok-1' }]);

    // Stale AI token stop is ignored.
    expect(controller.stop('npc', { token: 'tok-1' })).toBe(false);
    expect(controller.getState('npc')?.clip).toBe('Wave');
  });

  test('locomotion derives strictly from actual physical displacement, not intent', () => {
    const profile = validateAnimationProfile({
      format: 1,
      default: 'idle',
      clips: [
        { id: 'idle', clip: 'Idle_Loop', loop: true },
        { id: 'walk', clip: 'Walk_Loop', loop: true },
        { id: 'run', clip: 'Sprint_Loop', loop: true },
      ],
    });
    const controller = new AnimationController({ resolveProfile: () => profile });
    const locomotion = new LocomotionTracker();

    // Seed position
    locomotion.update('npc', { x: 0, y: 0, z: 0 }, 0.05, profile, controller);
    // Stationary NPC stays idle
    locomotion.update('npc', { x: 0, y: 0, z: 0 }, 0.5, profile, controller);
    expect(controller.getState('npc')?.stateId).toBe('idle');

    // Walk at 2 m/s
    locomotion.update('npc', { x: 1, y: 0, z: 0 }, 0.5, profile, controller);
    expect(controller.getState('npc')?.stateId).toBe('walk');

    // Run at 6 m/s
    locomotion.update('npc', { x: 4, y: 0, z: 0 }, 0.5, profile, controller);
    expect(controller.getState('npc')?.stateId).toBe('run');

    // Stop -> back to idle
    locomotion.update('npc', { x: 4, y: 0, z: 0 }, 0.5, profile, controller);
    expect(controller.getState('npc')?.stateId).toBe('idle');
  });

  test('exports clip-space phase with speed/startPhase, omits phase on hold, promotes owner without restart, and skips onInterrupted for completed stop', () => {
    const interrupted: string[] = [];
    const changed: Array<{ rev: number; phase: number; phaseOmitted?: boolean; owner?: string }> = [];
    const controller = new AnimationController({
      resolveClipDuration: () => 4.0,
      onInterrupted: (_, clip, reason) => interrupted.push(`${clip}:${reason}`),
      onChanged: (_, snap) =>
        changed.push({
          rev: snap.revision,
          phase: snap.phase,
          phaseOmitted: snap.phaseOmitted,
          owner: snap.owner,
        }),
    });

    // speed=2, startPhase=0.5 on 4s clip -> wall duration = (4 - 0.5) / 2 = 1.75s
    controller.play('hero', {
      clip: 'Attack',
      speed: 2,
      startPhase: 0.5,
      onComplete: 'hold',
      owner: 'default',
    });
    // Promoting owner on same playing clip with restart=false keeps revision unchanged.
    const revBefore = controller.getState('hero')!.revision;
    controller.play('hero', {
      clip: 'Attack',
      owner: 'locomotion',
      restart: false,
    });
    expect(controller.getState('hero')!.revision).toBe(revBefore);
    expect(controller.getState('hero')!.owner).toBe('locomotion');

    // After 0.5s wall time, clip-space phase is 0.5 + 0.5 * 2 = 1.5s.
    controller.tick(0.5, () => true);
    expect(controller.getState('hero')!.phase).toBeCloseTo(1.5, 4);

    // Completing into hold omits phase so renderer clamps to end of clip.
    controller.tick(1.5, () => true);
    const held = controller.getState('hero')!;
    expect(held.hold).toBe(true);
    expect(held.phaseOmitted).toBe(true);

    // Stopping an already-completed held animation must NOT emit onInterrupted.
    controller.stop('hero');
    expect(interrupted).toEqual([]);

    // Revision seeding keeps monotonic revisions across reload.
    controller.seedRevisions(new Map([['hero', 50]]));
    expect(controller.getRevision('hero')).toBe(50);
  });
});
