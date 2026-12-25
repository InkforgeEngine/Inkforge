import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type ServerSettings = {
  version: 1;
  paths: {
    realm: string;
    runtime: string;
    worlds: string;
    assets: string;
    data: string;
    /** Gateway-managed content blob storage directory. */
    content: string;
  };
  gateway: {
    sessionTTLSeconds: number;
    ticketTTLSeconds: number;
    authRateLimitPerMinute: number;
    maxConcurrentHashes: number;
    nodeStartTimeoutMs: number;
    nodeHeartbeatTimeoutMs: number;
    shutdownTimeoutMs: number;
    corsOrigin: string;
  };
  server: {
    maxClients: number;
    saveIntervalMs: number;
    joinTimeoutMs: number;
    visibilityRadius: number;
    luaTimeoutMs: number;
    backpressureLimitBytes: number;
    autoloadAssets: boolean;
  };
  content: {
    /** Maximum single uploaded resource size in bytes. */
    maxUploadBytes: number;
    /** Logical storage allowance per owner account in bytes. */
    accountQuotaBytes: number;
  };
  logging: {
    level: LogLevel;
  };
};

export const DEFAULT_SERVER_SETTINGS: ServerSettings = {
  version: 1,
  paths: {
    realm: 'realm.json',
    runtime: 'runtime',
    worlds: 'worlds',
    assets: 'assets',
    data: 'data',
    content: 'data/content',
  },
  gateway: {
    sessionTTLSeconds: 3600,
    ticketTTLSeconds: 15,
    authRateLimitPerMinute: 30,
    maxConcurrentHashes: 4,
    nodeStartTimeoutMs: 45000,
    nodeHeartbeatTimeoutMs: 10000,
    shutdownTimeoutMs: 5000,
    corsOrigin: '*',
  },
  content: {
    maxUploadBytes: 32 * 1024 * 1024,
    accountQuotaBytes: 256 * 1024 * 1024,
  },
  server: {
    maxClients: 1024,
    saveIntervalMs: 5000,
    joinTimeoutMs: 120000,
    visibilityRadius: 120,
    luaTimeoutMs: 100,
    backpressureLimitBytes: 2097152,
    autoloadAssets: true,
  },
  logging: {
    level: 'info',
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], section: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw Error(`Unknown server setting "${section ? section + '.' : ''}${key}"`);
    }
  }
}

function str(value: unknown, fallback: string, label: string, allowEmpty = false): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw Error(`Setting "${label}" must be a string`);
  if (value.includes('\0')) throw Error(`Setting "${label}" cannot contain NUL bytes`);
  if (!allowEmpty && !value.trim()) throw Error(`Setting "${label}" cannot be empty`);
  return value;
}

function bool(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw Error(`Setting "${label}" must be a boolean`);
  return value;
}

function int(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw Error(`Setting "${label}" must be an integer`);
  }
  if (value < min || value > max) {
    throw Error(`Setting "${label}" must be between ${min} and ${max}`);
  }
  return value;
}

function corsOrigin(value: unknown, fallback: string): string {
  const s = str(value, fallback, 'gateway.corsOrigin', true);
  if (s === '*' || s === '') return s;
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    throw Error('Setting "gateway.corsOrigin" must be "*", "", or a valid http(s) origin');
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw Error('Setting "gateway.corsOrigin" must be "*", "", or an http(s) origin without path/query/hash');
  }
  return parsed.origin;
}

