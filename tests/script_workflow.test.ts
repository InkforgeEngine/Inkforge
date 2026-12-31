import { test, expect } from 'bun:test';
import { createLuaBridge } from '../node_modules/webluabridge/mod.ts';
import type { EngineBridge } from '../src/scripting/runtime';
import { Modes, grants } from '../src/engine/access';
import { makeZone } from '../src/engine/world';
import { Session } from '../src/engine/session';
import { entity } from '../src/engine/scene';
import { Simulation } from '../src/engine/simulation';
import { defaults } from '../src/engine/terrain';
import { settings } from '../src/engine/generator';
import { getClockTime, scheduleTimer, cancelTimer } from '../src/scripting/clock';
import { reference, resourceId } from '../src/resources/catalog';
import { effectiveZone } from '../src/engine/gameplay/library';
import { applyAuthorDelta } from '../Server/packages/shared/authoring';
import {
  attachScriptToEntity,
  createScript,
  deleteScript,
  findScriptDependencies,
  renameScript,
  validateScriptKey,
} from '../src/editor/vfs';
import { buildScriptFromTemplate, getScriptTemplate } from '../src/editor/scriptTemplates';

const bootstrap = await Bun.file('src/scripting/lua/engine/scene.lua').text();

const blank = () =>
  makeZone(
    'ScriptWorkflow',
    {
      surfaces: ['grass', 'sand', 'rock', 'snow'].map((id) => ({
        id,
        name: id,
        role: 'base' as const,
        faces: {},
      })),
      images: {},
    },
    { ...defaults, width: 16, depth: 16 },
    { ...settings, range: 0, roughness: 0 },
  );

async function makeSession() {
  const bridge = (await createLuaBridge()) as unknown as EngineBridge;
  bridge.setGlobal('Clock', {
    now: getClockTime,
    after: (n: number, fn: () => void) => scheduleTimer(n, false, fn),
    cancel: cancelTimer,
  });
  const s = new Session(
    blank(),
    new Modes(grants),
    bridge,
    bootstrap,
    { async save() {}, async load() { throw Error('Missing'); } },
    () => {},
  );
  s.modeTo('editor');
  return { s, bridge };
}

