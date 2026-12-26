import type { Session } from '../src/engine/session';
import type { DownloadCache } from '../src/resources/cache';
import { account } from '../src/multiplayer/client';
import { GatewayContentSession } from '../src/resources/gatewayContent';
import { encode } from '../src/engine/world';
import {
  M4_PREFAB_OVERRIDE_NAME,
  M4_PREFAB_TITLE,
  M4_PREFAB_TITLE_V2,
} from './verifyM4';

export type VerifyM4StudioAuth = {
  account?: string;
  password?: string;
  plainAccount?: string;
  plainPassword?: string;
  collabAccount?: string;
  collabPassword?: string;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setControl(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (!setter) throw Error('Value control is unavailable');
  setter.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === text,
  );
}

export async function exerciseM4Studio(
  s: Session,
  realm: string,
  _cache: DownloadCache,
  auth: VerifyM4StudioAuth,
) {
  const url = 'http://127.0.0.1:7310';
  const health = await (await fetch(url + '/health')).json();
  if (health.realm !== realm) throw Error('Expected disposable M4 Studio realm');
  const creator = auth.account;
  const creatorSecret = auth.password;
  const plain = auth.plainAccount;
  const plainSecret = auth.plainPassword;
  const collab = auth.collabAccount;
  const collabSecret = auth.collabPassword;
  if (!creator || !creatorSecret || !plain || !plainSecret || !collab || !collabSecret) {
    throw Error('M4 Studio verification credentials missing');
  }

  const alertText = () =>
    Array.from(
      document.querySelectorAll(
        '.gateway-content-modal [role="alert"], .cache-dialog.realm[open] [role="alert"], .editor [role="alert"]',
      ),
    )
      .map((entry) => entry.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' | ');

  async function waitFor(label: string, check: () => unknown, timeoutMs = 30000) {
    const end = performance.now() + timeoutMs;
    while (!check()) {
      const alerts = alertText();
      if (performance.now() > end) {
        throw Error(
          `${label} failed in ${s.zone.id}: ${alerts || s.authoringError || s.message || 'timeout'}`,
        );
      }
      await sleep(50);
    }
  }

  const modal = () => document.querySelector<HTMLElement>('.gateway-content-modal');
  const remoteDialog = () => document.querySelector<HTMLDialogElement>('.cache-dialog.realm[open]');
  const headerButton = (text: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('header button')).find(
      (button) => button.textContent?.trim() === text,
    );
  const resourceButton = (id: string) =>
    Array.from(modal()?.querySelectorAll<HTMLButtonElement>('button.gateway-resource') ?? []).find(
      (button) => button.dataset.resourceId === id,
    );
  const detail = () => modal()?.querySelector<HTMLElement>('.gateway-content-detail');
  const detailId = () => detail()?.dataset.resourceId ?? '';

  // Launch into the local authoring workspace without a gateway connection.
  await waitFor('Studio loaded', () => document.querySelector('canvas') && s.zone.id === 'amberwind', 20000);
  const localScriptBefore = Object.hasOwn(s.zone.scripts, 'Signal.lua');
  if (s.mode !== 'editor') {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'F2', code: 'F2', bubbles: true, cancelable: true }),
    );
  }
  await waitFor('Studio editor', () => s.mode === 'editor' && Boolean(headerButton('Gateway')), 15000);

  async function openGatewayModal() {
    const existing = modal();
    if (!existing) {
      await waitFor('Gateway header button', () => headerButton('Gateway'), 15000);
      headerButton('Gateway')!.click();
    }
    await waitFor('Gateway modal', modal, 15000);
    await waitFor(
      'Gateway modal body',
      () => Boolean(modal()?.querySelector('.gateway-login, .gateway-import')),
      15000,
    );
  }

  async function signInGateway(accountName: string, secret: string) {
    await openGatewayModal();
    if (s.gatewayContent && s.gatewayContent.account !== accountName) {
      const signOut = modal()?.querySelector<HTMLButtonElement>('.pal-modal-foot button');
      if (!signOut) throw Error('Gateway sign out control is unavailable');
      signOut.click();
      await waitFor(
        'Gateway signed out',
        () => !s.gatewayContent && Boolean(modal()?.querySelector('.gateway-login')),
        15000,
      );
    }
    if (!s.gatewayContent || modal()?.querySelector('.gateway-login')) {
      const select = () =>
        modal()?.querySelector<HTMLSelectElement>('.gateway-login select[name=gateway]');
      await waitFor(
        'Gateway login option',
        () => Boolean(select() && Array.from(select()!.options).some((o) => o.dataset.url === url)),
        15000,
      );
      const option = Array.from(select()!.options).find((entry) => entry.dataset.url === url)!;
      setControl(select()!, option.value);
      const form = modal()!.querySelector<HTMLFormElement>('.gateway-login form')!;
      const nameInput = form.querySelector<HTMLInputElement>('input[name=name]')!;
      const passwordInput = form.querySelector<HTMLInputElement>('input[name=password]')!;
      nameInput.value = accountName;
      passwordInput.value = secret;
      const submit = form.querySelector<HTMLButtonElement>('button[value="login"]')!;
      await waitFor('Gateway login button enabled', () => !submit.disabled, 10000);
      submit.click();
    }
    await waitFor(
      'Gateway signed in ' + accountName,
      () =>
        s.gatewayContent?.account === accountName &&
        Boolean(modal()?.querySelector('.gateway-import')) &&
        Boolean(modal()?.querySelector('.gateway-content-list')) &&
        !(modal()?.textContent ?? '').includes('Loading gateway metadata'),
      30000,
    ).catch((error) => {
      const body = modal();
      throw Error(
        String(error) +
          ' ' +
          JSON.stringify({
            account: s.gatewayContent?.account,
            gateway: Boolean(s.gatewayContent),
            modal: Boolean(body),
            login: Boolean(body?.querySelector('.gateway-login')),
            importSection: Boolean(body?.querySelector('.gateway-import')),
            resources: body?.querySelectorAll('.gateway-resource').length ?? -1,
            empty: body?.querySelector('.pal-empty')?.textContent,
            alert: body?.querySelector('[role="alert"]')?.textContent,
            session: s.gatewayContent
              ? {
                  account: s.gatewayContent.account,
                  invalidated: s.gatewayContent.invalidated,
                  catalog: Boolean(s.gatewayContent.catalog),
                }
              : null,
          }),
      );
    });
  }

  async function closeGatewayModal() {
    const done = () => (modal() ? buttonByText(modal()!, 'Done') : undefined);
    await waitFor('Gateway Done button', done, 10000);
    done()!.click();
    await waitFor('Gateway modal closed', () => !modal(), 10000);
  }

  async function openDetails(summaryText: string) {
    const summary = () =>
      Array.from(modal()?.querySelectorAll<HTMLElement>('details > summary') ?? []).find(
        (entry) => entry.textContent?.trim() === summaryText,
      );
    await waitFor('Gateway section ' + summaryText, summary, 10000);
    const details = summary()!.parentElement as HTMLDetailsElement;
    if (!details.open) summary()!.click();
    await waitFor(summaryText + ' open', () => details.open, 10000);
  }

  async function selectResourceInModal(id: string) {
    const search = () =>
      modal()?.querySelector<HTMLInputElement>('input[aria-label="Search gateway content"]');
    await waitFor('Gateway search', search, 10000);
    setControl(search()!, id);
    await waitFor('Gateway resource listed ' + id, () => resourceButton(id), 20000);
    resourceButton(id)!.click();
    await waitFor('Gateway resource detail ' + id, () => detailId() === id, 20000);
  }

  async function publishPlan(label: string, expectedSuffix: string) {
    const reviewPlan = () => modal()?.querySelector<HTMLElement>('.gateway-publication-plan');
    await waitFor(label + ' plan', reviewPlan, 20000);
    const publish = () =>
      modal()?.querySelector<HTMLButtonElement>(
        '.gateway-publication-plan [data-action="publish-plan"]',
      );
    await waitFor(label + ' publish enabled', () => Boolean(publish() && !publish()!.disabled), 10000);
    publish()!.click();
    await waitFor(
      label + ' published',
      () => !modal()?.querySelector('.gateway-publication-plan') && detailId().endsWith(expectedSuffix),
      30000,
    );
    await waitFor(
      label + ' revision',
      () => Boolean(detail()?.dataset.publishedRevision),
      20000,
    );
  }

  if (creator === 'space_author') {
    const begin = performance.now();
    await openRemoteWorld('legacy garden', { name: creator, secret: creatorSecret });
    if (!s.remoteAuthor?.space?.pocket || !s.zone.entities.some((e) => e.name === 'Retained marker'))
      throw Error('Legacy pocket content missing');
    const legacyMs = performance.now() - begin;
    const before = encode(s.zone).size;
    await openGatewayModal();
    await openDetails('Create prefab from gateway model and material');
    const field = (label: string) =>
      modal()!.querySelector<HTMLInputElement | HTMLSelectElement>('[aria-label="' + label + '"]')!;
    await waitFor('Pocket model list', () =>
      Array.from((field('Prefab model') as HTMLSelectElement).options).some(
        (o) => o.value === 'demo:models/hero.gltf',
      ),
    );
    setControl(field('Prefab model'), 'demo:models/hero.gltf');
    setControl(field('Prefab material'), '');
    setControl(field('Prefab resource path'), 'prefabs/garden.json');
    setControl(field('Prefab title'), 'Garden figure');
    await waitFor(
      'Pocket publication',
      () => !buttonByText(modal()!, 'Review prefab publication')?.disabled,
    );
    buttonByText(modal()!, 'Review prefab publication')!.click();
    await publishPlan('Garden figure', ':prefabs/garden.json');
    const owned = detailId();
    await waitFor('Pocket sharing', () => field('Resource visibility'));
    const apply = () => buttonByText(modal()!, 'Apply sharing');
    await waitFor('Sharing ready', () => apply() && !apply()!.disabled);
    setControl(field('Resource visibility'), 'restricted');
    await sleep(50);
    await waitFor('Restricted visibility selected', () => {
      if (field('Resource visibility').value !== 'restricted') {
        setControl(field('Resource visibility'), 'restricted');
        return false;
      }
      return !apply()!.disabled;
    });
    apply()!.click();
    await waitFor('Pocket restricted', () =>
      detail()?.querySelector('.gateway-detail-head small')?.textContent?.includes('restricted'),
    );
    await closeGatewayModal();
    const quota = async () => (await s.gatewayContent!.list({ limit: 1 })).quota.usedBytes;
    const uploaded = await quota();
    await placeGatewayPrefab(owned, 1);
    await renameSelectedRoot(owned, 'Garden override');
    const shared = 'demo:prefabs/statue-v1';
    await placeGatewayPrefab(shared, 2);
    if (s.zone.entities.filter((e) => e.prefab === shared).length !== 2)
      throw Error('Failed to place two shared prefabs');
    const selector = () =>
      document.querySelector<HTMLSelectElement>('select[aria-label="Instance prefab revision"]');
    await waitFor('Earlier revision', () =>
      Array.from(selector()?.options ?? []).some((o) => o.value === '1'),
    );
    setControl(selector()!, '1');
    await waitFor(
      'Concurrent pocket revisions',
      () =>
        new Set(s.zone.entities.filter((e) => e.prefab === shared).map((e) => e.prefabRef?.revision))
          .size === 2,
    );
    await placeGatewayPrefab('engine:models/characters/SuperheroBase/Superhero_Female_FullBody.gltf', 1);
    await saveRemote('Save personal space');
    const growth = encode(s.zone).size - before;
    await bringOnlineAndLeave('legacy garden');
    const start = performance.now();
    await openRemoteWorld('new garden');
    const createMs = performance.now() - start;
    await placeGatewayPrefab(owned, 1);
    await saveRemote('Reused player asset');
    const reused = await quota();
    if (uploaded !== reused) throw Error('Reuse changed upload accounting');
    await bringOnlineAndLeave('new garden');
    await openRemoteWorld('legacy garden');
    await s.syncAuthoringResources({ force: true });
    if (
      !s.zone.entities.some((e) => e.name === 'Garden override') ||
      new Set(s.zone.entities.filter((e) => e.prefab === shared).map((e) => e.prefabRef?.revision))
        .size !== 2
    )
      throw Error('Pocket overrides or pins not preserved');
    await bringOnlineAndLeave('legacy garden');
    return { m6Studio: { legacyMs, createMs, growth, uploaded, reused, owned } };
  }

  // ---- Creator: sign in and import a real glTF model with companion files ----
  await signInGateway(creator, creatorSecret);
  const creatorQuotaBefore = (await s.gatewayContent!.list({ limit: 1 })).quota.usedBytes;
  const startedAt = performance.now();
  const base = '/content/models/characters/SuperheroBase/';
  const companions = [
    'Superhero_Male_FullBody.bin',
    'T_Hair_1_Normal.png',
    'T_Hair_1_BaseColor.png',
    'T_Eye_Normal.png',
    'T_Eye_Brown.png',
    'T_Superhero_Male_Normal.png',
    'T_Superhero_Male_Dark.png',
    'T_Superhero_Male_Roughness.png',
  ];
  const modelFiles: File[] = [];
  const fetchBundled = async (name: string) => {
    const response = await fetch(base + name);
    if (!response.ok) throw Error(`Could not read bundled fixture ${name}`);
    return response.blob();
  };
  modelFiles.push(
    new File([await fetchBundled('Superhero_Male_FullBody.gltf')], 'm4-tavern.gltf', {
      type: 'model/gltf+json',
    }),
  );
  for (const name of companions) {
    modelFiles.push(new File([await fetchBundled(name)], name));
  }
  const fileInput = modal()!.querySelector<HTMLInputElement>('.gateway-import input[type="file"]')!;
  const transfer = new DataTransfer();
  for (const file of modelFiles) transfer.items.add(file);
  try {
    fileInput.files = transfer.files;
  } catch {
    Object.defineProperty(fileInput, 'files', { value: transfer.files, configurable: true });
  }
  fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(
    'M4 model files selected',
    () => (modal()?.querySelector('.gateway-file-label')?.textContent ?? '').includes('m4-tavern.gltf'),
    10000,
  );
  const importTitle = modal()!.querySelector<HTMLInputElement>(
    '.gateway-import .gateway-import-row input[type="text"]',
  )!;
  setControl(importTitle, 'M4 Imported Model');
  const publishModel = buttonByText(modal()!, 'Publish model');
  await waitFor('Publish model enabled', () => Boolean(publishModel && !publishModel.disabled), 10000);
  publishModel!.click();
  await waitFor(
    'M4 model published',
    () =>
      detailId().endsWith(':models/m4-tavern.gltf') &&
      Boolean(detail()?.dataset.publishedRevision) &&
      Boolean(modal()?.querySelector('.gateway-preview[data-state="ready"]')),
    60000,
  );
  const modelId = detailId();
  const modelRevision = detail()!.dataset.publishedRevision!;
  const importModelMs = performance.now() - startedAt;

  // ---- Create a material referencing bundled texture resources ----
  const materialStarted = performance.now();
  await openDetails('Create material from gateway textures');
  const baseTexture = modal()!.querySelector<HTMLSelectElement>(
    'select[aria-label="Base texture"]',
  )!;
  await waitFor(
    'Base texture options',
    () =>
      Array.from(baseTexture.options).some((option) =>
        option.value.includes('T_Eye_Brown.png'),
      ),
    20000,
  );
  const texture =
    Array.from(baseTexture.options).find((option) => option.value.includes('T_Eye_Brown.png')) ??
    baseTexture.options[1]!;
  setControl(baseTexture, texture.value);
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Material resource path"]')!,
    'materials/m4-paint.yaml',
  );
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Material title"]')!,
    'M4 Paint',
  );
  await waitFor(
    'Material review enabled',
    () => {
      const button = buttonByText(modal()!, 'Review material publication');
      return Boolean(button && !button.disabled);
    },
    10000,
  );
  buttonByText(modal()!, 'Review material publication')!.click();
  await publishPlan('Material', ':materials/m4-paint.yaml');
  const materialId = detailId();
  const materialRevision = detail()!.dataset.publishedRevision!;
  const publishMaterialMs = performance.now() - materialStarted;

  // ---- Create a prefab referencing the imported model and material ----
  const prefabStarted = performance.now();
  await openDetails('Create prefab from gateway model and material');
  const prefabModelSelect = modal()!.querySelector<HTMLSelectElement>(
    'select[aria-label="Prefab model"]',
  )!;
  await waitFor(
    'Prefab model option',
    () => Array.from(prefabModelSelect.options).some((option) => option.value === modelId),
    20000,
  );
  setControl(prefabModelSelect, modelId);
  const prefabMaterialSelect = modal()!.querySelector<HTMLSelectElement>(
    'select[aria-label="Prefab material"]',
  )!;
  await waitFor(
    'Prefab material option',
    () => Array.from(prefabMaterialSelect.options).some((option) => option.value === materialId),
    20000,
  );
  setControl(prefabMaterialSelect, materialId);
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Prefab resource path"]')!,
    'prefabs/m4-tavern.json',
  );
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Prefab title"]')!,
    M4_PREFAB_TITLE,
  );
  await waitFor(
    'Prefab review enabled',
    () => {
      const button = buttonByText(modal()!, 'Review prefab publication');
      return Boolean(button && !button.disabled);
    },
    10000,
  );
  buttonByText(modal()!, 'Review prefab publication')!.click();
  await publishPlan('Prefab', ':prefabs/m4-tavern.json');
  const prefabId = detailId();
  const prefabRevision = detail()!.dataset.publishedRevision!;
  const publishPrefabMs = performance.now() - prefabStarted;

  // ---- Publish a local Lua gameplay definition from the project ----
  const scriptStarted = performance.now();
  await waitFor(
    'Project script option',
    () =>
      Array.from(
        modal()!.querySelectorAll<HTMLSelectElement>('select[aria-label="Project content type"] option'),
      ).length > 0,
    10000,
  );
  const projectKind = modal()!.querySelector<HTMLSelectElement>(
    'select[aria-label="Project content type"]',
  )!;
  setControl(projectKind, 'script');
  const projectResource = modal()!.querySelector<HTMLSelectElement>(
    'select[aria-label="Project resource"]',
  )!;
  await waitFor(
    'Local Signal.lua option',
    () => Array.from(projectResource.options).some((option) => option.value === 'Signal.lua'),
    15000,
  );
  setControl(projectResource, 'Signal.lua');
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Gateway resource path"]')!,
    'scripts/m4-signal.lua',
  );
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Project content title"]')!,
    'M4 Signal',
  );
  await waitFor(
    'Script review enabled',
    () => {
      const button = buttonByText(modal()!, 'Review publication');
      return Boolean(button && !button.disabled);
    },
    10000,
  );
  buttonByText(modal()!, 'Review publication')!.click();
  await publishPlan('Script', ':scripts/m4-signal.lua');
  const scriptId = detailId();
  const scriptRevision = detail()!.dataset.publishedRevision!;
  const publishScriptMs = performance.now() - scriptStarted;

  // ---- Share the prefab with the collaborator ----
  const shareStarted = performance.now();
  const creatorSession = s.gatewayContent!;
  const materialDeps = (await creatorSession.detail(materialId)).revisions.find(
    (revision) => revision.revision === materialRevision,
  )?.dependencies.length ?? 0;
  const prefabDeps = (await creatorSession.detail(prefabId)).revisions.find(
    (revision) => revision.revision === prefabRevision,
  )?.dependencies.length ?? 0;
  if (materialDeps < 1 || prefabDeps < 2) {
    throw Error(`Derived dependencies missing (material=${materialDeps}, prefab=${prefabDeps})`);
  }
  await selectResourceInModal(prefabId);
  const sharing = () => modal()?.querySelector<HTMLElement>('.gateway-sharing');
  await waitFor('Sharing controls', sharing, 10000);
  setControl(
    modal()!.querySelector<HTMLSelectElement>('select[aria-label="Resource visibility"]')!,
    'restricted',
  );
  setControl(
    modal()!.querySelector<HTMLSelectElement>('select[aria-label="Grant subject kind"]')!,
    'account',
  );
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Grant subject"]')!,
    collab,
  );
  setControl(
    modal()!.querySelector<HTMLSelectElement>('select[aria-label="Grant level"]')!,
    'edit',
  );
  buttonByText(modal()!, 'Add grant')!.click();
  await waitFor(
    'Collaborator grant listed',
    () => (modal()?.querySelector('.gateway-sharing ul')?.textContent ?? '').includes(collab),
    10000,
  );
  buttonByText(modal()!, 'Apply sharing')!.click();
  await waitFor(
    'Sharing applied',
    () => (detail()?.querySelector('.gateway-detail-head small')?.textContent ?? '').includes('restricted'),
    20000,
  );
  const shareMs = performance.now() - shareStarted;
  const creatorQuotaAfter = (await creatorSession.list({ limit: 1 })).quota.usedBytes;
  await closeGatewayModal();

  // ---- Collaborator opens harbor through the existing remote workflow ----
  async function openRemoteWorld(worldId: string, credentials?: { name: string; secret: string }) {
    if (s.remoteAuthor) {
      await waitFor('Remote Worlds button', () => headerButton('Worlds'), 10000);
      headerButton('Worlds')!.click();
    } else {
      await waitFor('Remote header button', () => headerButton('Remote'), 10000);
      headerButton('Remote')!.click();
    }
    await waitFor('Remote dialog', remoteDialog, 15000);
    if (credentials) {
      const form = () => remoteDialog()?.querySelector<HTMLFormElement>('form');
      await waitFor('Remote login form', form, 15000);
      const select = form()!.querySelector<HTMLSelectElement>('select[name=gateway]')!;
      await waitFor(
        'Remote gateway option',
        () => Array.from(select.options).some((option) => option.dataset.url === url),
        15000,
      );
      const option = Array.from(select.options).find((entry) => entry.dataset.url === url)!;
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      form()!.querySelector<HTMLInputElement>('input[name=name]')!.value = credentials.name;
      form()!.querySelector<HTMLInputElement>('input[name=password]')!.value = credentials.secret;
      const submit = form()!.querySelector<HTMLButtonElement>('button[value="login"]')!;
      await waitFor('Remote login enabled', () => !submit.disabled, 15000);
      submit.click();
    }
    await waitFor('Remote zone panel', () => remoteDialog()?.querySelector('.zone-panel'), 20000);
    if (worldId === 'new garden' && !s.remoteAuthor) {
      const dialog = remoteDialog()!;
      buttonByText(dialog, 'Dimensions')!.click();
      const garden = () =>
        Array.from(dialog.querySelectorAll<HTMLButtonElement>('.pocket-list button.destination')).find(
          (b) => b.textContent?.startsWith('Garden'),
        );
      await waitFor('Garden template', garden);
      garden()!.click();
      const input = () => dialog.querySelector<HTMLInputElement>('.pocket-list input[maxlength="64"]');
      await waitFor('Garden name', input);
      setControl(input()!, 'New garden');
      buttonByText(dialog, 'Create dimension')!.click();
      const invite = () => dialog.querySelector<HTMLInputElement>('.invite-account input');
      await waitFor('Garden invitation', invite);
      setControl(invite()!, 'appearance_player');
      dialog.querySelectorAll<HTMLInputElement>('.rights-grid input')[1]!.click();
      buttonByText(dialog, 'Invite player')!.click();
      await waitFor('Visitor access', () =>
        dialog.querySelector('.collaborator-row')?.textContent?.includes('appearance_player'),
      );
      await waitFor('Editor access granted', () =>
        dialog.querySelector('.collaborator-rights')?.textContent?.includes('edit'),
      );
      dialog.querySelector<HTMLButtonElement>('.collaborator-actions button')!.click();
      await waitFor('Update rights', () => buttonByText(dialog, 'Update access'));
      dialog.querySelectorAll<HTMLInputElement>('.rights-grid input')[1]!.click();
      buttonByText(dialog, 'Update access')!.click();
      await waitFor(
        'Editor access revoked',
        () => dialog.querySelector('.collaborator-rights')?.textContent === 'visit',
      );
      buttonByText(dialog, 'Authored worlds')!.click();
      await waitFor(
        'Garden list',
        () => !dialog.querySelector('.pocket-list') && dialog.querySelector('.zone-panel'),
      );
    }
    const panel = () => remoteDialog()!.querySelector<HTMLElement>('.zone-panel')!;
    const worldButton = () =>
      Array.from(panel().querySelectorAll<HTMLButtonElement>('.zone-picker button')).find(
        (button) => button.textContent?.toLowerCase().includes(worldId),
      );
    await waitFor('Remote world ' + worldId, worldButton, 20000);
    if (worldButton()!.getAttribute('aria-pressed') !== 'true') worldButton()!.click();
    await waitFor(
      'Remote world selected ' + worldId,
      () => worldButton()?.getAttribute('aria-pressed') === 'true',
      10000,
    );
    const details = () => panel().querySelector<HTMLElement>('.zone-details');
    await waitFor('Remote world details', details, 10000);
    const takeOffline = () =>
      Array.from(details()!.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Take offline',
      );
    if (takeOffline()) {
      await waitFor('Take offline enabled', () => !takeOffline()!.disabled, 15000);
      takeOffline()!.click();
      // A status refresh can invalidate the confirmation. Reopen only the prompt.
      await sleep(200);
      if (!details()!.querySelector('.zone-confirm') && worldButton()?.getAttribute('aria-pressed') === 'true')
        takeOffline()?.click();
      await waitFor('Take offline confirmation', () => details()!.querySelector('.zone-confirm'), 15000);
      const confirm = Array.from(
        details()!.querySelectorAll<HTMLButtonElement>('.zone-confirm button'),
      ).find((button) => button.textContent?.trim() === 'Take offline')!;
      await waitFor('Take offline confirm enabled', () => !confirm.disabled, 10000);
      confirm.click();
    }
    const open = () =>
      Array.from(details()!.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.includes('Open in Studio') && !button.disabled,
      );
    await waitFor('Open in Studio', open, 30000);
    open()!.click();
    await waitFor(
      'Remote world loaded ' + worldId,
      () =>
        (s.remoteAuthor?.zoneId === worldId || s.zone.name.toLowerCase() === worldId) &&
        s.remoteAuthor?.syncStatus === 'ready' &&
        s.mode === 'editor',
      30000,
    );
  }

  async function bringOnlineAndLeave(worldId: string) {
    await waitFor('Remote Worlds button', () => headerButton('Worlds'), 10000);
    headerButton('Worlds')!.click();
    await waitFor('Remote dialog', remoteDialog, 15000);
    if (remoteDialog()?.querySelector('.pocket-list'))
      buttonByText(remoteDialog()!, 'Authored worlds')!.click();
    await waitFor('Remote zone panel', () => remoteDialog()?.querySelector('.zone-panel'), 20000);
    const panel = () => remoteDialog()!.querySelector<HTMLElement>('.zone-panel')!;
    const worldButton = () =>
      Array.from(panel().querySelectorAll<HTMLButtonElement>('.zone-picker button')).find(
        (button) => button.textContent?.toLowerCase().includes(worldId),
      );
    await waitFor('Remote world ' + worldId, worldButton, 20000);
    if (worldButton()!.getAttribute('aria-pressed') !== 'true') worldButton()!.click();
    await waitFor(
      'Remote world selected ' + worldId,
      () => worldButton()?.getAttribute('aria-pressed') === 'true',
      10000,
    );
    const details = () => panel().querySelector<HTMLElement>('.zone-details')!;
    await waitFor('Remote world details', () => panel().querySelector('.zone-details'), 10000);
    const bringOnline = () =>
      Array.from(details().querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Bring online',
      );
    await waitFor(
      'Bring online enabled',
      () => Boolean(bringOnline() && !bringOnline()!.disabled),
      30000,
    );
    bringOnline()!.click();
    await waitFor(
      'World online ' + worldId,
      () =>
        (
          Array.from(panel().querySelectorAll<HTMLButtonElement>('.zone-picker button')).find(
            (button) => button.textContent?.toLowerCase().includes(worldId),
          )?.querySelector('.zone-state')?.textContent?.trim() ?? ''
        ) === 'Online',
      30000,
    );
    remoteDialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close remote worlds"]')!.click();
    await waitFor('Remote dialog closed', () => !remoteDialog(), 10000);
    const disconnect = headerButton('Disconnect');
    if (disconnect) {
      disconnect.click();
      await waitFor('Remote author closed', () => !s.remoteAuthor, 15000);
    }
  }

  async function showCatalog() {
    const catalogTab = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.dock-tabs button[role="tab"]')).find(
        (button) => button.textContent?.trim().startsWith('Catalog'),
      );
    await waitFor('Catalog tab', catalogTab, 10000);
    catalogTab()!.click();
    await waitFor('Catalog ready', () => catalogTab()?.getAttribute('aria-selected') === 'true', 10000);
  }

  async function placeGatewayPrefab(prefab: string, count: number) {
    await showCatalog();
    const filter = () =>
      document.querySelector<HTMLInputElement>('.dock input[aria-label="Filter catalog"]');
    await waitFor('Catalog filter', filter, 10000);
    setControl(filter()!, prefab);
    const engine = prefab.startsWith('engine:');
    const tile = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.dock-tile.catalog')).find((button) =>
        engine ? button.title.includes(prefab) : button.dataset.resourceId === prefab,
      );
    await waitFor('Gateway prefab tile', tile, 20000);
    tile()!.click();
    let seenMessage = '';
    await waitFor(
      'Placement armed',
      () => {
        if (s.message) seenMessage = s.message;
        return engine
          ? s.placement?.prefab.nodes[0].mesh === prefab
          : s.placement?.ref === prefab;
      },
      20000,
    ).catch((error) => {
      throw Error(
        error +
          ' ' +
          JSON.stringify({
            requested: prefab,
            placement: s.placement?.ref ?? s.placement?.prefab?.nodes[0]?.mesh,
            zone: s.zone.id,
            remoteZone: s.remoteAuthor?.zoneId,
            message: seenMessage || s.message,
            authoringError: s.authoringError,
            catalogRevision: s.gatewayContent?.catalog?.revision,
            canEdit: s.access.can('editor.entities'),
          }),
      );
    });
    const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
    for (const method of ['setPointerCapture', 'releasePointerCapture'] as const) {
      try {
        Object.defineProperty(canvas, method, {
          value: () => undefined,
          configurable: true,
        });
      } catch {
        try {
          (canvas as unknown as Record<string, unknown>)[method] = () => undefined;
        } catch {
          // Synthetic pointer capture is unavailable on some WebView builds.
        }
      }
    }
    const rootCount = () =>
      s.zone.entities.filter((entity) =>
        engine
          ? entity.mesh === prefab
          : entity.prefab === prefab &&
            (entity.template === 'gateway-root' || entity.template === 'statue-v1-root'),
      ).length;
    const before = rootCount();
    const probes: Array<[number, number]> = [];
    for (const y of [0.5, 0.56, 0.62, 0.68, 0.74, 0.8, 0.86, 0.92]) {
      for (const x of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) probes.push([x, y]);
    }
    for (let index = 0; index < count; index++) {
      const expected = before + index + 1;
      let placed = false;
      for (const [fx, fy] of probes) {
        const rect = canvas.getBoundingClientRect();
        const x = rect.left + rect.width * fx;
        const y = rect.top + rect.height * fy;
        canvas.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            clientX: x,
            clientY: y,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        canvas.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            clientX: x,
            clientY: y,
            button: 0,
            buttons: 1,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        canvas.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            clientX: x,
            clientY: y,
            button: 0,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
          }),
        );
        await sleep(30);
        if (rootCount() >= expected) {
          placed = true;
          break;
        }
      }
      if (!placed) {
        throw Error(
          'Could not place prefab instance on terrain (' +
            JSON.stringify({
              placement: s.placement?.ref,
              count: rootCount(),
              target: expected,
              mode: s.mode,
              shelf: s.shelf,
              shelfMessage: s.message,
            }) +
            ')',
        );
      }
      await waitFor('Placed prefab instance', () => rootCount() >= expected, 10000);
    }
    const end = Array.from(document.querySelectorAll<HTMLButtonElement>('.placement-bar button')).find(
      (button) => button.textContent?.trim() === 'End placement',
    );
    end?.click();
    await waitFor('Placement ended', () => !s.placement, 10000);
  }

  async function renameSelectedRoot(prefab: string, value: string) {
    await waitFor(
      'Prefab root selected',
      () =>
        s.current?.prefab === prefab &&
        s.current.template === 'gateway-root' &&
        s.current.id === s.selected,
      15000,
    );
    const nameLabel = () =>
      Array.from(document.querySelectorAll<HTMLLabelElement>('.right label')).find((label) =>
        label.textContent?.trim().startsWith('Name'),
      );
    await waitFor('Inspector Name field', () => nameLabel()?.querySelector('input')?.value === s.current?.name, 15000);
    const input = nameLabel()!.querySelector<HTMLInputElement>('input')!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    const immediate = [s.current?.name, s.current?.prefabOverrides, s.message];
    await waitFor(
      'Instance name override',
      () =>
        s.current?.name === value &&
        s.current.prefabOverrides?.some(
          (entry) => entry.path.length === 1 && entry.path[0] === 'name' && entry.value === value,
        ),
      15000,
    ).catch((error) => {
      throw Error(String(error) + JSON.stringify({
        immediate, current: s.current?.name, selected: s.selected, overrides: s.current?.prefabOverrides,
        field: nameLabel()?.querySelector('input')?.value, connected: input.isConnected,
        message: s.message, status: s.remoteAuthor?.syncStatus,
      }));
    });
  }

  async function attachGatewayScript(script: string) {
    await showCatalog();
    const filter = () =>
      document.querySelector<HTMLInputElement>('.dock input[aria-label="Filter catalog"]');
    await waitFor('Catalog filter', filter, 10000);
    setControl(filter()!, script);
    const tile = () =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.dock-tile.gateway-resource')).find(
        (button) => button.dataset.resourceId === script,
      );
    await waitFor('Gateway script tile', tile, 20000);
    tile()!.click();
    await waitFor(
      'Gateway script attached',
      () => Boolean(s.current?.scripts.some((attachment) => attachment.script === script)),
      20000,
    );
  }

  async function saveRemote(label: string) {
    const before = s.remoteAuthor!.savedRevision;
    const save = headerButton('Save');
    await waitFor('Save enabled', () => Boolean(save && !save.disabled), 15000);
    save!.click();
    await waitFor(
      label,
      () =>
        Boolean(s.remoteAuthor) &&
        !s.remoteAuthor!.dirty &&
        s.remoteAuthor!.syncStatus === 'ready' &&
        s.remoteAuthor!.savedRevision > before,
      30000,
    );
  }

  // Open harbor as collaborator: this replaces the creator's gateway content session.
  await openRemoteWorld('harbor', { name: collab, secret: collabSecret });
  await waitFor(
    'Collaborator gateway session',
    () => s.gatewayContent?.account === collab,
    15000,
  );
  await waitFor(
    'Collaborator catalog includes shared prefab',
    () =>
      Boolean(
        s.gatewayContent?.catalog?.resources.some(
          (descriptor) => descriptor.id === prefabId && descriptor.revision === prefabRevision,
        ),
      ),
    20000,
  );

  // ---- Collaborator duplicates and edits the shared prefab independently ----
  await openGatewayModal();
  await waitFor(
    'Collaborator gateway modal signed in',
    () =>
      s.gatewayContent?.account === collab &&
      Boolean(modal()?.querySelector('.gateway-import')) &&
      Boolean(modal()?.querySelector('.gateway-content-list .gateway-resource')),
    20000,
  );
  await selectResourceInModal(prefabId);
  const duplicatePath = () =>
    modal()?.querySelector<HTMLInputElement>('input[aria-label="Duplicate resource path"]');
  await waitFor('Duplicate form', duplicatePath, 15000);
  setControl(duplicatePath()!, 'prefabs/m4-tavern-copy.json');
  const duplicateButton = buttonByText(modal()!, 'Duplicate resource');
  await waitFor('Duplicate enabled', () => Boolean(duplicateButton && !duplicateButton.disabled), 10000);
  duplicateButton!.click();
  const namespace = s.gatewayContent!.namespace!;
  const copyId = `${namespace}:prefabs/m4-tavern-copy.json`;
  await waitFor('Duplicated resource selected', () => detailId() === copyId, 30000);
  const source = () =>
    modal()?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Gateway definition source"]');
  await waitFor(
    'Duplicated source loaded',
    () => Boolean(source()?.value.includes(M4_PREFAB_TITLE)),
    20000,
  );
  setControl(source()!, source()!.value.replaceAll(M4_PREFAB_TITLE, 'M4 Tavern Copy'));
  const publishNewRevision = () =>
    modal()?.querySelector<HTMLButtonElement>('[data-action="publish-new-revision"]');
  if (!s.gatewayContent?.canAuthor() || !s.gatewayContent?.canPublish()) {
    throw Error(
      'Collaborator lacks content authoring/publishing permission: ' +
        JSON.stringify(s.gatewayContent?.capabilities),
    );
  }
  await waitFor(
    'Duplicate source edited',
    () => (source()?.value ?? '').includes('M4 Tavern Copy'),
    5000,
  );
  await waitFor(
    'Duplicate publish enabled',
    () => Boolean(publishNewRevision() && !publishNewRevision()!.disabled),
    10000,
  ).catch((error) => {
    throw Error(
      String(error) +
        ' ' +
        JSON.stringify({
          present: Boolean(publishNewRevision()),
          disabled: publishNewRevision()?.disabled,
          hasCopy: (source()?.value ?? '').includes('M4 Tavern Copy'),
          canAuthor: s.gatewayContent?.canAuthor(),
          canPublish: s.gatewayContent?.canPublish(),
          message: s.message,
        }),
    );
  });
  publishNewRevision()!.click();
  await waitFor(
    'Duplicate published',
    () => detailId() === copyId && Boolean(detail()?.dataset.publishedRevision),
    30000,
  );
  const originalBytes = await (await s.gatewayContent!.fetchBlob(prefabId, prefabRevision)).text();
  const copyBytes = await (await s.gatewayContent!.fetchBlob(copyId)).text();
  if (
    !originalBytes.includes(M4_PREFAB_TITLE) ||
    originalBytes.includes('M4 Tavern Copy') ||
    !copyBytes.includes('M4 Tavern Copy')
  ) {
    throw Error('Duplicated prefab edit changed the original source or failed to update the copy');
  }
  await closeGatewayModal();

  // ---- Harbor: two shared instances, one override, one gateway script ----
  const harborDocBefore = encode(s.zone).size;
  const harborStartedAt = performance.now();
  await placeGatewayPrefab(prefabId, 2);
  await renameSelectedRoot(prefabId, M4_PREFAB_OVERRIDE_NAME);
  await attachGatewayScript(scriptId);
  const harborRootEntity = s.zone.entities.find((entity) => entity.id === s.selected);
  const harborRootScriptOverride = harborRootEntity?.prefabOverrides?.some(
    (entry) =>
      entry.path.length === 1 &&
      entry.path[0] === 'scripts' &&
      Array.isArray(entry.value) &&
      entry.value.some(
        (attachment) =>
          attachment &&
          typeof attachment === 'object' &&
          (attachment as { script?: unknown }).script === scriptId,
      ),
  );
  if (!harborRootScriptOverride) {
    throw Error(
      'Harbor script attachment did not record an explicit prefab override: ' +
        JSON.stringify({
          selected: s.selected,
          root: harborRootEntity
            ? {
                name: harborRootEntity.name,
                prefab: harborRootEntity.prefab,
                template: harborRootEntity.template,
                scripts: harborRootEntity.scripts,
                overrides: harborRootEntity.prefabOverrides,
              }
            : null,
          resolvedScripts: s.current?.scripts,
        }),
    );
  }
  const harborReferences = s.zone.resourceRefs ?? [];
  if (
    !harborReferences.some((ref) => ref.id === prefabId && ref.revision === prefabRevision) ||
    !harborReferences.some((ref) => ref.id === scriptId && ref.revision === scriptRevision)
  ) {
    throw Error('Harbor references did not pin the shared prefab/script revisions');
  }
  if (Object.hasOwn(s.zone.prefabs, prefabId)) {
    throw Error('Placed gateway prefab was copied into the harbor document');
  }
  const harborDocAfter = encode(s.zone).size;
  const harborPlacementMs = performance.now() - harborStartedAt;
  const harborQuotaBeforeSave = (await s.gatewayContent!.list({ limit: 1 })).quota.usedBytes;
  await saveRemote('Harbor saved');
  const harborQuotaAfterSave = (await s.gatewayContent!.list({ limit: 1 })).quota.usedBytes;
  await bringOnlineAndLeave('harbor');

  // ---- Mill: place the same prefab, pinned to revision 1, then update only mill ----
  await openRemoteWorld('mill');
  await waitFor('Mill gateway session', () => s.gatewayContent?.account === collab, 15000);
  const millStartedAt = performance.now();
  await placeGatewayPrefab(prefabId, 2);
  await saveRemote('Mill saved at prefab revision 1');
  const millPlacementMs = performance.now() - millStartedAt;

  await openGatewayModal();
  await waitFor(
    'Mill gateway modal signed in',
    () =>
      s.gatewayContent?.account === collab &&
      Boolean(modal()?.querySelector('.gateway-content-list .gateway-resource')),
    20000,
  );
  await selectResourceInModal(prefabId);
  const editSource = () =>
    modal()?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Gateway definition source"]');
  await waitFor(
    'Prefab source loaded',
    () => Boolean(editSource()?.value.includes(M4_PREFAB_TITLE)),
    20000,
  );
  setControl(editSource()!, editSource()!.value.replaceAll(M4_PREFAB_TITLE, M4_PREFAB_TITLE_V2));
  await waitFor(
    'Publish new revision enabled',
    () => Boolean(publishNewRevision() && !publishNewRevision()!.disabled),
    10000,
  );
  publishNewRevision()!.click();
  await waitFor(
    'Prefab revision 2 published',
    () => detailId() === prefabId && detail()?.dataset.publishedRevision !== prefabRevision && Boolean(detail()?.dataset.publishedRevision),
    30000,
  );
  const nextPrefabRevision = detail()!.dataset.publishedRevision!;
  await closeGatewayModal();
  const selector = () => document.querySelector<HTMLSelectElement>('select[aria-label="Instance prefab revision"]');
  await waitFor('Instance revision selector', () => Array.from(selector()?.options ?? [])
    .some(option => option.value === nextPrefabRevision), 30000);
  const revisionUpdateStarted = performance.now();
  setControl(selector()!, nextPrefabRevision);
  await waitFor(
    'Mill prefab reference updated',
    () =>
      s.zone.resourceRefs?.some(
        (ref) => ref.id === prefabId && ref.revision === nextPrefabRevision,
      ) === true &&
      s.zone.entities.some(
        (entity) =>
          entity.prefab === prefabId &&
          entity.template === 'gateway-root' &&
          entity.name === M4_PREFAB_TITLE_V2,
      ),
    30000,
  ).catch((error) => {
    throw Error(
      String(error) +
        ' ' +
        JSON.stringify({
          nextPrefabRevision,
          refs: s.zone.resourceRefs,
          prefabEntities: s.zone.entities
            .filter((entity) => entity.prefab === prefabId)
            .map((entity) => ({
              name: entity.name,
              template: entity.template,
              overrides: entity.prefabOverrides,
            })),
          selected: s.selected,
          current: s.current?.name,
          authoringError: s.authoringError,
          message: s.message,
          badge: document.querySelector('.authoring-ref')?.textContent,
          buttons: Array.from(document.querySelectorAll('.authoring-ref button')).map(
            (button) => button.getAttribute('aria-label') ?? button.textContent,
          ),
        }),
    );
  });
  const revisionUpdateMs = performance.now() - revisionUpdateStarted;
  const revisions = () => s.zone.entities.filter(e => e.prefab === prefabId && e.template === 'gateway-root')
    .map(e => e.prefabRef?.revision);
  if (!revisions().includes(prefabRevision)) throw Error('Sibling revision changed');
  s.step();
  if (revisions().some(r => r !== prefabRevision)) throw Error('Revision undo failed');
  s.step(true);
  if (new Set(revisions()).size !== 2) throw Error('Revision redo failed');
  await s.syncAuthoringResources();
  await saveRemote('Mill saved with both prefab revisions');
  await bringOnlineAndLeave('mill');
  await openRemoteWorld('mill');
  await s.syncAuthoringResources({ force: true });
  if (!revisions().includes(prefabRevision) || !revisions().includes(nextPrefabRevision))
    throw Error('Remote reopen lost an exact instance revision');
  for (const root of s.zone.entities.filter(
    (e) => e.prefab === prefabId && e.template === 'gateway-root',
  )) {
    s.openPrefabEdit(prefabId, root.prefabRef);
    const expected = root.prefabRef?.revision === prefabRevision ? M4_PREFAB_TITLE : M4_PREFAB_TITLE_V2;
    if (s.zone.entities[0]?.name !== expected) throw Error('Incorrect exact source ' + expected);
    s.cancelPrefabEdit();
  }
  const older = s.zone.entities.find(
    (e) =>
      e.prefab === prefabId && e.prefabRef?.revision === prefabRevision && e.template === 'gateway-root',
  )!;
  s.select(older.id);
  await waitFor('Older instance inspector', () =>
    document.querySelector<HTMLSelectElement>('select[aria-label="Instance prefab revision"]')?.value === prefabRevision);
  await renameSelectedRoot(prefabId, 'Mill saved override');
  await saveRemote('Mill override after concurrent reopen');
  await bringOnlineAndLeave('mill');

  // ---- Ordinary collaborator/visitor account checks ----
  await openGatewayModal();
  await signInGateway(plain, plainSecret);
  const ordinarySession = s.gatewayContent!;
  if (ordinarySession.catalog?.resources.some((descriptor) => descriptor.id === prefabId)) {
    throw Error('Restricted prefab leaked into ordinary account catalog');
  }
  await waitFor('Ordinary search ready', () => Boolean(modal()?.querySelector('input[aria-label="Search gateway content"]')), 10000);
  setControl(
    modal()!.querySelector<HTMLInputElement>('input[aria-label="Search gateway content"]')!,
    prefabId,
  );
  await sleep(400);
  if (resourceButton(prefabId)) throw Error('Restricted prefab visible in ordinary account picker');
  const publishModelButton = buttonByText(modal()!, 'Publish model');
  if (!publishModelButton?.disabled) throw Error('Ordinary account can publish models');
  const reviewPublication = buttonByText(modal()!, 'Review publication');
  if (!reviewPublication?.disabled) throw Error('Ordinary account can review project publication');
  await selectResourceInModal(scriptId);
  const sourceHidden =
    !modal()?.querySelector('textarea[aria-label="Gateway definition source"]') &&
    !modal()?.querySelector('[data-action="publish-new-revision"]');
  if (!sourceHidden) throw Error('Ordinary account can edit published source');
  await closeGatewayModal();
  {
    const signOut = modal();
    void signOut;
  }
  // Sign out of the modal session so the verification process exits cleanly.
  await openGatewayModal();
  const signOutButton = modal()?.querySelector<HTMLButtonElement>('.pal-modal-foot button');
  if (signOutButton) {
    signOutButton.click();
    await waitFor(
      'Ordinary gateway signed out',
      () => !s.gatewayContent && Boolean(modal()?.querySelector('.gateway-login')),
      15000,
    );
  }
  await closeGatewayModal();

  let duplicateDenied = false;
  let commitDenied = false;
  let restrictedReadDenied = false;
  const readerAuth = await account(url, 'login', plain, plainSecret, 15000);
  const reader = new GatewayContentSession(
    { name: 'M4 studio ordinary', url },
    {
      session: readerAuth.session,
      account: readerAuth.account,
      roles: readerAuth.roles,
      permissions: readerAuth.permissions,
      effective: readerAuth.effective,
    },
    15000,
  );
  try {
    try {
      await reader.duplicate(prefabId, { path: 'copies/blocked.json' });
    } catch (error) {
      duplicateDenied = /Access denied|forbidden|permission/i.test((error as Error).message);
    }
    try {
      await reader.commit({
        path: 'models/blocked.gltf',
        kind: 'model',
        audience: 'client',
        sha256: modelRevision,
        publish: true,
      });
    } catch (error) {
      commitDenied = /Access denied|forbidden|permission/i.test((error as Error).message);
    }
    try {
      await reader.fetchBlob(prefabId, prefabRevision);
    } catch (error) {
      restrictedReadDenied = /Access denied|forbidden|permission/i.test((error as Error).message);
    }
  } finally {
    reader.dispose();
  }
  if (!duplicateDenied || !commitDenied || !restrictedReadDenied) {
    throw Error(
      `Ordinary content authorization failed: ${JSON.stringify({
        duplicateDenied,
        commitDenied,
        restrictedReadDenied,
      })}`,
    );
  }

  const localScriptAfter = Object.hasOwn(s.zone.scripts, 'Signal.lua');
  if (s.zone.id !== 'amberwind' || !localScriptBefore || !localScriptAfter) {
    throw Error('Local/offline authoring state was not preserved');
  }

  return {
    m4Studio: {
      imported: Boolean(modelId && modelRevision),
      materialPublished: Boolean(materialId && materialRevision),
      prefabPublished: Boolean(prefabId && prefabRevision),
      scriptPublished: Boolean(scriptId && scriptRevision),
      shared: true,
      duplicatedIndependently: true,
      duplicateId: copyId,
      harborSaved: true,
      millSaved: true,
      revisionUpdated: true,
      unauthorizedDenied: true,
      uiSourceEditHidden: sourceHidden,
      localAuthoringPreserved: localScriptBefore && localScriptAfter,
      modelId,
      materialId,
      prefabId,
      prefabRevision,
      nextPrefabRevision,
      scriptId,
      scriptRevision,
      dependencies: { material: materialDeps, prefab: prefabDeps },
      performance: {
        importModelMs,
        publishMaterialMs,
        publishPrefabMs,
        publishScriptMs,
        shareMs,
        harborPlacementMs,
        harborPlacementDocumentBytes: {
          before: harborDocBefore,
          after: harborDocAfter,
        },
        harborSaveContentQuotaDelta: harborQuotaAfterSave - harborQuotaBeforeSave,
        millPlacementMs,
        revisionUpdateMs,
      },
      storage: {
        creatorUploadLogicalBytes: creatorQuotaAfter - creatorQuotaBefore,
        sharedReuseQuotaDelta: harborQuotaAfterSave - harborQuotaBeforeSave,
      },
    },
  };
}