export function validateServerSettings(raw: unknown): ServerSettings {
  if (raw === null || raw === undefined) return structuredClone(DEFAULT_SERVER_SETTINGS);
  if (!isRecord(raw)) throw Error('server.yaml must be a YAML mapping object');
  checkKeys(raw, ['version', 'paths', 'gateway', 'content', 'server', 'logging'], '');
  if (raw.version !== undefined && raw.version !== 1) {
    throw Error('Unsupported server.yaml version (expected 1)');
  }

  const pathsRaw = raw.paths === undefined ? {} : raw.paths;
  if (!isRecord(pathsRaw)) throw Error('Setting "paths" must be an object');
  checkKeys(pathsRaw, ['realm', 'runtime', 'worlds', 'assets', 'data', 'content'], 'paths');

  const gatewayRaw = raw.gateway === undefined ? {} : raw.gateway;
  if (!isRecord(gatewayRaw)) throw Error('Setting "gateway" must be an object');
  checkKeys(
    gatewayRaw,
    [
      'sessionTTLSeconds',
      'ticketTTLSeconds',
      'authRateLimitPerMinute',
      'maxConcurrentHashes',
      'nodeStartTimeoutMs',
      'nodeHeartbeatTimeoutMs',
      'shutdownTimeoutMs',
      'corsOrigin',
    ],
    'gateway',
  );

  const serverRaw = raw.server === undefined ? {} : raw.server;
  if (!isRecord(serverRaw)) throw Error('Setting "server" must be an object');
  checkKeys(
    serverRaw,
    [
      'maxClients',
      'saveIntervalMs',
      'joinTimeoutMs',
      'visibilityRadius',
      'luaTimeoutMs',
      'backpressureLimitBytes',
      'autoloadAssets',
    ],
    'server',
  );

  const contentRaw = raw.content === undefined ? {} : raw.content;
  if (!isRecord(contentRaw)) throw Error('Setting "content" must be an object');
  checkKeys(contentRaw, ['maxUploadBytes', 'accountQuotaBytes'], 'content');

  const loggingRaw = raw.logging === undefined ? {} : raw.logging;
  if (!isRecord(loggingRaw)) throw Error('Setting "logging" must be an object');
  checkKeys(loggingRaw, ['level'], 'logging');

  const level = loggingRaw.level === undefined ? DEFAULT_SERVER_SETTINGS.logging.level : loggingRaw.level;
  if (level !== 'debug' && level !== 'info' && level !== 'warn' && level !== 'error') {
    throw Error('Setting "logging.level" must be one of: debug, info, warn, error');
  }

  const d = DEFAULT_SERVER_SETTINGS;
  return {
    version: 1,
    paths: {
      realm: str(pathsRaw.realm, d.paths.realm, 'paths.realm'),
      runtime: str(pathsRaw.runtime, d.paths.runtime, 'paths.runtime'),
      worlds: str(pathsRaw.worlds, d.paths.worlds, 'paths.worlds'),
      assets: str(pathsRaw.assets, d.paths.assets, 'paths.assets'),
      data: str(pathsRaw.data, d.paths.data, 'paths.data'),
      content: str(pathsRaw.content, d.paths.content, 'paths.content'),
    },
    gateway: {
      sessionTTLSeconds: int(
        gatewayRaw.sessionTTLSeconds,
        d.gateway.sessionTTLSeconds,
        60,
        2592000,
        'gateway.sessionTTLSeconds',
      ),
      ticketTTLSeconds: int(
        gatewayRaw.ticketTTLSeconds,
        d.gateway.ticketTTLSeconds,
        5,
        120,
        'gateway.ticketTTLSeconds',
      ),
      authRateLimitPerMinute: int(
        gatewayRaw.authRateLimitPerMinute,
        d.gateway.authRateLimitPerMinute,
        1,
        10000,
        'gateway.authRateLimitPerMinute',
      ),
      maxConcurrentHashes: int(
        gatewayRaw.maxConcurrentHashes,
        d.gateway.maxConcurrentHashes,
        1,
        64,
        'gateway.maxConcurrentHashes',
      ),
      nodeStartTimeoutMs: int(
        gatewayRaw.nodeStartTimeoutMs,
        d.gateway.nodeStartTimeoutMs,
        5000,
        300000,
        'gateway.nodeStartTimeoutMs',
      ),
      nodeHeartbeatTimeoutMs: int(
        gatewayRaw.nodeHeartbeatTimeoutMs,
        d.gateway.nodeHeartbeatTimeoutMs,
        3000,
        120000,
        'gateway.nodeHeartbeatTimeoutMs',
      ),
      shutdownTimeoutMs: int(
        gatewayRaw.shutdownTimeoutMs,
        d.gateway.shutdownTimeoutMs,
        1000,
        60000,
        'gateway.shutdownTimeoutMs',
      ),
      corsOrigin: corsOrigin(gatewayRaw.corsOrigin, d.gateway.corsOrigin),
    },
    content: {
      maxUploadBytes: int(
        contentRaw.maxUploadBytes,
        d.content.maxUploadBytes,
        1024,
        256 * 1024 * 1024,
        'content.maxUploadBytes',
      ),
      accountQuotaBytes: int(
        contentRaw.accountQuotaBytes,
        d.content.accountQuotaBytes,
        1024 * 1024,
        1024 * 1024 * 1024 * 1024,
        'content.accountQuotaBytes',
      ),
    },
    server: {
      maxClients: int(serverRaw.maxClients, d.server.maxClients, 1, 16384, 'server.maxClients'),
      saveIntervalMs: int(
        serverRaw.saveIntervalMs,
        d.server.saveIntervalMs,
        1000,
        300000,
        'server.saveIntervalMs',
      ),
      joinTimeoutMs: int(
        serverRaw.joinTimeoutMs,
        d.server.joinTimeoutMs,
        5000,
        600000,
        'server.joinTimeoutMs',
      ),
      visibilityRadius: int(
        serverRaw.visibilityRadius,
        d.server.visibilityRadius,
        16,
        1024,
        'server.visibilityRadius',
      ),
      luaTimeoutMs: int(
        serverRaw.luaTimeoutMs,
        d.server.luaTimeoutMs,
        10,
        5000,
        'server.luaTimeoutMs',
      ),
      backpressureLimitBytes: int(
        serverRaw.backpressureLimitBytes,
        d.server.backpressureLimitBytes,
        65536,
        67108864,
        'server.backpressureLimitBytes',
      ),
      autoloadAssets: bool(serverRaw.autoloadAssets, d.server.autoloadAssets, 'server.autoloadAssets'),
    },
    logging: { level },
  };
}

