import { Network } from '../Server/packages/shared/network';
import { Op, Writer, version } from '../Server/packages/shared/protocol';
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decode, encode } from '../src/engine/world';

const root = resolve(import.meta.dir, '..');
const procList: Bun.Subprocess[] = [];
const drainList: Promise<void>[] = [];
const dirs: string[] = [];

async function drain(stream: ReadableStream<Uint8Array> | undefined, output: string[], logFile: string) {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      output.push(chunk);
      await appendFile(logFile, chunk).catch(() => {});
    }
  } catch {
    // Process exited and closed stdout/stderr.
  }
}

function expectPortAvailable(port: number) {
  const probe = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() });
  expect(probe.port).toBe(port);
  probe.stop(true);
}

afterEach(async () => {
  for (const proc of procList.splice(0)) {
    if (proc.exitCode === null) proc.kill('SIGTERM');
    await proc.exited.catch(() => {});
  }
  await Promise.allSettled(drainList.splice(0));
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  const input = join(root, 'public/cinderworks.inkforge');
  const zone = await decode(Bun.file(input));
  const worldFile = join(dir, 'worlds', `${zone.id}.inkforge`);
  const logFile = join(dir, `host-${zone.id}-${Date.now()}.log`);
  await writeFile(logFile, '');
  const port = 24000 + Math.floor(Math.random() * 30000);
  const startHost = () => {
    const proc = Bun.spawn(
      [process.execPath, join(root, 'tools/host.ts'), input, '--dir', dir, '--port', String(port)],
      {
        cwd: root,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    procList.push(proc);
    const output: string[] = [];
    drainList.push(drain(proc.stdout, output, logFile));
    drainList.push(drain(proc.stderr, output, logFile));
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
  host.proc.stdin.write('access add hostcheck admin\n');
  const adminDeadline = Date.now() + 10000;
  let access: Response | undefined;
  while (Date.now() < adminDeadline) {
    access = await fetch(`http://127.0.0.1:${port}/access`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.session}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'inspect', account: 'hostcheck' }),
    });
    if (access.ok && JSON.stringify(await access.clone().json()).includes('admin.gateway.read')) break;
    await Bun.sleep(100);
  }
  expect(access?.ok).toBe(true);
  const gatewayInfo = await fetch(`http://127.0.0.1:${port}/admin/gateway`, {
    headers: { Authorization: `Bearer ${auth.session}` },
  });
  expect(gatewayInfo.ok).toBe(true);
  const changedSettings = await fetch(`http://127.0.0.1:${port}/admin/gateway`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${auth.session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ logLevel: 'debug' }),
  });
  expect(changedSettings.ok).toBe(true);
  const uploadScript = async (source: string) => {
    const bytes = Buffer.from(source);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const blob = await fetch(`http://127.0.0.1:${port}/content/blobs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.session}`, 'X-Inkforge-Sha256': sha256 },
      body: bytes,
    });
    expect(blob.ok).toBe(true);
    return fetch(`http://127.0.0.1:${port}/content/resources`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.session}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'hostcheck:scripts/sample',
        kind: 'script',
        audience: 'server',
        sha256,
        title: 'Host workflow sample',
        publish: true,
      }),
    });
  };
  expect((await uploadScript('return { version = 1 }')).ok).toBe(true);
  expect((await uploadScript('return { version = 2 }')).ok).toBe(true);
  // Use the normal player protocol to complete a shift, then query the record after restart.
  const play = async (session: string, actions: string[], expected: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/enter`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session}` },
    });
    expect(response.ok).toBe(true);
    const route = (await response.json()) as { ticket: string; endpoint: string; zone: string };
    expect(route.zone).toBe(zone.id);
    const net = new Network('client', zone.entities, () => {});
    const id = net.ids.get(zone.entities.find((e) => e.name === 'Crucible')!.id)!;
    const socket = new WebSocket(route.endpoint.replace(/^http/, 'ws') + '/play');
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.close();
        reject(Error('No expected gameplay response: ' + messages.join(' / ')));
      }, 10000);
      socket.onopen = () => socket.send(JSON.stringify({ version, ticket: route.ticket }));
      socket.onmessage = ({ data }) => {
        if (typeof data !== 'string') return;
        const message = JSON.parse(data);
        if (message.op === 'zone') {
          expect(message.zone).toBe(zone.id);
          socket.send(new Writer(Op.Ready).finish());
          for (const action of actions) socket.send(new Writer(Op.Use).u32(id).str(action, 64).finish());
        } else if (message.op === 'chat') {
          messages.push(message.message.text);
          if (message.message.text.includes(expected)) socket.close();
        } else if (message.op === 'error') {
          socket.close();
          reject(Error(message.reason));
        }
      };
      socket.onclose = () => {
        clearTimeout(timeout);
        if (messages.some((text) => text.includes(expected))) resolve();
        else reject(Error('Play connection closed before ' + expected));
      };
      socket.onerror = () => reject(Error('Studio play socket failed'));
    });
  };
  await play(auth.session, ['stoke', 'vent', 'cast', 'cast', 'cast', 'cast'], 'Contract won!');
  const realm = JSON.parse(await readFile(join(dir, 'realm.json'), 'utf8'));
  expect(realm.host).toBe('127.0.0.1');
  expect(realm.port).toBe(port);
  const staged = await decode(Bun.file(worldFile));
  staged.name = 'Preserved local edit';
  await Bun.write(worldFile, encode(staged));
  await writeFile(join(dir, 'data', 'keep.txt'), 'persistent');
  host.proc.stdin.write('stop\n');
  expect(await host.proc.exited).toBe(0);
  expectPortAvailable(port);
  expectPortAvailable(port + 1);
  procList.splice(procList.indexOf(host.proc), 1);

  host = startHost();
  await untilHealthy(port, host.proc, host.output);
  const returning = await fetch(`http://127.0.0.1:${port}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'hostcheck', password: 'host-check-password-42' }),
  });
  expect(returning.ok).toBe(true);
  const returningSession = (await returning.json()).session;
  expect(returningSession).toBeTruthy();
  await play(returningSession, ['orders'], 'Contracts won: 1');
  expect((await decode(Bun.file(worldFile))).name).toBe('Preserved local edit');
  expect(await readFile(join(dir, 'data', 'keep.txt'), 'utf8')).toBe('persistent');
  expect(await readFile(join(dir, 'server.yaml'), 'utf8')).toContain('level: debug');
  const persistedContent = await fetch(
    `http://127.0.0.1:${port}/content/resources/hostcheck%3Ascripts%2Fsample`,
    {
      headers: { Authorization: `Bearer ${returningSession}` },
    },
  );
  expect(persistedContent.ok).toBe(true);
  expect((await persistedContent.json()).publishedRevision).toBeTruthy();
  const existingRealm = await readFile(join(dir, 'realm.json'), 'utf8');
  const existingWorld = await readFile(worldFile);
  host.proc.stdin.write('stop\n');
  expect(await host.proc.exited).toBe(0);
  expectPortAvailable(port);
  expectPortAvailable(port + 1);
  procList.splice(procList.indexOf(host.proc), 1);

  const otherWorld = join(root, 'public/mill.inkforge');
  const conflict = Bun.spawn(
    [process.execPath, join(root, 'tools/host.ts'), otherWorld, '--dir', dir, '--port', String(port)],
    { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  );
  procList.push(conflict);
  const conflictText = await new Response(conflict.stderr).text();
  expect(await conflict.exited).not.toBe(0);
  expect(conflictText).toContain('already belongs to world');
  expect(conflictText).toContain('Use a separate --dir');
  expect(await readFile(join(dir, 'realm.json'), 'utf8')).toBe(existingRealm);
  expect(await readFile(worldFile)).toEqual(existingWorld);
  procList.splice(procList.indexOf(conflict), 1);

  const portConflict = Bun.spawn(
    [process.execPath, join(root, 'tools/host.ts'), input, '--dir', dir, '--port', String(port + 2)],
    { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  );
  procList.push(portConflict);
  const portConflictText = await new Response(portConflict.stderr).text();
  expect(await portConflict.exited).not.toBe(0);
  expect(portConflictText).toContain(`existing host uses gateway port ${port}`);
  expect(await readFile(join(dir, 'realm.json'), 'utf8')).toBe(existingRealm);
  procList.splice(procList.indexOf(portConflict), 1);
}, 90000);

