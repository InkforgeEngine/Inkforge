import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { ENGINE_INFO } from '../src/config';
import { Modes } from '../src/engine/access';
import { Session } from '../src/engine/session';
import { defaults } from '../src/engine/terrain';
import { makeZone } from '../src/engine/world';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { uiStore } from '../src/ui/declarative/store';
import { InputArbiter, inputArbiter } from '../src/ui/inputArbiter';

const sceneLua = readFileSync(join(import.meta.dir, '../src/scripting/lua/engine/scene.lua'), 'utf8');

function makeStubStore(): ConstructorParameters<typeof Session>[4] {
  return {
    list: async () => [],
    load: async () => null,
    save: async () => {},
    remove: async () => {},
  } as unknown as ConstructorParameters<typeof Session>[4];
}

describe('InputArbiter dynamic context stack', () => {
  afterEach(() => {
    inputArbiter.reset();
  });

  test('passive and interactive HUDs never block gameplay inputs', () => {
    const arbiter = new InputArbiter();
    let released = 0;
    arbiter.setMovementReleaseHandler(() => {
      released += 1;
    });

    arbiter.push({ id: 'hud:timer', kind: 'passive-hud' });
    arbiter.push({ id: 'hud:toolbar', kind: 'interactive-hud' });

    expect(arbiter.hasModal()).toBe(false);
    expect(arbiter.blocksMovement()).toBe(false);
    expect(arbiter.blocksGameplayHotkeys()).toBe(false);
    expect(arbiter.blocksHotbar()).toBe(false);
    expect(arbiter.blocksChatShortcut()).toBe(false);
    expect(released).toBe(0);
    expect(arbiter.handleEscape()).toBe('unhandled');
  });

  test('modal blocks gameplay inputs and releases movement once on entry', () => {
    const arbiter = new InputArbiter();
    let released = 0;
    arbiter.setMovementReleaseHandler(() => {
      released += 1;
    });

    arbiter.push({ id: 'modal:crucible', kind: 'modal', dismissible: true, onDismiss: () => {} });

    expect(arbiter.hasModal()).toBe(true);
    expect(arbiter.blocksMovement()).toBe(true);
    expect(arbiter.blocksGameplayHotkeys()).toBe(true);
    expect(arbiter.blocksHotbar()).toBe(true);
    expect(arbiter.blocksChatShortcut()).toBe(true);
    expect(released).toBe(1);

    // Re-pushing the same modal id does not double-release movement.
    arbiter.push({ id: 'modal:crucible', kind: 'modal', dismissible: true, onDismiss: () => {} });
    expect(released).toBe(1);

    arbiter.pop('modal:crucible');
    expect(arbiter.hasModal()).toBe(false);
    expect(arbiter.blocksMovement()).toBe(false);
  });

  test('Escape dismisses the topmost active context in activation order', () => {
    const arbiter = new InputArbiter();
    const closed: string[] = [];

    arbiter.push({
      id: 'builtin:journal',
      kind: 'non-modal-panel',
      dismissible: true,
      onDismiss: () => {
        closed.push('journal');
        arbiter.pop('builtin:journal');
      },
    });
    arbiter.push({
      id: 'builtin:dialogue',
      kind: 'modal',
      dismissible: true,
      onDismiss: () => {
        closed.push('dialogue');
        arbiter.pop('builtin:dialogue');
      },
    });
    arbiter.push({
      id: 'builtin:chat-input',
      kind: 'keyboard-control',
      dismissible: true,
      onDismiss: () => {
        closed.push('chat');
        arbiter.pop('builtin:chat-input');
      },
    });

    expect(arbiter.handleEscape()).toBe('dismissed');
    expect(arbiter.handleEscape()).toBe('dismissed');
    expect(arbiter.handleEscape()).toBe('dismissed');
    expect(arbiter.handleEscape()).toBe('unhandled');
    expect(closed).toEqual(['chat', 'dialogue', 'journal']);
  });

  test('non-dismissible modal routes Escape to system menu so players cannot be trapped', () => {
    const arbiter = new InputArbiter();
    arbiter.push({ id: 'ui:forced-modal', kind: 'modal', dismissible: false });
    expect(arbiter.handleEscape()).toBe('open-system-menu');
  });

  test('reset clears authored contexts while preserving system-overlay', () => {
    const arbiter = new InputArbiter();
    arbiter.push({ id: 'sys:pause', kind: 'system-overlay' });
    arbiter.push({ id: 'hud:timer', kind: 'passive-hud' });
    arbiter.push({ id: 'ui:modal', kind: 'modal', dismissible: true });

    arbiter.reset();
    expect(arbiter.list().map((e) => e.id)).toEqual(['sys:pause']);
    expect(arbiter.handleEscape()).toBe('unhandled');
  });

  test('captures and restores activeElement focus when modal closes', () => {
    const prevDoc = globalThis.document;
    let focusedCount = 0;
    const mockButton = {
      isConnected: true,
      focus: () => {
        focusedCount += 1;
      },
    } as unknown as HTMLElement;
    const mockBody = {} as HTMLElement;

    globalThis.document = {
      activeElement: mockButton,
      body: mockBody,
      querySelector: () => null,
    } as unknown as Document;

    try {
      const arbiter = new InputArbiter();
      arbiter.push({ id: 'modal:focus', kind: 'modal', restoreFocus: true });
      arbiter.pop('modal:focus');
      expect(focusedCount).toBe(1);
    } finally {
      globalThis.document = prevDoc;
    }
  });
});

