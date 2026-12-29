import { version } from '../Server/packages/shared/protocol';
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decode, encode } from '../src/engine/world';

const root = resolve(import.meta.dir, '..');
const procList: Bun.Subprocess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const proc of procList.splice(0)) {
    if (proc.exitCode === null) proc.kill('SIGTERM');
    await proc.exited.catch(() => {});
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10 });
});

async function untilHealthy(port: number, proc: Bun.Subprocess, output: string[]) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw Error(`host exited ${proc.exitCode}: ${output.join('')}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return await response.json();
    } catch {
      // Startup is still in progress.
    }
    await Bun.sleep(100);
  }
  throw Error(`host did not become healthy: ${output.join('')}`);
}

test('host scaffolds loopback source services and preserves staged world edits on restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-host-'));
  dirs.push(dir);
  const input = join(root, 'public/beacon-rush.inkforge');
  const zone = await decode(Bun.file(input));
  const worldFile = join(dir, 'worlds', `${zone.id}.inkforge`);
  const port = 24000 + Math.floor(Math.random() * 30000);
  const startHost = () => {
    const proc = Bun.spawn(
      [process.execPath, join(root, 'tools/host.ts'), input, '--dir', dir, '--port', String(port)],
      {
        cwd: root,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    procList.push(proc);
    const output: string[] = [];
    const drain = async (stream?: ReadableStream<Uint8Array>) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        output.push(decoder.decode(value, { stream: true }));
      }
    };
    void drain(proc.stdout);
    void drain(proc.stderr);
    return { proc, output };
  };

  let host = startHost();
  const health = (await untilHealthy(port, host.proc, host.output)) as { zones?: string[] };
  expect(health.zones).toContain(zone.id);
  const auth = (await fetch(`http://127.0.0.1:${port}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'hostcheck', password: 'host-check-password-42' }),
  }).then((response) => response.json())) as { session: string };
  const route = (await fetch(`http://127.0.0.1:${port}/enter`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${auth.session}` },
  }).then((response) => response.json())) as { ticket: string; endpoint: string; zone: string };
  expect(route.zone).toBe(zone.id);
  const joined = await new Promise<{ op: string; zone?: string }>((resolve, reject) => {
    const socket = new WebSocket(route.endpoint.replace(/^http/, 'ws') + '/play');
    const timer = setTimeout(() => {
      socket.close();
      reject(Error('Studio play socket timed out'));
    }, 15000);
    socket.onopen = () => socket.send(JSON.stringify({ version, ticket: route.ticket }));
    socket.onmessage = ({ data }) => {
      if (typeof data !== 'string') return;
      const message = JSON.parse(data);
      if (message.op === 'zone') {
        clearTimeout(timer);
        socket.close();
        resolve(message);
      } else if (message.op === 'error') {
        clearTimeout(timer);
        socket.close();
        reject(Error(message.reason));
      }
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(Error('Studio play socket failed'));
    };
  });
  expect(joined).toMatchObject({ op: 'zone', zone: zone.id });
  const realm = JSON.parse(await readFile(join(dir, 'realm.json'), 'utf8'));
  expect(realm.host).toBe('127.0.0.1');
  expect(realm.port).toBe(port);
  const staged = await decode(Bun.file(worldFile));
  staged.name = 'Preserved local edit';
  await Bun.write(worldFile, encode(staged));
  await writeFile(join(dir, 'data', 'keep.txt'), 'persistent');
  host.proc.kill('SIGTERM');
  await host.proc.exited;
  procList.splice(procList.indexOf(host.proc), 1);

  host = startHost();
  await untilHealthy(port, host.proc, host.output);
  expect((await decode(Bun.file(worldFile))).name).toBe('Preserved local edit');
  expect(await readFile(join(dir, 'data', 'keep.txt'), 'utf8')).toBe('persistent');
}, 90000);

test('host rejects public or wildcard LAN addresses before staging', async () => {
  for (const address of ['0.0.0.0', '8.8.8.8', '192.168.10.999']) {
    const proc = Bun.spawn(
      [process.execPath, 'tools/host.ts', 'public/beacon-rush.inkforge', '--lan', address],
      { cwd: root, stderr: 'pipe' },
    );
    expect(await new Response(proc.stderr).text()).toContain('private IPv4');
    expect(await proc.exited).not.toBe(0);
  }
});
