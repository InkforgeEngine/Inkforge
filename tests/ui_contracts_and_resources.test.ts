import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Realm } from '../Server/packages/gateway/realm';
import { initialRoles } from '../Server/packages/shared/permissions';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../Server/packages/shared/settings';
import { payloadRequiredReferences } from '../src/resources/authoringSchemas';
import {
  collection,
  resourceId,
  sha256,
  type Descriptor,
} from '../src/resources/catalog';
import { evaluateExportPolicySync } from '../src/resources/restrictions';
import { mountLocalUiResources, removeLocalUiResource } from '../src/resources/project';
import { Resources } from '../src/resources/resolver';
import {
  UiCompilerError,
  compileUiDocument,
  extractUiDocumentDependencies,
} from '../src/ui/declarative/compiler';
import {
  UI_BUDGETS,
  isSafeUiImageUrl,
  validateUiActionPayload,
} from '../src/ui/declarative/contracts';
import { UiStore } from '../src/ui/declarative/store';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

describe('Declarative UI compiler extensions', () => {
  test('compiles metadata, gameplay widgets, typed actions, and dependencies', () => {
    const yaml = `
format: 1
mode: modal
dismissible: true
title: Crucible
actions:
  - id: cast
    payload:
      amount:
        type: integer
        required: true
        min: 1
        max: 5
  - id: vent
    payload: {}
panel:
  type: window
  props: { title: Crucible, width: 420 }
  children:
    - { type: badge, props: { text: { bind: contract }, variant: gold } }
    - { type: progress, props: { label: Heat, value: { bind: heat }, max: { bind: maxHeat }, warnAt: 5 } }
    - { type: timer, props: { label: Time, endsAtMs: { bind: endsAtMs }, warnAtSec: 10 } }
    - { type: image, props: { resource: "demo:textures/seal.png", width: 20, height: 20 } }
    - { type: button, props: { label: Cast, action: cast, disabled: { bind: ended } } }
    - { type: button, props: { label: Vent, action: vent } }
`;
    const doc = compileUiDocument(yaml, { source: 'demo:ui/crucible.yaml' });
    expect(doc.meta).toEqual({
      format: 1,
      mode: 'modal',
      dismissible: true,
      title: 'Crucible',
    });
    expect(doc.actions.cast.payload.amount).toEqual({
      type: 'integer',
      required: true,
      min: 1,
      max: 5,
    });
    expect(doc.dependencies.textures).toEqual(['demo:textures/seal.png']);
    expect(doc.dependencies.imports).toEqual([]);
    expect(doc.nodeCount).toBe(7);
  });

  test('rejects undeclared button actions when actions list is declared', () => {
    const yaml = `
actions:
  - id: allowed
panel:
  type: panel
  children:
    - { type: button, props: { label: Cheat, action: forbidden } }
`;
    expect(() => compileUiDocument(yaml)).toThrow(UiCompilerError);
  });

  test('enforces compiled node budget for HUD documents after component expansion', () => {
    const children = Array.from({ length: 16 }, () => '        - { type: text, props: { text: item } }').join('\n');
    const uses = Array.from({ length: 17 }, () => '    - { use: block }').join('\n');
    const yaml = `
mode: hud
components:
  block:
    type: column
    children:
${children}
panel:
  type: panel
  children:
${uses}
`;
    expect(yaml.length).toBeLessThan(UI_BUDGETS.MAX_YAML_CHARS);
    expect(() => compileUiDocument(yaml)).toThrow(/exceeds 256 nodes/);
  });

  test('accepts YAML definitions larger than 8 KiB control frame limit', () => {
    const items = Array.from(
      { length: 120 },
      (_, i) => `    - { type: text, props: { text: "Entry ${i}: ${'x'.repeat(70)}" } }`,
    ).join('\n');
    const yaml = `mode: modal\npanel:\n  type: panel\n  children:\n${items}\n`;
    expect(yaml.length).toBeGreaterThan(8192);
    const doc = compileUiDocument(yaml);
    expect(doc.nodeCount).toBe(121);
  });

  test('detects circular component and import references', () => {
    const compCycle = `
components:
  a: { use: b }
  b: { use: a }
panel: { use: a }
`;
    expect(() => compileUiDocument(compCycle)).toThrow(/component cycle/i);

    const docA = `imports: { other: "demo:ui/b" }\npanel: { use: other }`;
    const docB = `imports: { other: "demo:ui/a" }\npanel: { use: other }`;
    expect(() =>
      compileUiDocument(docA, {
        source: 'demo:ui/a',
        imports: (alias, path) =>
          path === 'demo:ui/b'
            ? { source: 'demo:ui/b', yaml: docB }
            : { source: 'demo:ui/a', yaml: docA },
      }),
    ).toThrow(/circular ui import/i);
  });

  test('rejects prototype-polluting keys and unsafe image URLs', () => {
    expect(() =>
      extractUiDocumentDependencies('panel:\n  type: panel\n  props:\n    "__proto__": {}'),
    ).toThrow(/forbidden key/i);
    expect(() =>
      compileUiDocument('panel:\n  type: image\n  props:\n    src: "javascript:alert(1)"'),
    ).toThrow(/unsafe image src/i);
    expect(isSafeUiImageUrl('https://evil.example/a.png')).toBe(false);
    expect(isSafeUiImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeUiImageUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeUiImageUrl('data:image/png;base64,AAAA')).toBe(true);
    expect(isSafeUiImageUrl('blob:null/123')).toBe(true);
  });
});