test('separate host directories keep different worlds and account stores isolated', async () => {
  const firstDir = await mkdtemp(join(tmpdir(), 'inkforge-host-a-'));
  const secondDir = await mkdtemp(join(tmpdir(), 'inkforge-host-b-'));
  dirs.push(firstDir, secondDir);
  const cases = [
    { input: join(root, 'public/beacon-rush.inkforge'), dir: firstDir },
    { input: join(root, 'public/cinderworks.inkforge'), dir: secondDir },
  ];
  const ports = [24000 + Math.floor(Math.random() * 12000), 40000 + Math.floor(Math.random() * 12000)];
  const logFile = join(firstDir, `host-isolation-${Date.now()}.log`);
  await writeFile(logFile, '');
  const hosts = cases.map(({ input, dir }, index) => {
    const proc = Bun.spawn(
      [
        process.execPath,
        join(root, 'tools/host.ts'),
        input,
        '--dir',
        dir,
        '--port',
        String(ports[index]),
      ],
      { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    );
    procList.push(proc);
    const output: string[] = [];
    drainList.push(drain(proc.stdout, output, logFile));
    drainList.push(drain(proc.stderr, output, logFile));
    return { proc, output };
  });
  const zones = await Promise.all(
    hosts.map(async (host, index) => {
      const health = (await untilHealthy(ports[index], host.proc, host.output)) as { zones?: string[] };
      expect(health.zones).toHaveLength(1);
      return health.zones![0];
    }),
  );
  expect(zones[0]).not.toBe(zones[1]);
  const firstAccount = await fetch(`http://127.0.0.1:${ports[0]}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'isolateda', password: 'host-check-password-42' }),
  });
  expect(firstAccount.ok).toBe(true);
  const secondLogin = await fetch(`http://127.0.0.1:${ports[1]}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'isolateda', password: 'host-check-password-42' }),
  });
  expect(secondLogin.ok).toBe(false);
  const firstRealm = JSON.parse(await readFile(join(firstDir, 'realm.json'), 'utf8'));
  const secondRealm = JSON.parse(await readFile(join(secondDir, 'realm.json'), 'utf8'));
  expect(firstRealm.start).toBe(zones[0]);
  expect(secondRealm.start).toBe(zones[1]);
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

test('host reports a missing source world with its requested path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inkforge-host-missing-'));
  dirs.push(dir);
  const missing = join(dir, 'missing.inkforge');
  const proc = Bun.spawn(
    [process.execPath, join(root, 'tools/host.ts'), missing, '--dir', join(dir, 'host')],
    { cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  );
  procList.push(proc);
  const error = await new Response(proc.stderr).text();
  expect(await proc.exited).not.toBe(0);
  expect(error).toContain(`World file not found: ${missing}`);
  expect(await Bun.file(join(dir, 'host', 'realm.json')).exists()).toBe(false);
  procList.splice(procList.indexOf(proc), 1);
});
