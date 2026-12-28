import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encode, makeZone } from '../../src/engine/world';
import { defaults } from '../../src/engine/terrain';
import { entity } from '../../src/engine/scene';
import type { Deployment, NodeConfig } from '../packages/shared/deployment';
import { DEFAULT_SERVER_SETTINGS, stringifyServerSettings } from '../packages/shared/settings';

const repoRoot = resolve(import.meta.dir, '../..');
const serverRoot = resolve(import.meta.dir, '..');

function testLib() {
  return {
    surfaces: ['grass', 'sand', 'stone', 'snow'].map((id) => ({
      id,
      name: id,
      role: 'base' as const,
      faces: {},
    })),
    images: {},
  };
}

function stageRuntime(targetDir: string) {
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(join(repoRoot, 'src/scripting/lua/engine/scene.lua'), join(targetDir, 'scene.lua'));
  cpSync(join(repoRoot, 'src/scripting/lua'), join(targetDir, 'lua'), { recursive: true });
  copyFileSync(join(repoRoot, 'node_modules/wasmoon/dist/glue.wasm'), join(targetDir, 'glue.wasm'));
  return targetDir;
}

// The gateway and server run as separate OS processes with no deterministic
// timer seam, so readiness checks poll against the real platform clock.
async function until(
  condition: () => unknown | Promise<unknown>,
  label: string,
  timeoutMs = 30000,
) {
  const start = performance.now();
  while (!(await condition())) {
    if (performance.now() - start > timeoutMs) throw Error('Timeout: ' + label);
    await Bun.sleep(25);
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
const processes: Bun.Subprocess[] = [];
afterEach(async () => {
  for (const child of processes) {
    try {
      if (child.exitCode === null) child.kill();
      await child.exited;
    } catch {
      // Already exited.
    }
  }
  processes.length = 0;
  while (cleanup.length) await cleanup.pop()!();
});

test(
  'mount-time entity appearance registration waits for gateway readiness instead of failing',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inkforge-appearance-startup-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const runtimeDir = stageRuntime(join(dir, 'runtime'));
    const worldsDir = join(dir, 'worlds');
    const assetsDir = join(dir, 'assets');
    const dataDir = join(dir, 'data');
    const contentDir = join(dataDir, 'content');
    for (const path of [worldsDir, assetsDir, dataDir, contentDir]) {
      mkdirSync(path, { recursive: true });
    }

    const zone = makeZone('appearance_startup', testLib(), { ...defaults, width: 32, depth: 32 });
    zone.id = 'appearance_startup';
    zone.name = 'Appearance Startup';
    zone.terrain.heights.fill(0);
    zone.environment.water = -5;
    zone.spawns.start = { x: 12, y: 0, z: 12 };
    zone.scripts = {
      'trigger.lua': {
        audience: 'server',
        defaults: {},
        source: `local M = {}
          function M:OnReady()
            self.entity:SetInteractions({ { id = "inspect", label = "Inspect" } })
          end
          return M`,
      },
    };
    const hero = entity('Registered Hero', zone.spawns.start);
    hero.representation = {
      base: 'engine://models/characters/SuperheroBase/Superhero_Female_FullBody.gltf',
    };
    hero.scripts = [{ script: 'trigger.lua', props: {} }];
    zone.entities = [zone.entities[0]!, hero];
    await Bun.write(join(worldsDir, 'appearance_startup.inkforge'), encode(zone));

    const settings = structuredClone(DEFAULT_SERVER_SETTINGS);
    settings.paths = {
      realm: 'realm.json',
      runtime: runtimeDir,
      worlds: worldsDir,
      assets: assetsDir,
      data: dataDir,
      content: contentDir,
    };
    const settingsPath = join(dir, 'server.yaml');
    await Bun.write(settingsPath, stringifyServerSettings(settings));

    const gatewayPort = 25000 + Math.floor(Math.random() * 15000);
    const serverPort = gatewayPort + 1;
    const remoteKey = crypto.randomUUID();
    const nodeConfig: NodeConfig = {
      id: 'west',
      host: '127.0.0.1',
      port: serverPort,
      endpoint: `http://127.0.0.1:${serverPort}`,
      remoteKeyEnv: 'APPEARANCE_STARTUP_KEY',
      zones: [{ id: 'appearance_startup', file: 'appearance_startup.inkforge' }],
    };
    const deployment: Deployment = {
      realm: 'appearance-startup-' + crypto.randomUUID().slice(0, 8),
      host: '127.0.0.1',
      port: gatewayPort,
      database: 'accounts.sqlite',
      start: 'appearance_startup',
      registration: false,
      nodes: [nodeConfig],
    };
    await Bun.write(join(dir, 'realm.json'), JSON.stringify(deployment, null, 2));

    const engineContentIndex = join(repoRoot, 'public/content.index.json');
    const gateway = Bun.spawn(
      [process.execPath, join(serverRoot, 'packages/gateway/index.ts'), '--settings', settingsPath],
      {
        cwd: dir,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          INK_ENGINE_CONTENT: engineContentIndex,
          APPEARANCE_STARTUP_KEY: remoteKey,
        },
      },
    );
    processes.push(gateway);
    const url = `http://127.0.0.1:${gatewayPort}`;
    const gatewayOutput: string[] = [];
    const drain = async (stream: ReadableStream<Uint8Array> | undefined, into: string[]) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          into.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // Process exited and closed the pipe.
      }
    };
    const drained = [
      drain(gateway.stdout, gatewayOutput),
      drain(gateway.stderr, gatewayOutput),
    ];

    await until(async () => {
      try {
        await fetch(url + '/health', { signal: AbortSignal.timeout(1000) });
        return true;
      } catch {
        return false;
      }
    }, 'gateway listening');

    const server = Bun.spawn([process.execPath, join(serverRoot, 'packages/server/index.ts')], {
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        INK_GATEWAY: url,
        INK_KEY: remoteKey,
        INK_NODE: JSON.stringify(nodeConfig),
        INK_SETTINGS: settingsPath,
        INK_ENGINE_CONTENT: engineContentIndex,
        INK_RUNTIME_DIR: runtimeDir,
      },
    });
    processes.push(server);
    const serverOutput: string[] = [];
    drained.push(drain(server.stdout, serverOutput), drain(server.stderr, serverOutput));

    await until(async () => {
      if (server.exitCode !== null) {
        throw Error(
          `Server exited with ${server.exitCode}\n${gatewayOutput.join('')}\n${serverOutput.join('')}`,
        );
      }
      try {
        return (await fetch(url + '/health', { signal: AbortSignal.timeout(1000) })).ok;
      } catch {
        return false;
      }
    }, 'node ready');

    const dbPath = join(dataDir, 'accounts.sqlite');
    expect(existsSync(dbPath)).toBe(true);
    let appearanceId = '';
    try {
      await until(() => {
        const db = new Database(dbPath);
        try {
          const row = db
            .query<{ appearance_id: string }, [string]>(
              'SELECT appearance_id FROM entity_appearances WHERE world_id=? LIMIT 1',
            )
            .get('appearance_startup');
          appearanceId = row?.appearance_id ?? '';
          return appearanceId.length > 0;
        } finally {
          db.close();
        }
      }, 'mount-time appearance registration');
    } catch (error) {
      throw Error(
        `${(error as Error).message}\nGATEWAY:\n${gatewayOutput.join('')}\nSERVER:\n${serverOutput.join('')}`,
      );
    }
    expect(appearanceId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);

    // The old unordered startup logged this warning before readiness and only
    // registered after a 1 s retry cooldown. Waiting on readiness must produce
    // the appearance row without ever taking the failure path.
    const serverLog = serverOutput.join('');
    expect(serverLog).not.toContain('Entity appearance registration failed');
    expect(serverLog).not.toContain('Gateway control link unavailable');
    expect(server.exitCode).toBeNull();
  },
  60000,
);
