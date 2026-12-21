import type { Session } from '../src/engine/session';
import type { DownloadCache } from '../src/resources/cache';

// Run inside the packaged WebView only on a native smoke-test request.
export async function exerciseRealm(s: Session, realm: string, studio: boolean, cache: DownloadCache) {
  const url = 'http://127.0.0.1:7310';
  const health = await (await fetch(url + '/health')).json();
  if (health.realm !== realm) throw Error('Expected a disposable sample realm');
  async function wait(label: string, check: () => unknown) {
    const end = performance.now() + 12000;
    while (!check()) {
      const message = document.querySelector('.realm[open] [role="alert"]')?.textContent || s.message;
      if (message || performance.now() > end)
        throw Error(label + ' failed in ' + s.active.id + ' ' + (message || 'timeout'));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  async function click(text: string) {
    const button = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>('button.multiplayer, .realm[open] button'),
      ).find((b) => !b.disabled && b.textContent?.trim() === text);
    await wait(text, button);
    button()!.click();
  }
  const name = studio ? 'studio_check' : 'player_check';
  const password = crypto.randomUUID();
  async function login(action: string, zone: string) {
    await click('Multiplayer');
    const gateway = () => document.querySelector<HTMLSelectElement>('.realm[open] select[name=gateway]');
    await wait('Local Vale', () => gateway()?.options.length);
    const option = Array.from(gateway()!.options).find((entry) => entry.dataset.url === url);
    if (!option) throw Error('Add the loopback sample to gateways.json for the test');
    gateway()!.value = option.value;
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
  const signal = () => s.active.entities.find((e) => e.name === 'West signal')?.active;
  if (!studio) {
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
  await disconnect();
  return {
    name,
    peer: true,
    signal: true,
    zones: ['amberwind', 'mill', 'harbor'],
    cached: count,
    resumed: 'harbor',
    local: s.active.id,
  };
}
