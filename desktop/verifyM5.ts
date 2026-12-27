import type { Session } from '../src/engine/session';
import type { DownloadCache } from '../src/resources/cache';

export type VerifyM5Auth = {
  m5Port?: number;
  account?: string;
  password?: string;
};

async function waitFor(session: Session, label: string, check: () => unknown, timeoutMs = 30000) {
  const end = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > end) {
      const message =
        document.querySelector('.realm[open] [role="alert"]')?.textContent || session.message;
      throw Error(
        label +
          ' failed in ' +
          session.active.id +
          ' ' +
          (message || 'timeout') +
          ' ' +
          JSON.stringify({
            peers: [...(session.remote?.others.keys() ?? [])].map((id) => [
              id,
              session.remote?.appearances.get(id)?.parts?.length,
              session.modelState?.(id)?.state,
            ]),
            pocket: document.querySelector('.realm[open] .pocket-list')?.textContent?.slice(0, 200),
          }),
      );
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
  const gateway = () => document.querySelector<HTMLSelectElement>('.realm[open] select[name=gateway]');
  const option = () => Array.from(gateway()?.options ?? []).find((entry) => entry.dataset.url === url);
  await waitFor(s, 'M5 gateway option', option, 15000);
  gateway()!.value = option()!.value;
  document.querySelector<HTMLInputElement>('.realm input[name=name]')!.value = auth.account;
  document.querySelector<HTMLInputElement>('.realm input[name=password]')!.value = auth.password;
  const isObserver = auth.account === 'appearance_observer';
  const expected = isObserver ? '#228844' : '#663322';
  const originalOpen = s.openGatewayAppearance.bind(s);
  let firstOpen = 0;
  const opened: Array<{ token: string; color?: string }> = [];
  s.openGatewayAppearance = async (token) => {
    const scope = await originalOpen(token);
    const color = scope.representation.parts?.[0]?.color;
    opened.push({ token, color });
    if (!firstOpen && color === expected) firstOpen = performance.now();
    return scope;
  };
  const started = performance.now();
  await click('Sign in');
  await waitFor(
    s,
    'M5 join world',
    () => Boolean(s.remote?.can('server.connect')) && s.remote?.isReady === true && !s.loading,
    30000,
  );
  await waitFor(
    s,
    'M5 assigned appearance hydrated',
    () => typeof s.playerAppearance?.base === 'string' && s.playerAppearance.base.startsWith('runtime:'),
    30000,
  );
  const initialBase = s.playerAppearance!.base!;
  const initial = await waitModelReady(s, 'M5 initial appearance');
  if ((initial.meshes ?? 0) < 1 || (initial.materials ?? 0) < 1) {
    throw Error('M5 assigned appearance did not render geometry/materials: ' + JSON.stringify(initial));
  }
  await waitFor(s, 'Modular hair', () => s.modelState?.('local')?.parts === 1);
  const joinMs = performance.now() - started;
  const coldMs = performance.now() - firstOpen;
  const coldBytes = s.gatewayContent!.counters.appearanceBytes;
  const headers = { Authorization: 'Bearer ' + s.realm!.token, 'Content-Type': 'application/json' };
  if (s.playerAppearance?.parts?.[0].color !== expected) throw Error('Wrong local tint');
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
  const directory = async () => {
    const response = await fetch(url + '/dimensions', {
      headers,
      method: 'POST',
      body: JSON.stringify({ op: 'list' }),
    });
    if (!response.ok) throw Error('Pocket listing failed');
    return (await response.json()).spaces as { id: string; name: string; loaded: boolean }[];
  };
  const legacy = (await directory()).find((space) => space.name === 'Legacy garden');
  const visits: Record<string, unknown>[] = [];
  const enter = async (name: string) => {
    const before = { ...s.gatewayContent!.counters };
    await openOnline();
    await click('Dimensions');
    const destination = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>('.realm[open] .pocket-list button.destination'),
      ).find((b) => b.textContent?.startsWith(name));
    await waitFor(s, 'Pocket ' + name, destination);
    destination()!.click();
    const start = performance.now();
    await click('Visit ' + name);
    await waitFor(
      s,
      'Pocket ready ' + name,
      () =>
        s.active.name === name &&
        s.remote?.isReady &&
        !s.loading &&
        s.playerAppearance?.base === initialBase &&
        s.modelState?.('local')?.parts === 1,
    );
    const node = (title: string) => [...s.graph.nodes.values()].find((n) => n.name === title);
    const ready = (title: string) => {
      const e = node(title);
      const model = e && s.modelState?.(e.id);
      return model?.state === 'ready' && !!model.meshes && !!model.materials;
    };
    const old = name === 'Legacy garden';
    await waitFor(s, 'Visitor rendering ' + name, () =>
      ready(old ? 'Garden override' : 'Garden figure'),
    );
    if (old) {
      await waitFor(
        s,
        'Both pinned statues',
        () => ready('Gateway Statue V1') && ready('Gateway Statue V2'),
      );
      const keys = ['Gateway Statue V1', 'Gateway Statue V2'].map(
        (n) => s.modelState?.(node(n)!.id)?.key,
      );
      if (keys[0] === keys[1] || !node('Retained marker'))
        throw Error('Lost migrated contents or revisions');
      const engine = [...s.graph.nodes.values()].find((e) =>
        e.mesh?.endsWith('Superhero_Female_FullBody.gltf'),
      );
      if (!engine) throw Error('Engine placement lost');
      await waitFor(s, 'Bundled figure', () => s.modelState?.(engine.id)?.state === 'ready');
    }
    const after = s.gatewayContent!.counters;
    visits.push({
      name,
      ms: performance.now() - start,
      resourceBytes: after.runtimeResourceBytes - before.runtimeResourceBytes,
      documentBytes: after.runtimeDocumentBytesFetched - before.runtimeDocumentBytesFetched,
      documentHits: after.runtimeDocumentCacheHits - before.runtimeDocumentCacheHits,
      stats: s.modelStats?.(),
    });
  };
  const leave = async (zone = 'amberwind') => {
    await openOnline();
    await click('return');
    await waitFor(
      s,
      'Return from pocket',
      () =>
        s.active.id === zone &&
        !s.loading &&
        s.remote?.isReady &&
        s.playerAppearance?.base === initialBase &&
        s.modelState?.('local')?.parts === 1,
    );
    Object.assign(visits.at(-1)!, {
      after: s.modelStats?.(),
      scopes: s.gatewayContent?.activeAppearanceCount,
    });
  };
  if (s.active.id === 'harbor') {
    if (legacy) {
      await openOnline();
      await click('amberwind');
      await waitFor(
        s,
        'Reconnected',
        () => s.active.id === 'amberwind' && !s.loading && s.remote?.isReady,
      );
      await enter('Legacy garden');
      await leave();
    }
    return { restarted: true, key: initial.key, visits };
  }
  const barrier = async (step: string) => {
    const endpoint = 'http://127.0.0.1:' + auth.m5Port + '/' + step;
    const deadline = performance.now() + 20000;
    while (
      (await (
        await fetch(endpoint, { method: isObserver ? 'POST' : 'GET', cache: 'no-store' })
      ).text()) !== '1'
    ) {
      if (performance.now() > deadline) throw Error('Observer timeout ' + step);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const peerReady = () =>
    [...(s.remote?.others.keys() ?? [])].some((id) => {
      const peer = s.remote?.appearances.get(id);
      return (
        peer?.base &&
        peer.base !== initialBase &&
        peer.parts?.[0]?.color === (isObserver ? '#663322' : '#228844') &&
        s.modelState?.(id)?.state === 'ready' &&
        s.modelState?.(id)?.parts === 1 &&
        s.modelState?.(id)?.key !== initial.key
      );
    });
  await waitFor(s, 'Concurrent modular peer', peerReady);
  s.openGatewayAppearance = originalOpen;
  const scopesWithPeer = s.gatewayContent!.activeAppearanceCount;
  if (isObserver) {
    const peerAppearance = [...opened]
      .reverse()
      .find((entry) => entry.color === '#663322' && entry.token !== opened[0]?.token);
    if (!peerAppearance) throw Error('Missing peer appearance token');
    const metadataPath =
      url + '/content/runtime/appearances/' + peerAppearance.token;
    const snapshot = await (await fetch(metadataPath, { headers })).json();
    const hair = snapshot.dependencies.find((d: { id: string }) => d.id.endsWith('/private-hair.gltf'));
    if (!hair) throw Error('Peer appearance is missing the private hair dependency');
    const blobPath =
      metadataPath + '/resources/' + encodeURIComponent(hair.id) + '/blob?revision=' + hair.revision;
    const discovery = await fetch(url + '/content/resources/' + encodeURIComponent(hair.id), {
      headers,
    });
    if (![403, 404].includes(discovery.status)) throw Error('Private part discoverable');
    const denied = await fetch(url + '/character/appearance', { method: 'DELETE', headers });
    if (denied.status !== 403) throw Error('Unauthorized clear status ' + denied.status);
    const catalog = await (await fetch(url + '/content?kind=representation', { headers })).json();
    if (catalog.resources?.some((r: { id: string }) => r.id.endsWith(':appearances/hero.json')))
      throw Error('Private representation discoverable');
    await barrier('joined');
    await waitFor(
      s,
      'Peer interest leave',
      () =>
        !s.remote?.others.size &&
        s.gatewayContent!.activeAppearanceCount < scopesWithPeer,
    );
    for (const path of [metadataPath, blobPath]) {
      if ((await fetch(path, { headers })).status !== 403)
        throw Error('Interest departure failed to revoke private resources');
    }
    await barrier('departed');
    await waitFor(s, 'Peer interest reentry', peerReady);
    await barrier('returned');
    if (legacy) {
      await enter('Legacy garden');
      await waitFor(s, 'Pocket peer', peerReady);
      const pocketScopes = s.gatewayContent!.activeAppearanceCount;
      await barrier('personal');
      await waitFor(
        s,
        'Pocket lost interest',
        () =>
          !s.remote?.others.size &&
          s.gatewayContent!.activeAppearanceCount < pocketScopes,
      );
      await barrier('pocketAway');
      await waitFor(s, 'Pocket regained interest', peerReady);
      await barrier('pocketBack');
    }
    await waitFor(s, 'Observed live clear', () =>
      [...s.remote!.others.keys()].some(
        (id) => s.remote?.appearances.get(id) === null && s.modelState?.(id)?.state === 'fallback',
      ),
    );
    await barrier('cleared');
    await waitFor(s, 'Observed replacement', peerReady);
    await barrier('replaced');
    await waitFor(s, 'Peer travel', () => !s.remote?.others.size, 60000);
    return { observed: true, stats: s.modelStats?.() };
  }
  const teleport = async (offset: number) => {
    const point = { ...s.active.spawns.start };
    point.x += offset;
    const response = await fetch(url + '/admin/players/appearance_observer/teleport', {
      method: 'POST',
      headers,
      body: JSON.stringify({ zone: s.active.id, point }),
    });
    if (!response.ok) throw Error('Interest teleport failed ' + (await response.text()));
  };
  await barrier('joined');
  await teleport(200);
  await waitFor(
    s,
    'Interest leave',
    () => !s.remote?.others.size && s.gatewayContent!.activeAppearanceCount < scopesWithPeer,
  );
  await barrier('departed');
  await teleport(0);
  await waitFor(s, 'Interest reentry', peerReady);
  await barrier('returned');
  if (legacy) {
    await enter('Legacy garden');
    await waitFor(s, 'Pocket observer', peerReady);
    await barrier('personal');
    await teleport(200);
    await barrier('pocketAway');
    await teleport(0);
    await barrier('pocketBack');
    const resource =
      url + '/content/resources/' + encodeURIComponent('u-space-author:prefabs/garden.json');
    for (const res of [
      await fetch(resource, { headers }),
      await fetch(resource + '/duplicate', { headers, method: 'POST', body: '{}' }),
    ])
      if (![403, 404].includes(res.status)) throw Error('Visitor reused restricted resource');
    const edit = await fetch(url + '/worlds/' + legacy.id + '/author', { headers, method: 'POST' });
    if (edit.ok) throw Error('Visitor became editor');
  }
  const listing = await (await fetch(url + '/content?kind=representation', { headers })).json();
  const source = listing.resources.find((item: { id: string }) =>
    item.id.endsWith(':appearances/hero.json'),
  );
  if (!source) throw Error('Missing assignment source');
  // Inject a temporary failure in this client only. The persisted snapshot
  // must still be readable and the next authoritative assignment must win.
  const assign = () =>
    fetch(url + '/character/appearance', {
      headers,
      method: 'PUT',
      body: JSON.stringify({ id: source.id, revision: source.publishedRevision }),
    });
  let failed = false;
  s.openGatewayAppearance = async () => {
    failed = true;
    throw Error('Temporary verification outage');
  };
  const fallback = await (await assign()).json();
  await waitFor(s, 'Temporary fallback', () => failed && s.modelState?.('local')?.state === 'fallback');
  s.openGatewayAppearance = originalOpen;
  const persisted = await (
    await fetch(url + '/content/runtime/appearances/' + fallback.appearanceId, { headers })
  ).json();
  if (persisted.representation?.parts?.[0].color !== expected)
    throw Error('Fallback corrupted appearance');
  const cycles = [];
  for (let i = 0; i < 6; i++) {
    const cleared = await fetch(url + '/character/appearance', { headers, method: 'DELETE' });
    if (!cleared.ok) throw Error('Live clear failed ' + cleared.status);
    await waitFor(
      s,
      'Live clear',
      () => !s.playerAppearance && s.modelState?.('local')?.state === 'fallback',
    );
    if (!i) await barrier('cleared');
    const released = s.modelStats?.();
    const beforeBytes = s.gatewayContent!.counters.runtimeResourceBytes;
    const begin = performance.now();
    const assigned = await assign();
    if (!assigned.ok) throw Error('Live assignment failed ' + assigned.status);
    await waitFor(
      s,
      'Live modular assignment',
      () =>
        s.playerAppearance?.base === initialBase &&
        s.modelState?.('local')?.state === 'ready' &&
        s.modelState?.('local')?.parts === 1,
    );
    const elapsedMs = performance.now() - begin;
    if (!i) await barrier('replaced');
    cycles.push({
      bytes: s.gatewayContent!.counters.runtimeResourceBytes - beforeBytes,
      scopes: s.gatewayContent!.activeAppearanceCount,
      ms: elapsedMs,
      released,
      ready: s.modelStats?.(),
    });
  }
  if (legacy) {
    await leave();
    await enter('New garden');
    await leave();
    for (let i = 0; i < 2; i++) {
      const start = performance.now();
      while ((await directory()).find((p) => p.id === legacy.id)?.loaded) {
        if (performance.now() - start > 20000) throw Error('Pocket was not unloaded');
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const idleMs = performance.now() - start;
      await enter('Legacy garden');
      Object.assign(visits.at(-1)!, { idleMs });
      await leave();
    }
  }
  // Complete an older, already-authorized load after the operator has assigned a new appearance.
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let pending = false;
  let staleReleased = false;
  s.openGatewayAppearance = async (token) => {
    const scope = await originalOpen(token);
    const release = scope.release.bind(scope);
    let released = false;
    scope.release = () => {
      if (released) return;
      released = true;
      staleReleased = true;
      release();
    };
    pending = true;
    await gate;
    return scope;
  };
  const other = listing.resources.find((r: { id: string }) =>
    r.id.endsWith(':appearances/observer.json'),
  );
  const delayed = await fetch(url + '/character/appearance', {
    headers,
    method: 'PUT',
    body: JSON.stringify({ id: other.id, revision: other.publishedRevision }),
  });
  if (!delayed.ok) throw Error('Delayed assignment failed');
  await waitFor(s, 'Pending appearance', () => pending);
  s.openGatewayAppearance = originalOpen;
  const press = async (selector: string, text: string) => {
    const find = () =>
      Array.from(document.querySelectorAll<HTMLElement>(selector)).find(
        (el) => !el.matches(':disabled') && el.textContent?.includes(text),
      );
    await waitFor(s, 'Admin ' + text, find, 12000);
    find()!.click();
  };
  canvas.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
  );
  await press('.game-menu[open] button', 'Realm Administration');
  await press('.admin-nav button', 'Accounts');
  await press('.adm-table tbody tr', auth.account);
  await press('.adm-panel .obj-field-main', 'Choose representation');
  await press('.picker-body button', source.id);
  await waitFor(s, 'Admin exact preview', () => {
    const panel = document.querySelector('.admin-dialog[open] .adm-panel');
    if (!panel) throw Error('Admin panel closed during resource selection');
    const error = panel.querySelector('[role="alert"]');
    if (error) throw Error('Preview failed ' + error.textContent);
    return panel.querySelector('.gateway-preview[data-state="ready"]');
  });
  const selected = document.querySelector<HTMLSelectElement>(
    '.adm-panel select[aria-label="Representation revision"]',
  );
  if (selected?.value !== source.publishedRevision) throw Error('Admin preview revision mismatch');
  await press('.adm-panel section button', 'Replace');
  await waitFor(
    s,
    'Admin replacement',
    () => s.playerAppearance?.base === initialBase && s.modelState?.('local')?.parts === 1,
  );
  resume();
  await waitFor(s, 'Stale scope release', () => staleReleased);
  if (s.playerAppearance?.base !== initialBase)
    throw Error('Stale assignment changed the current model');
  await press('.adm-panel section button', 'Clear');
  await waitFor(s, 'Admin clear', () => s.modelState?.('local')?.state === 'fallback');
  await press('.adm-panel section button', 'Assign');
  await waitFor(
    s,
    'Admin assign',
    () => s.playerAppearance?.base === initialBase && s.modelState?.('local')?.parts === 1,
  );
  await press('.admin-topbar button', 'Close');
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
  const travel = async (exit: string, zone: string) => {
    await openOnline();
    await click(exit);
    await waitFor(
      s,
      'Travel to ' + zone,
      () =>
        s.active.id === zone &&
        !s.loading &&
        s.remote?.isReady &&
        s.playerAppearance?.base === initialBase &&
        s.modelState?.('local')?.parts === 1,
    );
  };
  await travel('harbor', 'harbor');
  await travel('amberwind', 'amberwind');
  await travel('gallery', 'gallery');
  await travel('return', 'amberwind');
  await openOnline();
  await click('Dimensions');
  const template = () =>
    Array.from(
      document.querySelectorAll<HTMLButtonElement>('.realm[open] .pocket-list button.destination'),
    ).find((b) => b.textContent?.startsWith('Cavern'));
  await waitFor(s, 'Cavern template', template);
  template()!.click();
  const field = () =>
    document.querySelector<HTMLInputElement>('.realm[open] .pocket-list input[maxlength="64"]');
  await waitFor(s, 'Pocket name', field);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), 'M5 Cave');
  field()!.dispatchEvent(new Event('input', { bubbles: true }));
  await click('Create dimension');
  for (let visit = 0; visit < 2; visit++) {
    if (visit) {
      await openOnline();
      await click('Dimensions');
      const space = () =>
        Array.from(
          document.querySelectorAll<HTMLButtonElement>('.realm[open] .pocket-list button.destination'),
        ).find((button) => button.textContent?.includes('M5 Cave'));
      await waitFor(s, 'Existing pocket', space);
      space()!.click();
    }
    await click('Visit M5 Cave');
    await waitFor(
      s,
      'Pocket appearance',
      () =>
        s.active.id.startsWith('pd_') &&
        !s.loading &&
        s.playerAppearance?.base === initialBase &&
        s.modelState?.('local')?.parts === 1,
    );
    await travel('return', 'amberwind');
  }
  await travel('harbor', 'harbor');
  return {
    m5Join: {
      visits,
      joinMs,
      coldMs,
      coldBytes,
      cycles,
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
