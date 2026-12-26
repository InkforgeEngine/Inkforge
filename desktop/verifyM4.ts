import type { Session } from '../src/engine/session';
import type { DownloadCache } from '../src/resources/cache';

export const M4_PREFAB_TITLE = 'M4 Tavern Furniture';
export const M4_PREFAB_TITLE_V2 = 'M4 Tavern Furniture V2';
export const M4_PREFAB_OVERRIDE_NAME = 'Harbor Tavern Bench';

export type VerifyM4Auth = {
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

export async function exerciseM4Join(
  s: Session,
  realm: string,
  _cache: DownloadCache,
  auth: VerifyM4Auth,
) {
  const url = 'http://127.0.0.1:7310';
  const health = await (await fetch(url + '/health')).json();
  if (health.realm !== realm) throw Error('Expected disposable M4 realm');
  if (!auth.account || !auth.password) throw Error('M4 verification credentials missing');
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
  await waitFor(s, 'M4 gateway option', option, 15000);
  gateway()!.value = option()!.value;
  document.querySelector<HTMLInputElement>('.realm input[name=name]')!.value = auth.account;
  document.querySelector<HTMLInputElement>('.realm input[name=password]')!.value = auth.password;
  await click('Sign in');
  await waitFor(
    s,
    'M4 join world',
    () =>
      Boolean(s.remote?.can('server.connect')) &&
      s.remote?.isReady === true &&
      !s.loading,
    30000,
  );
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
  await click('harbor');
  await waitFor(
    s,
    'M4 travel to harbor',
    () => s.active.id === 'harbor' && !s.loading && s.remote?.can('server.travel') === true,
    30000,
  );

  const nodesByName = (name: string) =>
    [...s.graph.nodes.values()].filter((node) => node.name === name);
  await waitFor(
    s,
    'M4 harbor prefab instances',
    () =>
      nodesByName(M4_PREFAB_TITLE).length + nodesByName(M4_PREFAB_OVERRIDE_NAME).length >= 2,
    30000,
  );
  const harborRoots = [
    ...nodesByName(M4_PREFAB_TITLE),
    ...nodesByName(M4_PREFAB_OVERRIDE_NAME),
  ];
  const modelReady = async (id: string) => {
    let state = s.modelState?.(id);
    const end = performance.now() + 30000;
    while (state?.state !== 'ready') {
      if (state?.state === 'failed') {
        throw Error('M4 prefab model failed: ' + (state.error ?? 'unknown'));
      }
      if (performance.now() > end) throw Error('M4 prefab model timeout: ' + JSON.stringify(state));
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = s.modelState?.(id);
    }
    return state;
  };
  let rendered = false;
  for (const root of harborRoots) {
    const model = await modelReady(root.id);
    if ((model.meshes ?? 0) >= 1 && (model.materials ?? 0) >= 1) rendered = true;
  }
  const overrideRoot = nodesByName(M4_PREFAB_OVERRIDE_NAME)[0];
  const overrideOverridden = !!overrideRoot?.prefabOverrides?.some(
    (entry) =>
      entry.path.length === 1 &&
      entry.path[0] === 'name' &&
      entry.value === M4_PREFAB_OVERRIDE_NAME,
  );
  const materialNode = [...s.graph.nodes.values()].find(
    (node) => node.name === 'Material panel' && harborRoots.some((root) => root.id === node.parent),
  );
  const materialBound =
    !!materialNode?.solid?.material &&
    s.active.library.surfaces.some((surface) => surface.id === materialNode.solid!.material);
  const scriptRoot = harborRoots.find((root) => root.scripts.length > 0);
  const scriptAttached =
    !!scriptRoot &&
    scriptRoot.scripts.some((attachment) => Object.hasOwn(s.active.scripts, attachment.script));
  const scriptLoaded =
    !!scriptRoot &&
    scriptRoot.scripts.some((attachment) =>
      s.active.scripts[attachment.script]?.source?.includes('Signal'),
    );
  if (!rendered || !overrideOverridden || !scriptAttached || !scriptLoaded || !materialBound) {
    throw Error(
      'M4 harbor consumption failed: ' +
        JSON.stringify({
          rendered,
          overrideOverridden,
          scriptAttached,
          scriptLoaded,
          materialBound,
          roots: harborRoots.map((root) => ({
            id: root.id,
            name: root.name,
            scripts: root.scripts,
            overrides: root.prefabOverrides,
          })),
        }),
    );
  }
  if (nodesByName(M4_PREFAB_TITLE_V2).length) {
    throw Error('Pinned harbor environment unexpectedly changed to prefab revision 2');
  }

  await openOnline();
  await click('mill');
  await waitFor(
    s,
    'M4 travel to mill',
    () => s.active.id === 'mill' && !s.loading && s.remote?.can('server.travel') === true,
    30000,
  );
  await waitFor(
    s,
    'M4 mill updated prefab',
    () => nodesByName(M4_PREFAB_TITLE_V2).length >= 1,
    30000,
  );
  const millRoot = nodesByName(M4_PREFAB_TITLE_V2)[0]!;
  const millModel = await modelReady(millRoot.id);
  if ((millModel.meshes ?? 0) < 1) throw Error('M4 updated prefab did not render');
  const sibling = nodesByName('Mill saved override')[0];
  if (!sibling || sibling.prefab === millRoot.prefab || !((await modelReady(sibling.id)).meshes ?? 0))
    throw Error('Concurrent prefab revision did not render independently');
  return {
    m4Join: {
      harbor: {
        rendered,
        overrideOverridden,
        scriptAttached,
        scriptLoaded,
        materialBound,
        revision: 1,
      },
      mill: {
        rendered: true,
        updatedRevision: true,
        revision: 2,
      },
    },
  };
}
