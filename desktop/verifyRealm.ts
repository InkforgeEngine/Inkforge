import type { Session } from '../src/engine/session';
import type { DownloadCache } from '../src/resources/cache';
import { account } from '../src/multiplayer/client';
import { GatewayContentSession } from '../src/resources/gatewayContent';
import { sha256 } from '../src/resources/catalog';
import { modelEntriesFromDescriptors } from '../src/editor/modelPickerData';
import {
  AI_DIAG_CHANNEL,
  type AiDiagnosticProviderView,
  type AiDiagnosticServerMessage,
} from '../src/engine/ai/diagnosticsContract';
import { channel as encodeChannel } from '../Server/packages/shared/network';

export type VerifyAuth = {
  valePort?: number;
  account?: string;
  password?: string;
  plainAccount?: string;
  plainPassword?: string;
};

/** Observe two different mixer times in the real desktop WebView. */
export async function checkValeAnimation(s: Session) {
  const deadline = performance.now() + 18000;
  const samples = new Map<string, number>();
  const moving = new Set<string>();
  while (performance.now() < deadline) {
    const mira = [...s.graph.nodes.values()].find((node) => node.name === 'Warden Mira');
    for (const id of ['local', mira?.id]) {
      if (!id) continue;
      const anim = s.modelState?.(id)?.animation;
      if (anim?.error) throw Error(id + ': ' + anim.error);
      if (!anim?.playing || !anim.activeClip) continue;
      if (samples.has(id) && samples.get(id) !== anim.elapsed) moving.add(id);
      samples.set(id, anim.elapsed);
    }
    if (mira && moving.has('local') && moving.has(mira.id)) {
      return { player: s.modelState?.('local')?.animation?.activeClip,
        mira: s.modelState?.(mira.id)?.animation?.activeClip };
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw Error('Vale animation timeout: ' + JSON.stringify(s.modelState?.('local')?.animation) +
    ' moving=' + [...moving].join(','));
}

// Run inside the packaged WebView only on a native smoke-test request.
export async function exerciseRealm(
  s: Session,
  realm: string,
  studio: boolean,
  cache: DownloadCache,
  auth: VerifyAuth = {},
) {
  const url = 'http://127.0.0.1:' + (auth.valePort || 7310);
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
  const name = auth.account || (studio ? 'studio_check' : 'player_check');
  const password = auth.password || crypto.randomUUID();
  const initialAction = auth.account ? 'Sign in' : 'Create account';
  const plainName = auth.plainAccount;
  const plainPassword = auth.plainPassword;
  async function login(action: string, zone: string, account = name, secret = password) {
    await click('Multiplayer');
    const gateway = () => document.querySelector<HTMLSelectElement>('.realm[open] select[name=gateway]');
    // The select renders a "No gateways configured" placeholder option before the
    // asynchronous gateway list loads, so options.length is truthy immediately.
    // Wait for the real loopback option to appear.
    const option = () => Array.from(gateway()?.options ?? []).find((entry) => entry.dataset.url === url);
    await wait('Local Vale', option);
    gateway()!.value = option()!.value;
    document.querySelector<HTMLInputElement>('.realm input[name=name]')!.value = account;
    document.querySelector<HTMLInputElement>('.realm input[name=password]')!.value = secret;
    await click(action);
    await wait(
      action,
      () =>
        s.remote?.can('server.connect') &&
        s.remote?.isReady &&
        !s.loading &&
        s.active.id === zone,
    );
  }
  async function disconnect() {
    await click('Online');
    await click('Disconnect');
    await wait('Local runtime', () => !s.remote && s.mode === 'runtime' && s.active.id === s.zone.id);
  }
  const graphEntityId = (entityName: string) => {
    for (const [id, node] of s.graph?.nodes ?? []) {
      if (node.name === entityName) return id;
    }
    return '';
  };
  const waitRenderedEntity = async (entityName: string, timeout = 30000) => {
    let id = '';
    await wait(`${entityName} present`, () => {
      id = graphEntityId(entityName);
      return Boolean(id);
    }, timeout);
    const deadline = performance.now() + timeout;
    let model = s.modelState?.(id);
    while (model?.state !== 'ready') {
      if (model?.state === 'failed') {
        throw Error(`${entityName} model load failed: ${model.error ?? 'unknown error'}`);
      }
      if (performance.now() > deadline) {
        throw Error(`${entityName} render timeout: ${JSON.stringify(model)} logs=${s.logs.slice(-10).join(' | ')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      model = s.modelState?.(id);
    }
    model = s.modelState!(id)!;
    if (!model.key || (model.meshes ?? 0) < 1 || (model.materials ?? 0) < 1) {
      throw Error(`${entityName} did not produce a rendered model: ${JSON.stringify(model)}`);
    }
    return gridEntity(id, model);
  };
  const gridEntity = (
    id: string,
    model: NonNullable<ReturnType<NonNullable<typeof s.modelState>>>,
  ) => ({
    id,
    state: model.state,
    key: model.key,
    format: model.format,
    meshes: model.meshes ?? 0,
    materials: model.materials ?? 0,
    textures: model.textureFingerprints?.length ?? 0,
    textureFingerprints: model.textureFingerprints ?? [],
  });

  // Hosted authoritative diagnostics: use the shared client provider (also used by
  // the hosted Studio panel) against the real packaged transport. This deliberately
  // does not depend on Studio-only imports or browser test helpers.
  async function inspectHostedDiagnostics() {
    if (!s.remote?.canInspectAi()) throw Error('Authorised account lacks hosted AI inspect capability');
    const { HostedAiDiagnosticProvider } = await import('../src/multiplayer/hostedDiagnosticsProvider');
    const provider = new HostedAiDiagnosticProvider(s.remote);
    let view: AiDiagnosticProviderView | undefined;
    const stop = provider.subscribe((next) => {
      view = next;
    });
    try {
      await wait('Hosted diagnostics agent list', () => (view?.agents.length ?? 0) > 0, 15000);
      const target = view!.agents.find((agent) => agent.name === npcName) ?? view!.agents[0];
      provider.selectAgent(target.entityId);
      await wait(
        'Hosted diagnostics authoritative snapshot',
        () =>
          view?.state === 'active' &&
          view.snapshot?.source.kind === 'hosted' &&
          view.snapshot.zoneId === s.remote?.zoneId &&
          view.snapshot.agent.enabled &&
          view.snapshot.agent.config?.enabled === true &&
          (view.snapshot.agent.lastDecision !== undefined ||
            view.snapshot.agent.counters.decisions > 0),
        20000,
      );
      const snapshot = view!.snapshot!;
      return {
        source: snapshot.source.kind,
        zoneId: snapshot.zoneId,
        entityId: target.entityId,
        name: target.name,
        sequence: snapshot.sequence,
        decisions: snapshot.agent.counters.decisions,
        candidates: snapshot.agent.lastDecision?.outcomes?.length ?? 0,
      };
    } finally {
      stop();
      provider.dispose();
    }
  }

  async function deniedHostedDiagnostics() {
    const remote = s.remote;
    if (!remote) throw Error('Ordinary account is not connected');
    if (remote.canInspectAi()) throw Error('Ordinary account unexpectedly has hosted AI inspect capability');
    if (document.querySelector('.ai-diag-toggle')) throw Error('Ordinary account sees hosted diagnostics control');
    const received: AiDiagnosticServerMessage[] = [];
    const stop = remote.onAiDiagnostic((message) => received.push(message));
    try {
      // Bypass the client guard solely to exercise authoritative server enforcement
      // through the real packaged transport, as an ordinary account could craft packets.
      const rawSend = (remote as unknown as { send(data: Uint8Array): void }).send.bind(remote);
      rawSend(encodeChannel(AI_DIAG_CHANNEL, 'list', { requestId: 'ordinary-denied' }));
      await wait(
        'Hosted diagnostics list denial',
        () => received.some((message) => message.kind === 'status' && message.status === 'denied'),
        8000,
      );
      rawSend(
        encodeChannel(AI_DIAG_CHANNEL, 'subscribe', {
          entityId: 'not-an-agent',
          subscriptionId: 'ordinary-denied-sub',
        }),
      );
      await wait(
        'Hosted diagnostics subscribe denial',
        () =>
          received.some(
            (message) =>
              message.kind === 'status' &&
              message.status === 'denied' &&
              message.subscriptionId === 'ordinary-denied-sub',
          ),
        8000,
      );
      if (received.some((message) => message.kind === 'snapshot')) {
        throw Error('Ordinary account received hosted diagnostics snapshot');
      }
      const { HostedAiDiagnosticProvider } = await import('../src/multiplayer/hostedDiagnosticsProvider');
      const provider = new HostedAiDiagnosticProvider(remote);
      let state = '';
      const stopProvider = provider.subscribe((view) => {
        state = view.state;
      });
      provider.dispose();
      stopProvider();
      if (state !== 'denied') throw Error('Hosted provider did not reject ordinary account');
      return { denied: true, uiHidden: true, snapshots: 0 };
    } finally {
      stop();
    }
  }
  await cache.clear();
  await login(initialAction, 'amberwind');
  if (auth.valePort) return checkValeAnimation(s);
  await wait('Other avatar', () => s.remote?.others.size === 1);

  // Gateway-managed exact resources are hydrated into the real client runtime,
  // not just metadata: two model revisions with identical root glTF bytes but
  // different texture dependencies, a private placed prefab, a direct resource
  // model entity and a server-spawned gateway prefab entity.
  const gatewayStatueV1 = await waitRenderedEntity('Gateway Statue V1');
  const gatewayStatueV2 = await waitRenderedEntity('Gateway Statue V2');
  const gatewayPrivateStatue = await waitRenderedEntity('Gateway Private Statue');
  const gatewayDirectModel = await waitRenderedEntity('Gateway Direct Model');
  const gatewaySpawnedStatue = await waitRenderedEntity('Gateway Spawned Statue', 40000);
  const gatewayModels = {
    statueV1: gatewayStatueV1,
    statueV2: gatewayStatueV2,
    privateStatue: gatewayPrivateStatue,
    directModel: gatewayDirectModel,
    spawnedStatue: gatewaySpawnedStatue,
  };
  if (gatewayStatueV1.key === gatewayStatueV2.key) {
    throw Error('Two exact model revisions unexpectedly shared a decoded model cache key');
  }
  if (
    !gatewayStatueV1.textures ||
    !gatewayStatueV2.textures ||
    JSON.stringify(gatewayStatueV1.textureFingerprints) ===
      JSON.stringify(gatewayStatueV2.textureFingerprints)
  ) {
    throw Error(
      'Byte-identical model root with different texture revisions did not render distinct materials: ' +
        JSON.stringify(gatewayModels),
    );
  }
  if (gatewayPrivateStatue.state !== 'ready' || gatewayDirectModel.state !== 'ready' || gatewaySpawnedStatue.state !== 'ready') {
    throw Error('Gateway-hosted entity rendering failed');
  }
  if (!s.gatewayContent) throw Error('Authenticated client gateway content session is missing');
  await s.gatewayContent.refreshCatalog();
  const authoringPrefabs = s.resources.list('prefab').map((descriptor) => descriptor.id);
  if (authoringPrefabs.includes('demo:prefabs/private-statue')) {
    throw Error('Private placed prefab leaked into independent authoring discovery');
  }
  if (!authoringPrefabs.includes('demo:prefabs/statue-v1')) {
    throw Error('Public gateway prefab missing from authoring discovery');
  }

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
  const npcNode = s.sim?.scene.nodes.get(npcId);
  const npc = {
    name: npcName,
    distance: Math.hypot(npcMoved!.x - npcStart!.x, npcMoved!.z - npcStart!.z),
    rendered: true,
    representation:
      npcNode?.representation?.base?.includes('Superhero_Male_FullBody') === true &&
      (npcNode.representation?.parts?.length ?? 0) >= 2,
    onScreen:
      projected.visible &&
      !!canvas &&
      projected.x >= 0 &&
      projected.x <= canvas.clientWidth &&
      projected.y >= 0 &&
      projected.y <= canvas.clientHeight,
  };
  await wait(
    'Authoritative local player appearance',
    () =>
      s.playerAppearance?.base?.includes('Superhero_Female_FullBody') === true &&
      (s.playerAppearance?.parts?.length ?? 0) === 2,
    15000,
  );
  await wait(
    'Authoritative remote player appearance',
    () => {
      const peer = [...(s.remote?.others.keys() ?? [])][0];
      if (peer === undefined) return false;
      const appearance = s.remote?.appearances.get(peer);
      return (
        appearance?.base?.includes('Superhero_Female_FullBody') === true &&
        appearance.parts?.length === 2
      );
    },
    15000,
  );
  const peerId = [...(s.remote?.others.keys() ?? [])][0];
  const peerAppearance = peerId !== undefined ? s.remote?.appearances.get(peerId) : undefined;
  await wait(
    'Packaged assembled character models ready',
    () => {
      const local = s.modelState?.('local');
      const npcModel = s.modelState?.(npcId);
      const peerModel = peerId !== undefined ? s.modelState?.(peerId) : undefined;
      return (
        local?.state === 'ready' &&
        local.parts === 2 &&
        npcModel?.state === 'ready' &&
        (npcModel.parts ?? 0) >= 2 &&
        peerModel?.state === 'ready' &&
        peerModel.parts === 2
      );
    },
    30000,
  );
  if (s.modelState?.(npcId)?.parts !== (npcNode?.representation?.parts?.length ?? 0)) {
    throw Error(
      `Packaged modular clothing did not attach: ${s.modelState?.(npcId)?.parts} / ${npcNode?.representation?.parts?.length}`,
    );
  }
  const modelStates = {
    local: s.modelState?.('local')?.state,
    npc: s.modelState?.(npcId)?.state,
    peer: peerId !== undefined ? s.modelState?.(peerId)?.state : undefined,
  };
  const appearance = {
    local: s.playerAppearance?.base?.includes('Superhero_Female_FullBody') === true,
    localParts: s.playerAppearance?.parts?.length ?? 0,
    peer: peerAppearance?.base?.includes('Superhero_Female_FullBody') === true,
    peerParts: peerAppearance?.parts?.length ?? 0,
    modelStates,
  };
  let runtimeNpcId = '';
  await wait(
    'Runtime-spawned NPC replicated',
    () => {
      for (const node of (s.graph?.nodes ?? new Map()).values()) {
        if (node.name === 'Runtime Scout' && s.graph.enabled.has(node.id)) {
          runtimeNpcId = node.id;
          return true;
        }
      }
      return false;
    },
    30000,
  );
  await wait(
    'Runtime-spawned NPC assembled',
    () => {
      const state = runtimeNpcId ? s.modelState?.(runtimeNpcId) : undefined;
      return state?.state === 'ready' && (state.parts ?? 0) >= 2;
    },
    30000,
  );
  const runtimeNode = runtimeNpcId ? s.graph.nodes.get(runtimeNpcId) : undefined;
  const runtimeModel = runtimeNpcId ? s.modelState?.(runtimeNpcId) : undefined;
  const runtimeNpc = {
    found: !!runtimeNode,
    represented:
      runtimeNode?.representation?.base?.includes('Superhero_Female_FullBody') === true &&
      (runtimeNode.representation?.parts?.length ?? 0) >= 2,
    modelState: runtimeModel?.state,
    parts: runtimeModel?.parts ?? 0,
    rendered: !!runtimeNpcId && s.graph.nodes.has(runtimeNpcId),
  };
  const hostedDiagnostics = await inspectHostedDiagnostics();
  const { inputArbiter } = await import('../src/ui/inputArbiter');
  const gameplayReady = () => !inputArbiter.blocksGameplayHotkeys(document.querySelector('canvas'));
  await wait('Inventory keyboard focus', gameplayReady);
  document
    .querySelector('canvas')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', bubbles: true }));
  await wait('Private inventory', () =>
    document.querySelector('.char-panel button[aria-label="Book of Runes"]'),
  ).catch(error => {
    throw Error(String(error) + JSON.stringify({
      panel: !!document.querySelector('.char-panel'), dead: s.isLocalPlayerDead,
      items: s.characterSheet?.items.map(i => i.id), dialog: document.querySelector('dialog[open]')?.className,
    }));
  });
  document.querySelector<HTMLButtonElement>('.char-panel button[aria-label="Book of Runes"]')!.click();
  await wait('Learn action', () => document.querySelector('.char-panel footer .primary'));
  document.querySelector<HTMLButtonElement>('.char-panel footer .primary')!.click();
  await wait('Learned power', () => s.remote?.sheet?.powers.lore?.includes('earned'));
  document.querySelector<HTMLButtonElement>('.char-panel button[aria-label="Close character"]')!.click();
  await wait('Character panel closed', () => !document.querySelector('.char-panel') && gameplayReady());
  if (studio) s.sendChat('Observer ready for signal');
  else await wait('Observer readiness', () =>
    s.chatMessages.some(m => m.text === 'Observer ready for signal'), 30000);
  const signal = () => s.active.entities.find((e) => e.name === 'West signal')?.active;
  if (!studio) {
    const west = graphEntityId('West signal');
    await wait('West signal interaction prompt', () =>
      document.querySelector('.interact-popup')?.textContent?.includes('West signal'));
    s.dispatchEvent(new CustomEvent('focusInteraction', { detail: west }));
    await wait('West signal highlighted', () =>
      document.querySelector('.interact-popup.single, .interact-popup .active')?.textContent?.includes('West signal'));
    // Let the prompt install the keyboard handler for the highlighted option.
    await new Promise(resolve => setTimeout(resolve, 100));
    const canvas = document.querySelector('canvas')!;
    for (const type of ['keydown', 'keyup'])
      canvas.dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: 'e', code: 'KeyE' }));
  }
  await wait('Replicated west signal', signal).catch(error => {
    throw Error(String(error) + JSON.stringify({
      prompt: document.querySelector('.interact-popup')?.textContent,
      dead: s.isLocalPlayerDead, peerDead: s.isPeerDead(peerId!),
      signal: s.graph.nodes.get(graphEntityId('West signal'))?.active,
    }));
  });
  // Check the rendered avatar and HUD on each side, then use zone chat
  // as a barrier so a fast player cannot revive ahead of the observer.
  const target = studio ? peerId! : 'local';
  const overlay = () => document.querySelector<HTMLButtonElement>('.ph-death-overlay .ph-respawn-btn');
  await wait('Downed avatar', () => s.modelState?.(target)?.downedPose);
  const deathPose = s.modelState?.(target)?.downedPose;
  if (studio) {
    if (overlay() || s.isLocalPlayerDead || !s.isPeerDead(peerId!)) throw Error('Incorrect observer death state');
    s.sendChat('Observer confirmed downed avatar');
  } else {
    await wait('Local respawn button', overlay);
    await wait('Observer death confirmation', () =>
      s.chatMessages.some(m => m.text === 'Observer confirmed downed avatar'), 30000);
    overlay()!.click();
  }
  await wait('Revived avatar', () =>
    !overlay() && !s.modelState?.(target)?.downedPose &&
    (studio ? !s.isPeerDead(peerId!) : !s.isLocalPlayerDead), 30000);
  if (!studio) await wait('Studio departure', () => s.remote?.others.size === 0);
  let harborGatewayStatue: ReturnType<typeof gridEntity> | undefined;
  const modelStatsBeforeHarbor = s.modelStats?.();
  for (const zone of ['mill', 'harbor']) {
    await click('Online');
    await click(zone);
    await wait(
      'Travel to ' + zone,
      () => s.active.id === zone && !s.loading && s.remote?.can('server.travel'),
    );
    if (zone === 'harbor') {
      harborGatewayStatue = await waitRenderedEntity('Gateway Statue V1');
      if (harborGatewayStatue.key !== gatewayStatueV1.key) {
        throw Error('Shared gateway model was decoded as a different resource after cross-server travel');
      }
      if (
        JSON.stringify(harborGatewayStatue.textureFingerprints) !==
        JSON.stringify(gatewayStatueV1.textureFingerprints)
      ) {
        throw Error('Shared gateway model texture binding changed after travel');
      }
    }
  }
  const modelStatsBeforeTravel = modelStatsBeforeHarbor;
  const modelStatsAfterHarbor = s.modelStats?.();
  if (
    (modelStatsAfterHarbor?.cacheHits ?? 0) <=
    (modelStatsBeforeTravel?.cacheHits ?? 0)
  ) {
    throw Error(
      `Cross-server travel did not reuse a decoded shared model: ${JSON.stringify({ before: modelStatsBeforeTravel, after: modelStatsAfterHarbor })}`,
    );
  }
  const gatewayTravelCounters = { ...s.gatewayContent!.counters };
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
  let ordinaryDiagnostics: { denied: boolean; uiHidden: boolean; snapshots: number } | undefined;
  if (plainName && plainPassword) {
    await login('Sign in', 'amberwind', plainName, plainPassword);
    ordinaryDiagnostics = await deniedHostedDiagnostics();
    await disconnect();
  }
  if (!ordinaryDiagnostics) throw Error('Ordinary account verification credentials were not supplied');
  let gatewayModal:
    | {
        signedIn: boolean;
        publicPrefabDiscovered: boolean;
        privatePrefabHidden: boolean;
        previewReady: boolean;
        signedOut: boolean;
      }
    | undefined;
  if (studio) {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F2', code: 'F2', bubbles: true, cancelable: true }),
    );
    const gatewayButton = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Gateway',
      );
    await wait('Editor gateway button', gatewayButton, 15000);
    gatewayButton()!.click();
    const modal = () => document.querySelector<HTMLElement>('.gateway-content-modal');
    const gatewaySelect = () =>
      modal()?.querySelector<HTMLSelectElement>('select[name=gateway]');
    await wait('Gateway modal', modal, 15000);
    await wait(
      'Gateway modal gateway option',
      () =>
        Array.from(gatewaySelect()?.options ?? []).some(
          (option) => option.dataset.url === url,
        ),
      15000,
    );
    const option = Array.from(gatewaySelect()!.options).find(
      (entry) => entry.dataset.url === url,
    );
    gatewaySelect()!.value = option!.value;
    gatewaySelect()!.dispatchEvent(new Event('change', { bubbles: true }));
    const form = () => modal()?.querySelector('form');
    form()!.querySelector<HTMLInputElement>('input[name=name]')!.value = name;
    form()!.querySelector<HTMLInputElement>('input[name=password]')!.value = password;
    form()!.querySelector<HTMLButtonElement>('button[value="login"]')!.click();
    await wait(
      'Gateway modal signed in',
      () =>
        Boolean(s.gatewayContent) &&
        Boolean(modal()?.querySelector('.gateway-import')) &&
        Boolean(s.gatewayContent?.catalog),
      20000,
    );
    const modalCatalog = s.gatewayContent!.catalog!;
    const publicPrefabDiscovered = modalCatalog.resources.some(
      (descriptor) => descriptor.id === 'demo:prefabs/statue-v1',
    );
    const privatePrefabHidden =
      !modalCatalog.resources.some((descriptor) => descriptor.id === 'demo:prefabs/private-statue') &&
      !Array.from(modal()?.querySelectorAll('button.gateway-resource') ?? []).some((button) =>
        button.textContent?.includes('demo:prefabs/private-statue'),
      );
    const resourceButton = () =>
      Array.from(
        modal()?.querySelectorAll<HTMLButtonElement>('button.gateway-resource') ?? [],
      ).find((button) => button.textContent?.includes('demo:models/hero.gltf'));
    await wait('Modal gateway resource list', resourceButton, 15000);
    resourceButton()!.click();
    const previewButton = () =>
      Array.from(modal()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
        (button) => button.textContent?.trim() === 'Preview',
      );
    await wait('Modal model preview button', previewButton, 15000);
    previewButton()!.click();
    await wait(
      'Modal model preview rendered',
      () => Boolean(modal()?.querySelector('.gateway-preview[data-state="ready"]')),
      40000,
    );
    const modalSignOut = () =>
      Array.from(modal()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
        (button) => button.textContent?.trim() === 'Sign out',
      );
    modalSignOut()!.click();
    await wait('Gateway modal sign-out', () => !s.gatewayContent && Boolean(modal()?.querySelector('.gateway-login')), 15000);
    const doneButton = Array.from(modal()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Done',
    );
    doneButton?.click();
    await wait('Gateway modal closed', () => !modal(), 10000);
    gatewayModal = {
      signedIn: true,
      publicPrefabDiscovered,
      privatePrefabHidden,
      previewReady: true,
      signedOut: true,
    };
  }
  let gatewayContent:
    | {
        published: boolean;
        discoveredByPicker: boolean;
        previewed: boolean;
        otherAccountDiscovered: boolean;
        otherAccountPreviewed: boolean;
        unauthorizedPublishDenied: boolean;
        resourceId: string;
      }
    | undefined;
  if (studio) {
    const creatorAuth = await account(url, 'login', name, password, 15000);
    const creator = new GatewayContentSession(
      { name: 'Packaged gateway', url },
      {
        session: creatorAuth.session,
        account: creatorAuth.account,
        roles: creatorAuth.roles,
        permissions: creatorAuth.permissions,
        effective: creatorAuth.effective,
      },
      15000,
      s.resources,
      () => s.resources.catalog('engine:content')?.revision,
    );
    await creator.list({ includeDrafts: true });
    await creator.refreshCatalog();
    const modelName = `packaged-${crypto.randomUUID().slice(0, 8)}.gltf`;
    const modelFile = new File(
      [
        JSON.stringify({
          asset: { version: '2.0', generator: 'inkforge-packaged-verify' },
          scene: 0,
          scenes: [{ nodes: [0] }],
          nodes: [{ name: 'Packaged root' }],
          meshes: [{ name: 'Body', primitives: [] }],
        }),
      ],
      modelName,
      { type: 'model/gltf+json' },
    );
    const published = await creator.importModel([modelFile], {
      publish: true,
      title: 'Packaged Studio model',
    });
    await creator.refreshCatalog();
    const picker = modelEntriesFromDescriptors(s.resources.list('model'));
    const preview = await creator.previewResolver(published.id);
    const previewBytes = await preview.resources.read(preview.root);
    const previewed = (await sha256(previewBytes)) === published.revisions[0]!.sha256;

    if (!plainName || !plainPassword) {
      throw Error('Ordinary account verification credentials were not supplied');
    }
    const readerAuth = await account(url, 'login', plainName, plainPassword, 15000);
    const reader = new GatewayContentSession(
      { name: 'Packaged gateway reader', url },
      {
        session: readerAuth.session,
        account: readerAuth.account,
        roles: readerAuth.roles,
        permissions: readerAuth.permissions,
        effective: readerAuth.effective,
      },
      15000,
    );
    const readerList = await reader.list({ includeDrafts: true });
    const readerCatalog = await reader.refreshCatalog(s.resources.catalog('engine:content')?.revision);
    const otherAccountPreview = await reader.previewResolver(published.id);
    await otherAccountPreview.resources.read(otherAccountPreview.root);
    let unauthorizedPublishDenied = false;
    try {
      await reader.commit({
        path: 'models/blocked.gltf',
        kind: 'model',
        audience: 'client',
        sha256: published.revisions[0]!.sha256,
        publish: true,
      });
    } catch (error) {
      unauthorizedPublishDenied = /Access denied|permission/i.test((error as Error).message);
    }
    try {
      s.resources.unmount('gateway:content');
    } catch {
      // Verification cleanup only.
    }
    gatewayContent = {
      published: !!published.publishedRevision,
      discoveredByPicker: picker.items.some((item) => item.id === published.id),
      previewed,
      otherAccountDiscovered:
        readerList.resources.some((entry) => entry.id === published.id) &&
        readerCatalog.resources.some((entry) => entry.id === published.id),
      otherAccountPreviewed: true,
      unauthorizedPublishDenied,
      resourceId: published.id,
    };
  }
  return {
    name,
    pocket,
    peer: true,
    signal: true,
    deathPose,
    npc,
    appearance,
    runtimeNpc,
    hostedDiagnostics,
    ordinaryDiagnostics,
    gatewayModels,
    harborGatewayStatue,
    gatewayPerf: {
      counters: gatewayTravelCounters,
      modelCache: modelStatsAfterHarbor,
    },
    ...(gatewayModal ? { gatewayModal } : {}),
    ...(gatewayContent ? { gatewayContent } : {}),
    zones: ['amberwind', 'mill', 'harbor'],
    cached: count,
    resumed: 'harbor',
    local: s.active.id,
  };
}