export function parseServerSettings(text: string): ServerSettings {
  const cleaned = text.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return structuredClone(DEFAULT_SERVER_SETTINGS);
  return validateServerSettings(parse(cleaned, { maxAliasCount: 50 }));
}

export function stringifyServerSettings(settings: ServerSettings = DEFAULT_SERVER_SETTINGS): string {
  const validated = validateServerSettings(settings);
  return (
    '# Inkforge server application settings (realm topology lives in realm.json)\n' +
    stringify(validated, { lineWidth: 0 })
  );
}

export type LogRecord = {
  seq: number;
  timestamp: number;
  level: LogLevel;
  source: string;
  message: string;
};

export type Logger = {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  level: LogLevel;
  setLevel: (level: LogLevel) => void;
  getLogs: (sinceSeq?: number, limit?: number, minLevel?: LogLevel) => LogRecord[];
  recordExternal: (entry: Omit<LogRecord, 'seq'>) => LogRecord;
};

export type LoggerOptions = {
  source?: string;
  bufferSize?: number;
  onEntry?: (entry: LogRecord) => void;
  silent?: boolean;
};

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function formatLogArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.message;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export function createLogger(level: LogLevel = 'info', opts: LoggerOptions = {}): Logger {
  let currentLevel: LogLevel = level;
  let seq = 0;
  const maxEntries = Math.max(50, opts.bufferSize ?? 1000);
  const source = opts.source ?? 'system';
  const buffer: LogRecord[] = [];

  const push = (entry: LogRecord) => {
    buffer.push(entry);
    if (buffer.length > maxEntries) buffer.splice(0, buffer.length - maxEntries);
    opts.onEntry?.(entry);
  };

  const emit = (lvl: LogLevel, args: unknown[]) => {
    const entry: LogRecord = {
      seq: ++seq,
      timestamp: Date.now(),
      level: lvl,
      source,
      message: args.map(formatLogArg).join(' '),
    };
    push(entry);
    if (!opts.silent && LEVEL_RANK[currentLevel] <= LEVEL_RANK[lvl]) {
      console[lvl](...args);
    }
  };

  return {
    get level() {
      return currentLevel;
    },
    setLevel(next: LogLevel) {
      if (next in LEVEL_RANK) currentLevel = next;
    },
    getLogs(sinceSeq = 0, limit = 200, minLevel?: LogLevel) {
      const rank = minLevel ? LEVEL_RANK[minLevel] : 0;
      const clamped = Math.max(1, Math.min(1000, Math.floor(limit)));
      const out = buffer.filter((e) => e.seq > sinceSeq && LEVEL_RANK[e.level] >= rank);
      return out.length > clamped ? out.slice(out.length - clamped) : out;
    },
    recordExternal(entry) {
      const saved: LogRecord = { ...entry, seq: ++seq };
      push(saved);
      return saved;
    },
    debug: (...args) => emit('debug', args),
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
  };
}

export type ServerEnvironment = {
  help: boolean;
  settings: ServerSettings;
  settingsPath?: string;
  baseDir: string;
  installDir: string;
  realmFile: string;
  nodeFile: string;
  worldsDir: string;
  assetsDir: string;
  dataDir: string;
  contentDir: string;
  runtimeDir: string;
  positional: string[];
  accessArgs?: string[];
};

function takeFlagValue(argv: string[], i: number, name: string): [string, number] {
  const arg = argv[i];
  const prefix = name + '=';
  if (arg.startsWith(prefix)) {
    const val = arg.slice(prefix.length);
    if (!val) throw Error(`Missing value for ${name}`);
    return [val, i];
  }
  const next = argv[i + 1];
  if (!next) throw Error(`Missing value for ${name}`);
  return [next, i + 1];
}

