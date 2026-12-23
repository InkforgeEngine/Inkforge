import type { Session } from '../src/engine/session';
import type { DownloadCache } from '../src/resources/cache';

// Run inside the packaged WebView only on a native smoke-test request.
export async function exerciseRealm(s: Session, realm: string, studio: boolean, cache: DownloadCache) {
  const url = 'http://127.0.0.1:7310';
  const health = await (await fetch(url + '/health')).json();
  if (health.realm !== realm) throw Error('Expected a disposable sample realm');
  async function wait(label: string, check: () => unknown, timeoutMs = 12000) {
    const end = performance.now() + timeoutMs;
    while (!check()) {
      const message = document.querySelector('.realm[open] [role="alert"]')?.textContent || s.message;
      if (message || performance.now() > end)
        throw Error(label + ' failed in ' + s.active.id + ' ' + (message || 'timeout'));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  async function click(text: string) {
    if (text === 'Online' || text === 'Multiplayer') {
      document.querySelector('canvas')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await wait('Game menu', () => document.querySelector('.game-menu[open]'));
    }
    const button = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '.game-menu[open] button.multiplayer, .realm[open] button',
        ),
      ).find((b) => !b.disabled && b.textContent?.trim() === text);
    await wait(text, button);
    button()!.click();
  }
  const name = studio ? 'studio_check' : 'player_check';
  const password = crypto.randomUUID();
  async function login(action: string, zone: string) {
    await click('Multiplayer');
    const gateway = () => document.querySelector<HTMLSelectElement>('.realm[open] select[name=gateway]');
    // The select renders a "No gateways configured" placeholder option before the
    // asynchronous gateway list loads, so options.length is truthy immediately.
    // Wait for the real loopback option to appear.
    const option = () => Array.from(gateway()?.options ?? []).find((entry) => entry.dataset.url === url);
    await wait('Local Vale', option);
    gateway()!.value = option()!.value;
    document.querySelector<HTMLInputElement>('.realm input[name=name]')!.value = name;
    document.querySelector<HTMLInputElement>('.realm input[name=password]')!.value = password;
    await click(action);
    await wait(action, () => s.remote?.can('server.connect') && !s.loading && s.active.id === zone);
  }
  async function disconnect() {
    await click('Online');
    await click('Disconnect');
    await wait('Local runtime', () => !s.remote && s.mode === 'runtime' && s.active.id === s.zone.id);
  }
  await cache.clear();
  await login('Create account', 'amberwind');
  await wait('Other avatar', () => s.remote?.others.size === 1);

  // Authoritative NPC movement: the disposable amberwind world includes a wandering
  // scout. The server moves it through the navigation director and replicates the
  // transform (Op.Node); verify the connected client receives it into the same scene
  // graph the viewport renders and can project its moved position to screen space.
  const npcName = 'Wandering Scout';
  let npcId = '';
  let npcStart: { x: number; y: number; z: number } | undefined;
  const npcPosition = () => {
    const scene = s.sim?.scene;
    if (!scene) return undefined;
    if (!npcId) {
      for (const node of scene.nodes.values())
        if (node.name === npcName) {
          npcId = node.id;
          break;
        }
    }
    return npcId && scene.nodes.has(npcId) ? scene.position(npcId) : undefined;
  };
  await wait(
    'Authoritative NPC present',
    () => {
      const p = npcPosition();
      if (p) npcStart = { x: p.x, y: p.y, z: p.z };
      return p;
    },
    20000,
  );
  let npcMoved: { x: number; y: number; z: number } | undefined;
  await wait(
    'Replicated NPC movement',
    () => {
      const p = npcPosition();
      if (!p || !npcStart) return false;
      if (Math.hypot(p.x - npcStart.x, p.z - npcStart.z) <= 0.5) return false;
      npcMoved = { x: p.x, y: p.y, z: p.z };
      return true;
    },
    30000,
  );
  const npcInRenderScene = s.graph.nodes.has(npcId);
  if (!npcInRenderScene) throw Error('Moved NPC missing from the client render scene graph');
  const projected = s.projectWorld?.(npcMoved!.x, npcMoved!.y + 0.9, npcMoved!.z);
  if (!projected || !Number.isFinite(projected.x) || !Number.isFinite(projected.y))
    throw Error('Moved NPC position did not project through the client viewport');
  const canvas = document.querySelector('canvas');
  const npc = {
    name: npcName,
    distance: Math.hypot(npcMoved!.x - npcStart!.x, npcMoved!.z - npcStart!.z),
    rendered: true,
    onScreen:
      projected.visible &&
      !!canvas &&
      projected.x >= 0 &&
      projected.x <= canvas.clientWidth &&
      projected.y >= 0 &&
      projected.y <= canvas.clientHeight,
  };
  document
    .querySelector('canvas')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', bubbles: true }));
  await wait('Private inventory', () =>
    document.querySelector('.char-panel button[aria-label="Book of Runes"]'),
  );
  document.querySelector<HTMLButtonElement>('.char-panel button[aria-label="Book of Runes"]')!.click();
  await wait('Learn action', () => document.querySelector('.char-panel footer .primary'));
  document.querySelector<HTMLButtonElement>('.char-panel footer .primary')!.click();
  await wait('Learned power', () => s.remote?.sheet?.powers.lore?.includes('earned'));
  document.querySelector<HTMLButtonElement>('.char-panel button[aria-label="Close character"]')!.click();
  const signal = () => s.active.entities.find((e) => e.name === 'West signal')?.active;
  if (!studio) {
    await wait('Interaction prompt', () => document.querySelector('.interact-popup'));
    const canvas = document.querySelector('canvas')!;
    for (const type of ['keydown', 'keyup'])
      canvas.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: 'e', code: 'KeyE' }));
  }
  await wait('Replicated west signal', signal);
  if (!studio) await wait('Studio departure', () => s.remote?.others.size === 0);
  for (const zone of ['mill', 'harbor']) {
    await click('Online');
    await click(zone);
    await wait(
      'Travel to ' + zone,
      () => s.active.id === zone && !s.loading && s.remote?.can('server.travel'),
    );
  }
  const { count } = await cache.stats();
  if (count < 3) throw Error('Expected three cached zones, found ' + count);
  await disconnect();
  await login('Sign in', 'harbor');
  s.remote!.character();
  await wait('Persistent power', () => s.remote?.sheet?.powers.lore?.includes('earned'));
  await click('Online');
  await click('Dimensions');
  const template = () =>
    document.querySelector<HTMLButtonElement>('.realm[open] .pocket-list button.destination');
  await wait('Cavern template', template);
  template()!.click();
  const field = () =>
    document.querySelector<HTMLInputElement>('.realm[open] .pocket-list input[maxlength="64"]');
  await wait('Dimension name', field);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), 'Grotto');
  field()!.dispatchEvent(new Event('input', { bubbles: true }));
  await click('Create dimension');
  await click('Visit Grotto');
  await wait(
    'Dungeon transfer',
    () => !s.loading && s.active.dimension === 'dungeon' && s.active.id.startsWith('pd_'),
  );
  const pocket = s.active.id;
  await click('Online');
  await click('return');
  await wait('Return from dungeon', () => !s.loading && s.active.id === 'amberwind');
  s.remote!.character();
  await wait('Power after pocket', () => s.remote?.sheet?.powers.lore?.includes('earned'));
  await disconnect();
  return {
    name,
    pocket,
    peer: true,
    signal: true,
    npc,
    zones: ['amberwind', 'mill', 'harbor'],
    cached: count,
    resumed: 'harbor',
    local: s.active.id,
  };
}