describe('Typed action payload validation', () => {
  const contract = {
    id: 'craft',
    payload: {
      recipe: { type: 'string' as const, required: true, maxLength: 16 },
      count: { type: 'integer' as const, required: true, min: 1, max: 10 },
      mode: { type: 'string' as const, enum: ['fast', 'careful'] as const },
      ratio: { type: 'number' as const, min: 0, max: 1 },
      dryRun: { type: 'boolean' as const },
    },
  };

  test('accepts valid typed payload', () => {
    const res = validateUiActionPayload(contract, {
      recipe: 'seal',
      count: 2,
      mode: 'fast',
      ratio: 0.5,
      dryRun: false,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.count).toBe(2);
  });

  test('rejects missing required, unknown keys, wrong types, non-integers, out-of-range, and prototype pollution', () => {
    expect(validateUiActionPayload(contract, { count: 2 }).ok).toBe(false);
    expect(validateUiActionPayload(contract, { recipe: 'seal', count: 2, extra: 1 }).ok).toBe(false);
    expect(validateUiActionPayload(contract, { recipe: 'seal', count: 1.5 }).ok).toBe(false);
    expect(validateUiActionPayload(contract, { recipe: 'seal', count: 11 }).ok).toBe(false);
    expect(validateUiActionPayload(contract, { recipe: 'x'.repeat(20), count: 1 }).ok).toBe(false);
    expect(validateUiActionPayload(contract, { recipe: 'seal', count: 1, mode: 'turbo' }).ok).toBe(false);
    expect(
      validateUiActionPayload(
        contract,
        JSON.parse('{"recipe":"seal","count":1,"__proto__":{"polluted":true}}'),
      ).ok,
    ).toBe(false);
  });
});

describe('UiStore state separation and generation guard', () => {
  test('patchState updates replicatedState without resetting localState and rejects stale generations', () => {
    const store = new UiStore();
    const docId = store.define(`
mode: modal
actions:
  - id: bump
    payload:
      step: { type: integer, required: true, min: 1 }
panel:
  type: panel
  state:
    tab: 0
  children:
    - { type: text, props: { text: { bind: score } } }
    - { type: text, props: { text: { local: tab } } }
`);
    const actions: Array<{ action: string; payload?: Record<string, unknown> }> = [];
    const panelId = store.open(docId, {
      generation: 2,
      initialState: { score: 1 },
      onAction: (action, payload) => actions.push({ action, payload }),
    });
    const inst = store.getInstance(panelId)!;
    // Simulate local state mutation (e.g., user picked tab 2 locally).
    inst.localState.set(inst.document.root.scope, { tab: 2 });

    // Stale generation patch is ignored.
    expect(store.patchState(panelId, { score: 99 }, 1)).toBe(false);
    expect(store.resolveProp(inst, inst.document.root.children[0], 'text')).toBe(1);

    // Current generation patch updates replicated state without disturbing localState.
    expect(store.patchState(panelId, { score: 5 }, 2)).toBe(true);
    expect(store.resolveProp(inst, inst.document.root.children[0], 'text')).toBe(5);
    expect(store.resolveProp(inst, inst.document.root.children[1], 'text')).toBe(2);

    // Action contract validation.
    expect(store.emitAction(inst, 'bump', { step: 1.5 })).toBe(false);
    expect(store.emitAction(inst, 'bump', { step: 2 })).toBe(true);
    expect(actions).toEqual([{ action: 'bump', payload: { step: 2 } }]);
  });
});

describe('UI resource kind pipeline & export restriction propagation', () => {
  test('extracts texture and ui import dependencies and propagates export restrictions', async () => {
    const uiYaml = `
format: 1
mode: hud
imports:
  shared: "demo:ui/components.yaml"
panel:
  type: panel
  children:
    - { type: image, props: { resource: "salvage:textures/icon.png" } }
`;
    const bytes = new TextEncoder().encode(uiYaml);
    const refs = payloadRequiredReferences('ui', 'project:ui/hud', bytes);
    expect(refs).toEqual([
      { id: 'salvage:textures/icon.png', kind: 'texture', field: 'ui.image' },
      { id: 'demo:ui/components.yaml', kind: 'ui', field: 'ui.import' },
    ]);

    const resources = new Resources();
    const texBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const texSha = await sha256(texBlob);
    const texDesc: Descriptor = {
      id: resourceId('salvage:textures/icon.png'),
      revision: '1',
      sha256: texSha,
      size: texBlob.size,
      kind: 'texture',
      audience: 'client',
      dependencies: [],
      restrictions: ['export'],
      restrictionProvenance: [{ restriction: 'export', authority: 'pack', source: 'salvage' }],
    };
    resources.mount(
      collection(
        { format: 1, id: resourceId('salvage:col'), revision: '1', requires: [], resources: [texDesc] },
        async () => texBlob,
      ),
    );

    const localYaml = `
format: 1
mode: hud
panel:
  type: panel
  children:
    - { type: image, props: { resource: "salvage:textures/icon.png" } }
`;
    const uiSha = await sha256(new Blob([localYaml]));
    mountLocalUiResources(resources, [
      {
        id: resourceId('project:ui/restricted_hud'),
        revision: uiSha,
        sha256: uiSha,
        title: 'Restricted HUD',
        dependencies: [{ id: texDesc.id, revision: texDesc.revision, sha256: texSha }],
        value: localYaml,
      },
    ]);

    const uiDesc = resources.describe(resourceId('project:ui/restricted_hud'));
    const policy = evaluateExportPolicySync(uiDesc, (ref) => {
      try {
        return resources.describe(ref);
      } catch {
        return undefined;
      }
    });
    expect(policy.allowed).toBe(false);
    expect(policy.restrictions).toContain('export');
    expect(policy.blockers.some((b) => b.inherited)).toBe(true);

    removeLocalUiResource(resources, 'project:ui/restricted_hud');
    expect(() => resources.describe('project:ui/restricted_hud')).toThrow();
  });

  test('Gateway ContentRepository accepts client ui resource and rejects server audience or invalid UI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkforge-ui-gateway-'));
    tempDirs.push(dir);
    const realm = new Realm(
      {
        realm: 'ui-test',
        host: '127.0.0.1',
        port: 0,
        database: 'accounts.sqlite',
        start: 'origin',
        registration: true,
        nodes: [],
      },
      {
        dataDir: dir,
        worldsDir: join(dir, 'worlds'),
        contentDir: join(dir, 'content'),
        settings: DEFAULT_SERVER_SETTINGS.gateway,
        content: DEFAULT_SERVER_SETTINGS.content,
        logger: createLogger('error', { silent: true }),
      },
    );
    try {
      const adminPerms = { ...initialRoles.admin };
      const actor = {
        account: 'creator',
        access: {
          roles: ['admin'],
          permissions: adminPerms,
          effective: { permissions: adminPerms },
        },
      };
      const validYaml = `
format: 1
mode: hud
panel:
  type: panel
  children:
    - { type: text, props: { text: "Hello" } }
`;
      const validBytes = new TextEncoder().encode(validYaml);
      const validSha = await sha256(new Blob([validBytes]));
      await realm.content.putBlob(actor, validBytes, validSha);

      const committed = await realm.content.commit(actor, {
        id: resourceId('creator:ui/sample.yaml'),
        kind: 'ui',
        audience: 'client',
        visibility: 'public',
        sha256: validSha,
        dependencies: [],
      });
      expect(committed.kind).toBe('ui');
      expect(committed.audience).toBe('client');

      await expect(
        realm.content.commit(actor, {
          id: resourceId('creator:ui/server_bad.yaml'),
          kind: 'ui',
          audience: 'server',
          visibility: 'public',
          sha256: validSha,
          dependencies: [],
        }),
      ).rejects.toThrow(/audience "client"/i);

      const badYaml = `
actions:
  - id: ok
panel:
  type: button
  props: { label: Bad, action: missing }
`;
      const badBytes = new TextEncoder().encode(badYaml);
      const badSha = await sha256(new Blob([badBytes]));
      await realm.content.putBlob(actor, badBytes, badSha);
      await expect(
        realm.content.commit(actor, {
          id: resourceId('creator:ui/invalid.yaml'),
          kind: 'ui',
          audience: 'client',
          visibility: 'public',
          sha256: badSha,
          dependencies: [],
        }),
      ).rejects.toThrow(/undeclared action/i);
    } finally {
      realm.close();
    }
  });
});