export function resolveServerEnvironment(input: {
  argv: string[];
  cwd: string;
  installDir: string;
  env: Record<string, string | undefined>;
  mode: 'gateway' | 'server';
}): ServerEnvironment {
  const { argv, cwd, installDir, env, mode } = input;
  let explicitSettings: string | undefined;
  let explicitConfig: string | undefined;
  let help = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--settings' || arg.startsWith('--settings=')) {
      [explicitSettings, i] = takeFlagValue(argv, i, '--settings');
    } else if (
      mode === 'gateway' &&
      (arg === '--realm' || arg.startsWith('--realm='))
    ) {
      [explicitConfig, i] = takeFlagValue(argv, i, '--realm');
    } else if (
      mode === 'server' &&
      (arg === '--node' || arg.startsWith('--node='))
    ) {
      [explicitConfig, i] = takeFlagValue(argv, i, '--node');
    } else {
      positional.push(arg);
    }
  }

  let accessArgs: string[] | undefined;
  if (mode === 'gateway' && positional.length) {
    if (positional[0] === 'access') {
      accessArgs = positional.slice(1);
    } else {
      if (!explicitConfig) explicitConfig = positional[0];
      if (positional[1] === 'access') accessArgs = positional.slice(2);
    }
  } else if (mode === 'server' && positional.length && !explicitConfig) {
    explicitConfig = positional[0];
  }

  const resolvedConfig = explicitConfig ? resolve(cwd, explicitConfig) : undefined;
  const envSettings = env.INK_SETTINGS;

  let settingsPath: string | undefined;
  let requiredSettings = false;
  if (explicitSettings) {
    settingsPath = resolve(cwd, explicitSettings);
    requiredSettings = true;
  } else if (envSettings) {
    settingsPath = resolve(cwd, envSettings);
    requiredSettings = true;
  } else if (resolvedConfig) {
    const candidate = join(dirname(resolvedConfig), 'server.yaml');
    if (existsSync(candidate)) settingsPath = candidate;
  } else {
    const cwdSettings = join(cwd, 'server.yaml');
    const cwdConfig = join(cwd, mode === 'gateway' ? 'realm.json' : 'node.json');
    const installSettings = join(installDir, 'server.yaml');
    if (existsSync(cwdSettings) || existsSync(cwdConfig)) {
      if (existsSync(cwdSettings)) settingsPath = cwdSettings;
    } else if (existsSync(installSettings)) {
      settingsPath = installSettings;
    }
  }

  let settings = structuredClone(DEFAULT_SERVER_SETTINGS);
  if (settingsPath) {
    if (!existsSync(settingsPath)) {
      if (requiredSettings) throw Error(`Settings file not found: ${settingsPath}`);
      settingsPath = undefined;
    } else {
      settings = parseServerSettings(readFileSync(settingsPath, 'utf8'));
    }
  }

  const baseDir = env.INK_BASE_DIR
    ? resolve(cwd, env.INK_BASE_DIR)
    : settingsPath
      ? dirname(settingsPath)
      : resolvedConfig
        ? dirname(resolvedConfig)
        : existsSync(join(cwd, mode === 'gateway' ? 'realm.json' : 'node.json'))
          ? cwd
          : installDir;

  const realmFile =
    mode === 'gateway' && resolvedConfig ? resolvedConfig : resolve(baseDir, settings.paths.realm);
  const nodeFile =
    mode === 'server' && resolvedConfig ? resolvedConfig : resolve(baseDir, 'node.json');
  const worldsDir = resolve(baseDir, settings.paths.worlds);
  const assetsDir = resolve(baseDir, settings.paths.assets);
  const dataDir = resolve(baseDir, settings.paths.data);
  const contentDir = resolve(baseDir, settings.paths.content);
  const localRuntime = resolve(baseDir, settings.paths.runtime);
  const runtimeDir = env.INK_RUNTIME_DIR
    ? resolve(cwd, env.INK_RUNTIME_DIR)
    : isAbsolute(settings.paths.runtime) || existsSync(localRuntime)
      ? localRuntime
      : join(installDir, 'runtime');

  return {
    help,
    settings,
    settingsPath,
    baseDir,
    installDir,
    realmFile,
    nodeFile,
    worldsDir,
    assetsDir,
    dataDir,
    contentDir,
    runtimeDir,
    positional,
    accessArgs,
  };
}

export function resolveDatabasePath(dataDir: string, database: string): string {
  if (database === ':memory:') return database;
  return isAbsolute(database) ? database : resolve(dataDir, database);
}

export function resolveWorldFile(worldsDir: string, file: string): string {
  return isAbsolute(file) ? file : resolve(worldsDir, file);
}

export function resolveWorldDataDir(dataDir: string, zoneId: string): string {
  if (typeof zoneId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(zoneId)) {
    throw Error(`Invalid zone ID for persistence directory: ${zoneId}`);
  }
  return join(dataDir, zoneId);
}

export function resolvePackPath(assetsDir: string, pack: string): string {
  return isAbsolute(pack) ? pack : resolve(assetsDir, pack);
}
