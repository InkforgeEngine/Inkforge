import type { Session } from '../src/engine/session';
import { effectiveZone } from '../src/engine/gameplay/library';
import type { DownloadCache } from '../src/resources/cache';

export type VerifyContentAuth = {
  account?: string;
  password?: string;
};

export type VerifyContentResult = {
  zone: string;
  prefabCount: number;
  prefabCounts: { fantasyProps: number; medievalVillage: number; salvage: number };
  salvageModel: string;
  salvageRevision: string;
  salvageRestrictions: string[];
  rendered: Record<string, { state: string; meshes?: number; materials?: number }>;
  interacted?: Record<string, number>;
  journal?: { id: string; state: string; objectives: { id: string; done: boolean }[] }[];
};

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function waitFor(
  session: Session,
  label: string,
  check: () => unknown,
  timeoutMs = 30000,
) {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > end) {
      const message =
        document.querySelector('.realm[open] [role="alert"]')?.textContent || session.message;
      throw Error(label + ' failed in ' + session.active.id + ' ' + (message || 'timeout'));
    }
    await delay(50);
  }
}

export async function exerciseContentJoin(
  s: Session,
  realm: string,
  _cache: DownloadCache,
  auth: VerifyContentAuth,
  interact = true,
): Promise<VerifyContentResult> {
  const url = 'http://127.0.0.1:7310';
  const health = await (await fetch(url + '/health')).json();
  if (health.realm !== realm) throw Error('Expected disposable content realm');
  if (!auth.account || !auth.password) throw Error('Content verification credentials missing');
  const click = async (text: string) => {
    const find = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '.game-menu[open] button.multiplayer, .realm[open] button',
        ),
      ).find((button) => !button.disabled && button.textContent?.trim() === text);
    await waitFor(s, text, find, 15000);
    find()!.click();
  };
  const canvas = document.querySelector('canvas')!;
  canvas.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
  );
  await waitFor(s, 'Game menu', () => document.querySelector('.game-menu[open]'), 15000);
  await click('Multiplayer');
  const gateway = () =>
    document.querySelector<HTMLSelectElement>('.realm[open] select[name=gateway]');
  const option = () =>
    Array.from(gateway()?.options ?? []).find((entry) => entry.dataset.url === url);
  await waitFor(s, 'content gateway option', option, 15000);
  gateway()!.value = option()!.value;
  document.querySelector<HTMLInputElement>('.realm input[name=name]')!.value = auth.account;
  document.querySelector<HTMLInputElement>('.realm input[name=password]')!.value = auth.password;
  await click('Sign in');
  await waitFor(
    s,
    'content zone join',
    () =>
      Boolean(s.remote?.can('server.interact')) &&
      s.remote?.isReady === true &&
      !s.loading &&
      s.active.id === 'contentdemo',
    30000,
  );

  await waitFor(
    s,
    'content library and prefabs',
    () => {
      const zone = effectiveZone(s.active);
      return (
        Boolean(zone.prefabs['contentdemo:prefabs/supply_crate']) &&
        Boolean(zone.prefabs['contentdemo:prefabs/pickup_clock_intact']) &&
        Boolean(zone.prefabs['fantasyprops:prefabs/containers/chest_wood']) &&
        Boolean(zone.prefabs['medievalvillage:prefabs/structure/wall/wall_plaster_straight']) &&
        Boolean(zone.prefabs['salvage:prefabs/loot/antique_mantel_clock_intact'])
      );
    },
    30000,
  );
  const effective = effectiveZone(s.active);
  const nodeByName = (name: string) => [...s.graph.nodes.values()].find((node) => node.name === name);
  await waitFor(
    s,
    'content zone entities',
    () =>
      Boolean(nodeByName('Yard Supply Crate')) &&
      Boolean(nodeByName('Intact Clock Pickup')) &&
      Boolean(nodeByName('Ground Floor')),
    30000,
  );

  const modelReady = async (name: string) => {
    const root = nodeByName(name);
    if (!root) throw Error('Missing content entity: ' + name);
    let state = s.modelState?.(root.id);
    const end = performance.now() + 30000;
    while (state?.state !== 'ready') {
      if (state?.state === 'failed') {
        throw Error(`Content model failed (${name}): ${state.error ?? 'unknown'}`);
      }
      if (performance.now() > end) {
        throw Error(`Content model timeout (${name}): ${JSON.stringify(state)}`);
      }
      await delay(50);
      state = s.modelState?.(root.id);
    }
    if ((state.meshes ?? 0) < 1 || (state.materials ?? 0) < 1) {
      throw Error(`Content model incomplete (${name}): ${JSON.stringify(state)}`);
    }
    return { state: state.state, meshes: state.meshes, materials: state.materials };
  };

  const rendered = {
    fantasyProps: await modelReady('Yard Table'),
    medievalVillage: await modelReady('Ground Floor'),
    coopSalvage: await modelReady('Intact Clock Pickup'),
  };
  const salvageRef = 'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf';
  const salvageDescriptor = s.resources.describe(salvageRef);
  if (!salvageDescriptor.revision) {
    throw Error('Salvage resource revision missing: ' + salvageRef);
  }
  const salvageRestrictions = [...(salvageDescriptor.restrictions ?? [])];
  if (!salvageRestrictions.includes('export')) {
    throw Error(
      `Salvage export restriction missing from client descriptor: ${JSON.stringify(salvageRestrictions)}`,
    );
  }
  const prefabCounts = {
    fantasyProps: Object.keys(effective.prefabs).filter((id) => id.startsWith('fantasyprops:'))
      .length,
    medievalVillage: Object.keys(effective.prefabs).filter((id) =>
      id.startsWith('medievalvillage:'),
    ).length,
    salvage: Object.keys(effective.prefabs).filter((id) => id.startsWith('salvage:')).length,
  };

  const result: VerifyContentResult = {
    zone: s.active.id,
    prefabCount:
      prefabCounts.fantasyProps + prefabCounts.medievalVillage + prefabCounts.salvage,
    prefabCounts,
    salvageModel: salvageDescriptor.id,
    salvageRevision: salvageDescriptor.revision,
    salvageRestrictions,
    rendered,
  };
  if (!interact) return result;

  const itemCount = (itemId: string) => {
    const items = s.characterSheet?.items;
    if (!Array.isArray(items)) return 0;
    return items
      .filter((item) => item.id === itemId)
      .reduce((total, item) => total + item.count, 0);
  };
  const interactWith = async (name: string, action: string, itemId: string, expected = 1) => {
    const root = nodeByName(name);
    if (!root) throw Error('Missing content target: ' + name);
    const before = itemCount(itemId);
    s.sim!.interact(root.id, action);
    const end = performance.now() + 15000;
    while (itemCount(itemId) < before + expected) {
      if (performance.now() > end) {
        throw Error(
          `Content interaction failed: ${name} (${itemId} ${itemCount(itemId)}/${before + expected})`,
        );
      }
      s.refreshCharacter();
      await delay(100);
    }
    return itemCount(itemId);
  };

  const interacted: Record<string, number> = {};
  interacted.slv_ceramic_shard = await interactWith(
    'Ceramic Shard Pickup',
    'take',
    'slv_ceramic_shard',
  );
  interacted.slv_antique_mantel_clock_intact = await interactWith(
    'Intact Clock Pickup',
    'take',
    'slv_antique_mantel_clock_intact',
  );
  interacted.slv_antique_mantel_clock_cracked = await interactWith(
    'Cracked Clock Pickup',
    'take',
    'slv_antique_mantel_clock_cracked',
  );
  interacted.slv_antique_mantel_clock_broken = await interactWith(
    'Broken Clock Pickup',
    'take',
    'slv_antique_mantel_clock_broken',
  );
  interacted.fp_gold_key = await interactWith('Brass Key Pickup', 'take', 'fp_gold_key');
  interacted.mv_village_charter = await interactWith(
    'Yard Supply Crate',
    'open',
    'mv_village_charter',
  );
  const supplyItems =
    itemCount('mv_timber') + itemCount('mv_roof_tile');
  if (supplyItems < 1) throw Error('Supply crate did not grant timber or roof tiles');
  interacted.mv_supplies = supplyItems;

  await waitFor(
    s,
    'content journal',
    () => s.journal.some((entry) => entry.id === 'appraisal_ledger'),
    15000,
  );
  const entry = s.journal.find((item) => item.id === 'appraisal_ledger')!;
  result.interacted = interacted;
  result.journal = [
    {
      id: entry.id,
      state: entry.state,
      objectives: entry.objectives.map(({ id, done }) => ({ id, done })),
    },
  ];
  return result;
}
