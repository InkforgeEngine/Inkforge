import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Deployment } from '../Server/packages/shared/deployment';
import {
  DEFAULT_SERVER_SETTINGS,
  stringifyServerSettings,
  type ServerSettings,
} from '../Server/packages/shared/settings';
import type { VerifyContentResult } from './verifyContent';

const root = resolve(import.meta.dir, '..');
const server = join(root, 'Server', 'build');
for (const slug of ['fantasy-props', 'medieval-village', 'coop-salvage', 'contentdemo']) {
  if (!existsSync(join(root, 'content', 'packs', slug, 'pack.yaml'))) {
    throw Error(
      `Missing content/packs/${slug}/pack.yaml. Prepare the optional content packs first (see content/README.md).`,
    );
  }
}
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise: limit, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  try {
    return await Promise.race([promise.then(() => true), limit.then(() => false)]);
  } finally {
    clearTimeout(timer);
  }
}
const prefix = join(tmpdir(), 'inkforge-content-slice-');
let temp: string | undefined;
let gateway: Bun.Subprocess | undefined;

try {
  const occupied = await fetch('http://127.0.0.1:7310/health', {
    signal: AbortSignal.timeout(500),
  }).then(
    () => true,
    () => false,
  );
  if (occupied) {
    throw Error('Port 7310 is already in use. Stop the existing gateway before running smoke:content.');
  }
  temp = await mkdtemp(prefix);
  const settings: ServerSettings = {
    ...structuredClone(DEFAULT_SERVER_SETTINGS),
    paths: {
      realm: 'realm.json',
      runtime: join(server, 'runtime'),
      worlds: join(root, 'public'),
      assets: join(root, 'content', 'packs'),
      data: join(temp, 'data'),
      content: join(temp, 'data', 'content'),
    },
  };
  const deployment: Deployment = {
    realm: 'content-slice-' + crypto.randomUUID(),
    host: '127.0.0.1',
    port: 7310,
    database: 'accounts.sqlite',
    start: 'contentdemo',
    registration: true,
    nodes: [
      {
        id: 'west',
        host: '127.0.0.1',
        port: 7311,
        endpoint: 'http://127.0.0.1:7311',
        zones: [{ id: 'contentdemo', file: 'content-demo.inkforge' }],
      },
    ],
  };
  const settingsPath = join(temp, 'server.yaml');
  await Bun.write(settingsPath, stringifyServerSettings(settings));
  await Bun.write(join(temp, 'realm.json'), JSON.stringify(deployment, null, 2));
  gateway = Bun.spawn([join(server, 'gateway.exe'), '--settings', settingsPath], {
    cwd: temp,
    stdin: 'pipe',
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, INK_PARENT_PIPE: '1' },
  });

  const waitHealth = async (timeoutMs = 150000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (gateway!.exitCode !== null) throw Error('Gateway exited before becoming ready');
      const res = await fetch('http://127.0.0.1:7310/health', {
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      if (res?.ok) {
        const health = (await res.json()) as { realm?: string };
        if (health.realm === deployment.realm) return;
      }
      await Bun.sleep(200);
    }
    throw Error('Gateway did not become ready');
  };

  const runClient = async (
    studio: boolean,
    account: string,
    password: string,
  ): Promise<VerifyContentResult> => {
    const cwd = join(root, 'build', studio ? 'Studio x64' : 'Windows x64');
    const verifyDir = join(temp!, studio ? 'verify-studio' : 'verify-player');
    const child = Bun.spawn([join(cwd, 'InkforgeEngine.exe')], {
      cwd,
      stdout: 'pipe',
      stderr: 'inherit',
      env: {
        ...process.env,
        INKFORGE_VERIFY: '1',
        INKFORGE_VERIFY_DIR: verifyDir,
        INKFORGE_TEST_REALM: deployment.realm,
        INKFORGE_VERIFY_ACCOUNT: account,
        INKFORGE_VERIFY_PASSWORD: password,
        INKFORGE_VERIFY_CONTENT_SLICE: '1',
      },
    });
    try {
      const output: string = await new Response(child.stdout).text();
      const read = <T,>(tag: string): T | undefined => {
        const line = output.split('\n').find((entry: string) => entry.startsWith(tag + ' '));
        if (!line) return undefined;
        try {
          return JSON.parse(line.slice(tag.length + 1)) as T;
        } catch {
          throw Error(`Malformed ${tag} output: ${line}`);
        }
      };
      const ready = read<{
        editor?: boolean;
        cache?: boolean;
        settings?: boolean;
        engineContent?: { verified?: string | null };
      }>('INKFORGE_READY');
      const result = read<VerifyContentResult & { error?: string }>('INKFORGE_MULTIPLAYER');
      console.log(studio ? 'Studio' : 'Player', JSON.stringify({ ready, result }));
      const code = await child.exited;
      if (code !== 0) throw Error(`${studio ? 'Studio' : 'Player'} exited with ${code}\n${output}`);
      if (
        ready?.editor !== studio ||
        !ready.cache ||
        !ready.settings ||
        !ready.engineContent?.verified
      ) {
        throw new Error(
          `${studio ? 'Studio' : 'Player'} verification auth failed: ${JSON.stringify(ready)}`,
        );
      }
      if (!result) throw Error(`${studio ? 'Studio' : 'Player'} produced no verification result`);
      if (result.error) {
        throw Error(`${studio ? 'Studio' : 'Player'} verification failed: ${result.error}`);
      }
      return result;
    } finally {
      if (child.exitCode === null) {
        child.kill();
        await child.exited;
      }
    }
  };

  await waitHealth();
  const password = 'verify-' + crypto.randomUUID();
  const studioAccount = 'content_studio';
  const playerAccount = 'content_player';
  for (const name of [studioAccount, playerAccount]) {
    const registered = await fetch('http://127.0.0.1:7310/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, password }),
    });
    if (!registered.ok) throw Error(`Could not provision ${name}: ${registered.status}`);
  }

  const studio = await runClient(true, studioAccount, password);
  if (
    studio.zone !== 'contentdemo' ||
    studio.prefabCounts.fantasyProps !== 94 ||
    studio.prefabCounts.medievalVillage !== 176 ||
    studio.prefabCounts.salvage !== 96 ||
    studio.interacted !== undefined ||
    studio.journal !== undefined
  ) {
    throw Error('Studio content slice verification failed: ' + JSON.stringify(studio));
  }
  const player = await runClient(false, playerAccount, password);
  const journal = player.journal?.find((entry) => entry.id === 'appraisal_ledger');
  if (
    player.zone !== 'contentdemo' ||
    player.prefabCounts.fantasyProps !== 94 ||
    player.prefabCounts.medievalVillage !== 176 ||
    player.prefabCounts.salvage !== 96 ||
    player.salvageModel !== 'salvage:models/SM_Loot_AntiqueMantelClock_Intact.gltf' ||
    !player.salvageRevision ||
    player.interacted?.slv_antique_mantel_clock_intact !== 1 ||
    player.interacted?.slv_antique_mantel_clock_cracked !== 1 ||
    player.interacted?.slv_antique_mantel_clock_broken !== 1 ||
    player.interacted?.mv_village_charter !== 1 ||
    !journal ||
    journal.state !== 'active' ||
    journal.objectives.find((objective) => objective.id === 'find_key')?.done !== true
  ) {
    throw Error('Player content slice verification failed: ' + JSON.stringify(player));
  }
  console.log('CONTENT_SLICE_OK', JSON.stringify({ studio, player }));
} finally {
  if (gateway) {
    try {
      if (gateway.stdin && typeof gateway.stdin !== 'number') gateway.stdin.end();
    } catch {
      // The gateway may already have exited.
    }
    await settleWithin(gateway.exited, 10000);
    if (gateway.exitCode === null) {
      gateway.kill();
      await gateway.exited;
    }
  }
  if (temp && resolve(temp).startsWith(prefix)) {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