describe('Session cleanup', () => {
  afterEach(() => {
    inputArbiter.reset();
    uiStore.reset();
  });

  test('stop() resets hudConfig, feedback, journal, actorVitals, toast, uiStore, and inputArbiter', async () => {
    const bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
      { EngineInfo: ENGINE_INFO },
      {
        wasmUri: join(import.meta.dir, '../node_modules/wasmoon/dist/glue.wasm'),
        functionTimeout: 500,
        enableProxy: false,
        bindings: [jsonBindings],
      },
    );
    const zone = makeZone(
      'CleanupTest',
      {
        surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
          id,
          name: id,
          role: 'base' as const,
          faces: {},
        })),
        images: {},
      },
      { ...defaults, width: 64, depth: 64 },
    );
    let uiResetCalls = 0;
    const access = new Modes(['editor.access']);
    access.change('editor');
    const session = new Session(zone, access, bridge, sceneLua, makeStubStore(), () => {
      uiResetCalls += 1;
      uiStore.reset();
    });

    session.setHudConfig({ hotbar: false, interactions: false, vitals: false });
    session.handleFeedbackEvent({ text: 'Boom', kind: 'damage' });
    session.setJournalView([{ id: 'q1', title: 'Test', state: 'active', description: '', objectives: [] }]);
    session.journalOpen = true;
    session.setActorVitals('player:local', { health: { current: 5, max: 10 } });
    session.toast('Stale toast');
    inputArbiter.push({ id: 'ui:modal', kind: 'modal', dismissible: true });
    inputArbiter.push({ id: 'sys:pause', kind: 'system-overlay' });

    expect(session.hudConfig.hotbar).toBe(false);
    expect(session.feedback.length).toBe(1);
    expect(session.journal.length).toBe(1);
    expect(session.journalOpen).toBe(true);
    expect(session.actorVitals.size).toBe(1);
    expect(session.message).toBe('Stale toast');

    (session as unknown as { stop(): void }).stop();

    expect(session.hudConfig).toEqual({});
    expect(session.feedback).toEqual([]);
    expect(session.journal).toEqual([]);
    expect(session.journalOpen).toBe(false);
    expect(session.actorVitals.size).toBe(0);
    expect(session.message).toBe('');
    expect(uiResetCalls).toBe(1);
    expect(inputArbiter.list().map((e) => e.id)).toEqual(['sys:pause']);

    session.dispose();
  });
});
