import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLuaBridge, jsonBindings } from 'webluabridge';
import { Realm } from '../Server/packages/gateway/realm';
import { initialRoles } from '../Server/packages/shared/permissions';
import { DEFAULT_SERVER_SETTINGS, createLogger } from '../Server/packages/shared/settings';
import { ENGINE_INFO } from '../src/config';
import {
  addChildNode,
  addDeclaredAction,
  collectBindKeys,
  listDeclaredActions,
  listHierarchy,
  moveNode,
  parseStructuredUiDocument,
  removeDeclaredAction,
  removeNode,
  serializeStructuredUiDocument,
  setNodeProp,
  updateDocumentMeta,
} from '../src/editor/uiLayoutModel';
import {
  DEFAULT_UI_HUD_YAML,
  loadUiLayoutResource,
  saveUiLayoutResource,
} from '../src/editor/uiLayoutResources';
import { Modes } from '../src/engine/access';
import { Session } from '../src/engine/session';
import { defaults } from '../src/engine/terrain';
import { decode, encode, makeZone } from '../src/engine/world';
import { resourceId, sha256 } from '../src/resources/catalog';
import type { EngineEvents, EngineGlobals } from '../src/scripting/runtime';
import { compileUiDocument } from '../src/ui/declarative/compiler';
import { uiStore } from '../src/ui/declarative/store';

const sceneLua = readFileSync(join(import.meta.dir, '../src/scripting/lua/engine/scene.lua'), 'utf8');
const tempDirs: string[] = [];

afterEach(async () => {
  uiStore.reset();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

describe('Structured + YAML shared model', () => {
  test('edits hierarchy, properties, metadata, and actions while preserving advanced YAML constructs', () => {
    const advancedYaml = `
format: 1
mode: modal
title: Advanced Panel
imports:
  shared: "demo:ui/shared.yaml"
components:
  badgeCard:
    type: badge
    props:
      text: { param: label }
      variant: gold
actions:
  - id: save
    payload: {}
panel:
  type: panel
  props: { gap: 8 }
  children:
    - use: badgeCard
      args:
        label: Hello
    - type: text
      props: { text: { bind: message } }
`;
    const parsed = parseStructuredUiDocument(advancedYaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.doc.preservedConstructs).toEqual(
      expect.arrayContaining(['imports', 'components', 'use', 'param']),
    );

    // Add child, bind prop, reorder, remove, update meta and actions.
    let doc = parsed.doc;
    doc = updateDocumentMeta(doc, { dismissible: true, title: 'Updated Title' });
    doc = addDeclaredAction(doc, 'confirm');
    expect(listDeclaredActions(doc)).toEqual(['save', 'confirm']);

    const added = addChildNode(doc, [], 'button');
    doc = added.doc;
    doc = setNodeProp(doc, added.newPath, 'label', { bind: 'ctaLabel' });
    doc = setNodeProp(doc, added.newPath, 'action', 'confirm');

    const moved = moveNode(doc, added.newPath, -1);
    doc = moved.doc;
    expect(moved.newPath).toEqual([1]);

    const tree = listHierarchy(doc);
    expect(tree.some((n) => n.isComponentUse)).toBe(true);
    expect(collectBindKeys(doc.raw.panel)).toEqual(['ctaLabel', 'message']);

    doc = removeNode(doc, [1]);
    doc = removeDeclaredAction(doc, 'save');
    expect(listDeclaredActions(doc)).toEqual(['confirm']);

    const serialized = serializeStructuredUiDocument(doc);
    expect(serialized).toContain('imports:');
    expect(serialized).toContain('components:');
    expect(serialized).toContain('use: badgeCard');
    expect(serialized).toContain('Updated Title');

    // Reparsing the serialized output keeps every preserved construct intact.
    const reparsed = parseStructuredUiDocument(serialized);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.doc.raw.imports).toEqual({ shared: 'demo:ui/shared.yaml' });
    expect(reparsed.doc.raw.components).toBeDefined();
  });
});

describe('Studio local save/reopen and gateway publish', () => {
  test('saves, updates, encodes/decodes, and reloads a local UI layout resource', async () => {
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
      'UiAuthoringTest',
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
    const access = new Modes(['editor.access', 'editor.entities', 'editor.save']);
    access.change('editor');
    const stubStore = {
      list: async () => [],
      load: async () => null,
      save: async () => {},
      remove: async () => {},
    } as unknown as ConstructorParameters<typeof Session>[4];

    const session = new Session(zone, access, bridge, sceneLua, stubStore, () => uiStore.reset());
    const saved = await saveUiLayoutResource(session, DEFAULT_UI_HUD_YAML, {
      title: 'Match HUD',
      restrictions: [],
    });
    expect(saved.id.startsWith('project:ui/')).toBe(true);
    expect(session.zone.uiResources?.length).toBe(1);

    const loaded = await loadUiLayoutResource(session, saved.id);
    expect(loaded).toBe(DEFAULT_UI_HUD_YAML);
    expect(compileUiDocument(loaded).meta.mode).toBe('hud');

    // Update existing layout in place.
    const modified = DEFAULT_UI_HUD_YAML.replace('Match HUD', 'Renamed HUD');
    const updated = await saveUiLayoutResource(session, modified, {
      title: 'Renamed HUD',
      existingId: saved.id,
    });
    expect(updated.id).toBe(saved.id);
    expect(updated.revision).not.toBe(saved.revision);

    // Round-trip through .inkforge encode/decode.
    const bytes = encode(session.zone);
    const reopenedZone = await decode(new Blob([bytes]));
    expect(reopenedZone.uiResources?.length).toBe(1);
    expect(reopenedZone.uiResources![0].id).toBe(resourceId(saved.id));
    expect(reopenedZone.uiResources![0].value).toContain('Renamed HUD');

    session.dispose();
  });

  test('publishes ui resource to Gateway and resolves exact revision', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inkforge-ui-publish-'));
    tempDirs.push(dir);
    const realm = new Realm(
      {
        realm: 'ui-pub-test',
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
        account: 'author',
        access: { roles: ['admin'], permissions: adminPerms, effective: { permissions: adminPerms } },
      };
      const bytes = new TextEncoder().encode(DEFAULT_UI_HUD_YAML);
      const digest = await sha256(new Blob([bytes]));
      await realm.content.putBlob(actor, bytes, digest);
      const committed = await realm.content.commit(actor, {
        id: resourceId('author:ui/match-hud.yaml'),
        kind: 'ui',
        audience: 'client',
        visibility: 'public',
        title: 'Match HUD',
        sha256: digest,
        dependencies: [],
        publish: true,
      });
      expect(committed.publishedRevision).toBeTruthy();
      const resolved = realm.content.detail(actor, 'author:ui/match-hud.yaml');
      expect(resolved.publishedRevision).toBe(committed.publishedRevision);
      expect(resolved.kind).toBe('ui');
    } finally {
      realm.close();
    }
  });
});