test('createScript normalizes paths, validates duplicates and reserved names, and supports undo/redo', async () => {
  const { s, bridge } = await makeSession();
  try {
    const tpl = getScriptTemplate('behaviour-trigger');
    const script = buildScriptFromTemplate(tpl);

    const key = createScript(s, '\\gameplay\\campfire_damage/', script);
    expect(key).toBe('gameplay/campfire_damage');
    expect(s.zone.scripts[key]?.source).toBe(tpl.source);
    expect(s.zone.scripts[key]?.audience).toBe('server');
    expect(s.zone.scripts[key]?.kind).toBe('behaviour');

    expect(validateScriptKey('', s.zone.scripts).error).toBeTruthy();
    expect(validateScriptKey('__proto__', s.zone.scripts).error).toBeTruthy();
    expect(validateScriptKey('gameplay/constructor', s.zone.scripts).error).toBeTruthy();
    expect(validateScriptKey(key, s.zone.scripts).error).toBeTruthy();
    expect(() => createScript(s, key, script)).toThrow();

    s.step();
    expect(Object.hasOwn(s.zone.scripts, key)).toBe(false);
    s.step(true);
    expect(s.zone.scripts[key]?.source).toBe(tpl.source);
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('renameScript preserves source, drafts, imports, and entity/prefab attachments with undo/redo', async () => {
  const { s, bridge } = await makeSession();
  try {
    const tpl = getScriptTemplate('behaviour-interact');
    const original = createScript(s, 'Behaviour.lua', buildScriptFromTemplate(tpl));
    const campfire = entity('Trailside Campfire');
    campfire.scripts = [{ script: original, props: { message: 'Hot!' } }];
    s.zone.entities = [...s.zone.entities, campfire];
    s.zone.prefabs['prefab_fire'] = {
      name: 'Campfire',
      nodes: [{ ...entity('CampfireNode'), scripts: [{ script: original, props: {} }] }],
    };
    s.drafts.set(original, { source: '-- edited draft', defaults: '{}' });
    const importRef = reference({ id: resourceId('script:behaviour'), revision: 'r1' });
    s.zone.imports = { [original]: importRef };

    const renamed = renameScript(s, original, 'campfire_damage');
    expect(renamed).toBe('campfire_damage');
    expect(Object.hasOwn(s.zone.scripts, original)).toBe(false);
    expect(s.zone.scripts['campfire_damage']?.source).toBe(tpl.source);
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts[0]?.script).toBe('campfire_damage');
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts[0]?.props).toEqual({ message: 'Hot!' });
    expect(s.zone.prefabs['prefab_fire'].nodes[0].scripts[0]?.script).toBe('campfire_damage');
    expect(s.drafts.get('campfire_damage')?.source).toBe('-- edited draft');
    expect(s.drafts.has(original)).toBe(false);
    expect(s.zone.imports?.['campfire_damage']?.revision).toBe('r1');
    expect(Object.hasOwn(s.zone.imports ?? {}, original)).toBe(false);

    s.step();
    expect(s.zone.scripts[original]?.source).toBe(tpl.source);
    expect(Object.hasOwn(s.zone.scripts, 'campfire_damage')).toBe(false);
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts[0]?.script).toBe(original);
    expect(s.zone.prefabs['prefab_fire'].nodes[0].scripts[0]?.script).toBe(original);
    expect(s.drafts.get(original)?.source).toBe('-- edited draft');
    expect(s.zone.imports?.[original]?.revision).toBe('r1');

    s.step(true);
    expect(s.zone.scripts['campfire_damage']?.source).toBe(tpl.source);
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts[0]?.script).toBe('campfire_damage');
    expect(s.drafts.get('campfire_damage')?.source).toBe('-- edited draft');
    expect(s.zone.imports?.['campfire_damage']?.revision).toBe('r1');
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('detaching keeps script resource while findScriptDependencies and deleteScript handle removal cleanly', async () => {
  const { s, bridge } = await makeSession();
  try {
    const tpl = getScriptTemplate('behaviour-tick');
    const key = createScript(s, 'campfire_damage', buildScriptFromTemplate(tpl));
    const campfireA = entity('Campfire A');
    campfireA.scripts = [{ script: key, props: {} }];
    const campfireB = entity('Campfire B');
    campfireB.scripts = [{ script: key, props: {} }];
    s.zone.entities = [...s.zone.entities, campfireA, campfireB];
    s.zone.prefabs['pf_fire'] = {
      name: 'Campfire Prefab',
      nodes: [{ ...entity('Node'), scripts: [{ script: key, props: {} }] }],
    };
    s.drafts.set(key, { source: '-- draft', defaults: '{}' });

    // Dependencies reflect both entities and the prefab.
    const depsBefore = findScriptDependencies(s.zone, key);
    expect(depsBefore.entities.map((e) => e.name)).toEqual(['Campfire A', 'Campfire B']);
    expect(depsBefore.prefabs.map((p) => p.name)).toEqual(['Campfire Prefab']);
    expect(depsBefore.total).toBe(3);

    // Detach from Campfire A keeps the script resource intact.
    s.zone.entities = s.zone.entities.map((e) =>
      e.id === campfireA.id ? { ...e, scripts: [] } : e,
    );
    expect(Object.hasOwn(s.zone.scripts, key)).toBe(true);
    const depsAfterDetach = findScriptDependencies(s.zone, key);
    expect(depsAfterDetach.entities.map((e) => e.name)).toEqual(['Campfire B']);
    expect(depsAfterDetach.total).toBe(2);

    // Explicit delete removes script, detaches remaining refs, clears draft, and supports undo/redo.
    deleteScript(s, key);
    expect(Object.hasOwn(s.zone.scripts, key)).toBe(false);
    expect(findScriptDependencies(s.zone, key).total).toBe(0);
    expect(s.drafts.has(key)).toBe(false);

    s.step();
    expect(s.zone.scripts[key]?.source).toBe(tpl.source);
    expect(findScriptDependencies(s.zone, key).total).toBe(2);
    expect(s.drafts.get(key)?.source).toBe('-- draft');

    s.step(true);
    expect(Object.hasOwn(s.zone.scripts, key)).toBe(false);
    expect(findScriptDependencies(s.zone, key).total).toBe(0);
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('regression: create -> attach -> rename -> detach -> re-attach -> delete sequence preserves source and syncs remote deltas', async () => {
  const { s, bridge } = await makeSession();
  try {
    // Seed amberwind-like scripts and entity.
    const authoritySrc = 'local Authority = {}\nfunction Authority:OnReady() end\nreturn Authority';
    const signalSrc = 'local Signal = {}\nfunction Signal:OnReady() end\nreturn Signal';
    s.zone.scripts = {
      authority: { source: authoritySrc, defaults: {}, kind: 'behaviour', audience: 'server' },
      signal: { source: signalSrc, defaults: {}, kind: 'behaviour', audience: 'client' },
    };
    const campfire = entity('Trailside Campfire');
    s.zone.entities = [...s.zone.entities, campfire];
    s.scene = new (s.scene.constructor as new (nodes: typeof s.zone.entities) => typeof s.scene)(s.zone.entities);

    // 1. Create Behaviour.lua and attach to Trailside Campfire.
    const tpl = getScriptTemplate('behaviour-interact');
    const createdKey = createScript(s, 'Behaviour.lua', buildScriptFromTemplate(tpl));
    attachScriptToEntity(s, campfire.id, createdKey);
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts.map((a) => a.script)).toEqual(['Behaviour.lua']);
    expect(s.zone.scripts.authority?.source).toBe(authoritySrc);
    expect(s.zone.scripts.signal?.source).toBe(signalSrc);

    // 2. Rename Behaviour.lua -> campfire_damage (with an unapplied draft present).
    const draftSource = '-- custom campfire damage draft\nreturn {}';
    s.drafts.set('Behaviour.lua', { source: draftSource, defaults: '{}' });
    const renamedKey = renameScript(s, 'Behaviour.lua', 'campfire_damage');
    expect(renamedKey).toBe('campfire_damage');
    expect(Object.hasOwn(s.zone.scripts, 'Behaviour.lua')).toBe(false);
    expect(s.zone.scripts.campfire_damage?.source).toBe(tpl.source);
    expect(s.zone.scripts.campfire_damage?.source.length).toBeGreaterThan(0);
    expect(s.drafts.get('campfire_damage')?.source).toBe(draftSource);
    expect(s.drafts.has('Behaviour.lua')).toBe(false);
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts.map((a) => a.script)).toEqual(['campfire_damage']);
    expect(s.zone.scripts.authority?.source).toBe(authoritySrc);
    expect(s.zone.scripts.signal?.source).toBe(signalSrc);

    // 3. Detach campfire_damage from Trailside Campfire.
    s.editId(campfire.id, { scripts: [] });
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts).toEqual([]);
    expect(findScriptDependencies(s.zone, 'campfire_damage').total).toBe(0);
    // Script resource intentionally remains available with non-blank source until explicitly deleted.
    expect(effectiveZone(s.zone).scripts.campfire_damage?.source).toBe(tpl.source);

    // 4. Re-attach campfire_damage and verify source is still intact (not blank).
    attachScriptToEntity(s, campfire.id, 'campfire_damage');
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts.map((a) => a.script)).toEqual(['campfire_damage']);
    expect(s.zone.scripts.campfire_damage?.source).toBe(tpl.source);

    // 5. Explicitly delete campfire_damage.
    deleteScript(s, 'campfire_damage');
    expect(Object.hasOwn(s.zone.scripts, 'campfire_damage')).toBe(false);
    expect(Object.hasOwn(effectiveZone(s.zone).scripts, 'campfire_damage')).toBe(false);
    expect(s.drafts.has('campfire_damage')).toBe(false);
    expect(s.zone.entities.find((e) => e.id === campfire.id)?.scripts).toEqual([]);
    expect(s.zone.scripts.authority?.source).toBe(authoritySrc);
    expect(s.zone.scripts.signal?.source).toBe(signalSrc);

    // 6. Verify the equivalent remote authoring delta sequence mirrors the exact same state.
    const adminPerms = {
      read: true,
      maintenance: true,
      edit: true,
      resources: true,
      scripts: true,
      'scripts.server': true,
      save: true,
      publish: true,
    };
    let rZone = blank();
    rZone.scripts = {
      authority: { source: authoritySrc, defaults: {}, kind: 'behaviour', audience: 'server' },
      signal: { source: signalSrc, defaults: {}, kind: 'behaviour', audience: 'client' },
    };
    let rScene = new (s.scene.constructor as new (nodes: typeof rZone.entities) => typeof s.scene)(rZone.entities);

    ({ zone: rZone, scene: rScene } = await applyAuthorDelta(
      rZone,
      rScene,
      { kind: 'scripts', upsert: { 'Behaviour.lua': buildScriptFromTemplate(tpl) } },
      { permissions: adminPerms, account: 'admin' },
    ));
    expect(rZone.scripts['Behaviour.lua']?.source).toBe(tpl.source);

    ({ zone: rZone, scene: rScene } = await applyAuthorDelta(
      rZone,
      rScene,
      { kind: 'scripts', upsert: { campfire_damage: rZone.scripts['Behaviour.lua'] }, remove: ['Behaviour.lua'] },
      { permissions: adminPerms, account: 'admin' },
    ));
    expect(Object.hasOwn(rZone.scripts, 'Behaviour.lua')).toBe(false);
    expect(rZone.scripts.campfire_damage?.source).toBe(tpl.source);

    ({ zone: rZone, scene: rScene } = await applyAuthorDelta(
      rZone,
      rScene,
      { kind: 'scripts', remove: ['campfire_damage'] },
      { permissions: adminPerms, account: 'admin' },
    ));
    expect(Object.hasOwn(rZone.scripts, 'campfire_damage')).toBe(false);
    expect(rZone.scripts.authority?.source).toBe(authoritySrc);
    expect(rZone.scripts.signal?.source).toBe(signalSrc);
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('propertyDescriptions persist through applyDrafts, renameScript, and applyAuthorDelta with validation', async () => {
  const { s, bridge } = await makeSession();
  try {
    const tpl = getScriptTemplate('behaviour-blank');
    const key = createScript(s, 'campfire_burn', buildScriptFromTemplate(tpl));
    s.drafts.set(key, {
      source: tpl.source,
      defaults: JSON.stringify({ effect_amount: 4, effect_duration: 5 }),
      descriptions: {
        effect_amount: '  Damage per burn tick  ',
        effect_duration: '   ',
        removed_key: 'Should be pruned',
      },
    });
    expect(s.applyDrafts()).toBe(true);
    expect(s.zone.scripts[key]?.propertyDescriptions).toEqual({
      effect_amount: 'Damage per burn tick',
    });

    const renamed = renameScript(s, key, 'hazard_burn');
    expect(s.zone.scripts[renamed]?.propertyDescriptions).toEqual({
      effect_amount: 'Damage per burn tick',
    });

    const adminPerms = {
      read: true,
      maintenance: true,
      edit: true,
      resources: true,
      scripts: true,
      'scripts.server': true,
      save: true,
      publish: true,
    };
    const rZone = blank();
    const rScene = new (s.scene.constructor as new (nodes: typeof rZone.entities) => typeof s.scene)(rZone.entities);
    const updated = await applyAuthorDelta(
      rZone,
      rScene,
      { kind: 'scripts', upsert: { hazard_burn: s.zone.scripts[renamed] } },
      { permissions: adminPerms, account: 'admin' },
    );
    expect(updated.zone.scripts.hazard_burn?.propertyDescriptions).toEqual({
      effect_amount: 'Damage per burn tick',
    });

    await expect(
      applyAuthorDelta(
        rZone,
        rScene,
        {
          kind: 'scripts',
          upsert: {
            bad_script: {
              source: 'return {}',
              defaults: { x: 1 },
              propertyDescriptions: { x: 123 as unknown as string },
            },
          },
        },
        { permissions: adminPerms, account: 'admin' },
      ),
    ).rejects.toThrow();

    // Clearing descriptions omits propertyDescriptions on apply.
    s.drafts.set(renamed, {
      source: tpl.source,
      defaults: JSON.stringify({ effect_amount: 4 }),
      descriptions: {},
    });
    expect(s.applyDrafts()).toBe(true);
    expect(s.zone.scripts[renamed]?.propertyDescriptions).toBeUndefined();
  } finally {
    s.dispose();
    bridge.close();
  }
});

test('behaviour scripts expose isolated props and entity at top-level load time', async () => {
  const { s, bridge } = await makeSession();
  try {
    const z = s.zone;
    const logs: string[] = [];
    const fireA = entity('Campfire A', { x: 4, z: 4 });
    const fireB = entity('Campfire B', { x: 10, z: 10 });
    z.scripts = {
      burn: {
        defaults: { effect_amount: 8, effect_duration: 5 },
        audience: 'server',
        kind: 'behaviour',
        source: [
          'local dmg = tonumber(props.effect_amount) or 0',
          'local dur = tonumber(props.effect_duration) or 0',
          'local topId = entity.id',
          'print("top:" .. topId .. ":" .. dmg .. ":" .. dur)',
          'local B = {}',
          'function B:OnReady()',
          '  print("ready:" .. self.entity.id .. ":" .. tostring(self.props.effect_amount))',
          'end',
          'return B',
        ].join('\n'),
      },
    };
    fireA.scripts = [{ script: 'burn', props: {} }];
    fireB.scripts = [{ script: 'burn', props: { effect_amount: 20 } }];
    z.entities = [fireA, fireB];

    const sim = new Simulation(z, bridge, bootstrap, (m) => logs.push(m), undefined, { side: 'server' });
    try {
      expect(logs).toContain(`Campfire A · burn · top:${fireA.id}:8:5`);
      expect(logs).toContain(`Campfire B · burn · top:${fireB.id}:20:5`);
      expect(logs).toContain(`Campfire A · burn · ready:${fireA.id}:8`);
      expect(logs).toContain(`Campfire B · burn · ready:${fireB.id}:20`);
    } finally {
      sim.dispose();
    }
  } finally {
    s.dispose();
    bridge.close();
  }
});
