import type { Session } from '../src/engine/session';
import type { DownloadCache } from '../src/resources/cache';

export type VerifyM5Auth = {
  account?: string;
  password?: string;
};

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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitModelReady(s: Session, label: string) {
  const end = performance.now() + 30000;
  for (;;) {
    const state = s.modelState?.('local');
    if (state?.state === 'ready') return state;
    if (state?.state === 'failed') throw Error(label + ' model failed: ' + (state.error ?? 'unknown'));
    if (performance.now() > end) {
      throw Error(label + ' model timeout: ' + JSON.stringify(state ?? null));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function exerciseM5Join(
  s: Session,
  realm: string,
  _cache: DownloadCache,
  auth: VerifyM5Auth,
) {
  const url = 'http://127.0.0.1:7310';
  const health = await (await fetch(url + '/health')).json();
  if (health.realm !== realm) throw Error('Expected disposable M5 realm');
  if (!auth.account || !auth.password) throw Error('M5 verification credentials missing');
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
  await waitFor(s, 'M5 gateway option', option, 15000);
  gateway()!.value = option()!.value;
  document.querySelector<HTMLInputElement>('.realm input[name=name]')!.value = auth.account;
  document.querySelector<HTMLInputElement>('.realm input[name=password]')!.value = auth.password;
  await click('Sign in');
  await waitFor(
    s,
    'M5 join world',
    () =>
      Boolean(s.remote?.can('server.connect')) &&
      s.remote?.isReady === true &&
      !s.loading,
    30000,
  );
  await waitFor(
    s,
    'M5 assigned appearance hydrated',
    () =>
      typeof s.playerAppearance?.base === 'string' &&
      s.playerAppearance.base.startsWith('runtime:'),
    30000,
  );
  const initialBase = s.playerAppearance!.base!;
  const initial = await waitModelReady(s, 'M5 initial appearance');
  if ((initial.meshes ?? 0) < 1 || (initial.materials ?? 0) < 1) {
    throw Error('M5 assigned appearance did not render geometry/materials: ' + JSON.stringify(initial));
  }
  const openOnline = async () => {
    const viewport = document.querySelector('canvas')!;
    viewport.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    await waitFor(s, 'Game menu', () => document.querySelector('.game-menu[open]'), 15000);
    await click('Online');
  };
  await openOnline();
  await click('mill');
  await waitFor(
    s,
    'M5 travel to mill',
    () => s.active.id === 'mill' && !s.loading && s.remote?.isReady === true,
    30000,
  );
  await waitFor(
    s,
    'M5 appearance preserved across zones',
    () => s.playerAppearance?.base === initialBase,
    15000,
  );
  const mill = await waitModelReady(s, 'M5 mill appearance');
  return {
    m5Join: {
      initial: {
        hydratedGatewayModel: initialBase.startsWith('runtime:'),
        rendered: true,
        meshes: initial.meshes ?? 0,
        materials: initial.materials ?? 0,
        key: initial.key,
      },
      mill: {
        sameRepresentation: s.playerAppearance?.base === initialBase,
        rendered: (mill.meshes ?? 0) >= 1 && (mill.materials ?? 0) >= 1,
        key: mill.key,
      },
    },
  };
}
