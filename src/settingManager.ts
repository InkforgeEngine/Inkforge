import { parse, stringify } from 'yaml';

export type ShadowMapSize = 512 | 1024 | 2048 | 4096;

export type ClientSettings = {
  version: 1;
  paths: {
    gateways: string;
    cache: string;
    zones: string;
  };
  gameplay: {
    audioEnabled: boolean;
    showHudHints: boolean;
    editorUndoLimit: number;
    editorDefaultSnap: boolean;
  };
  controls: {
    orbitSensitivity: number;
    zoomSensitivity: number;
    invertY: boolean;
  };
  graphics: {
    pixelRatioCap: number;
    shadows: boolean;
    shadowMapSize: ShadowMapSize;
    maxChunkRadius: number;
  };
  online: {
    cacheLimitMiB: number;
    defaultGateway: string;
    connectTimeoutMs: number;
    requestTimeoutMs: number;
    downloadTimeoutMs: number;
  };
};

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = {
  version: 1,
  paths: {
    gateways: 'gateways.json',
    cache: '',
    zones: '',
  },
  gameplay: {
    audioEnabled: true,
    showHudHints: true,
    editorUndoLimit: 100,
    editorDefaultSnap: false,
  },
  controls: {
    orbitSensitivity: 1,
    zoomSensitivity: 1,
    invertY: false,
  },
  graphics: {
    pixelRatioCap: 1.65,
    shadows: true,
    shadowMapSize: 2048,
    maxChunkRadius: 16,
  },
  online: {
    cacheLimitMiB: 256,
    defaultGateway: '',
    connectTimeoutMs: 120000,
    requestTimeoutMs: 15000,
    downloadTimeoutMs: 60000,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], section: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw Error(`Unknown setting "${section ? section + '.' : ''}${key}"`);
    }
  }
}

function str(value: unknown, fallback: string, label: string, allowEmpty = true): string {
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

function num(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw Error(`Setting "${label}" must be a finite number`);
  }
  if (value < min || value > max) {
    throw Error(`Setting "${label}" must be between ${min} and ${max}`);
  }
  return value;
}

function int(value: unknown, fallback: number, min: number, max: number, label: string): number {
  const n = num(value, fallback, min, max, label);
  if (!Number.isInteger(n)) throw Error(`Setting "${label}" must be an integer`);
  return n;
}

export function validateClientSettings(raw: unknown): ClientSettings {
  if (raw === null || raw === undefined) return structuredClone(DEFAULT_CLIENT_SETTINGS);
  if (!isRecord(raw)) throw Error('settings.yaml must be a YAML mapping object');
  checkKeys(raw, ['version', 'paths', 'gameplay', 'controls', 'graphics', 'online'], '');
  if (raw.version !== undefined && raw.version !== 1) {
    throw Error('Unsupported settings.yaml version (expected 1)');
  }

  const pathsRaw = raw.paths === undefined ? {} : raw.paths;
  if (!isRecord(pathsRaw)) throw Error('Setting "paths" must be an object');
  checkKeys(pathsRaw, ['gateways', 'cache', 'zones'], 'paths');

  const gameplayRaw = raw.gameplay === undefined ? {} : raw.gameplay;
  if (!isRecord(gameplayRaw)) throw Error('Setting "gameplay" must be an object');
  checkKeys(
    gameplayRaw,
    ['audioEnabled', 'showHudHints', 'editorUndoLimit', 'editorDefaultSnap'],
    'gameplay',
  );

  const controlsRaw = raw.controls === undefined ? {} : raw.controls;
  if (!isRecord(controlsRaw)) throw Error('Setting "controls" must be an object');
  checkKeys(controlsRaw, ['orbitSensitivity', 'zoomSensitivity', 'invertY'], 'controls');

  const graphicsRaw = raw.graphics === undefined ? {} : raw.graphics;
  if (!isRecord(graphicsRaw)) throw Error('Setting "graphics" must be an object');
  checkKeys(graphicsRaw, ['pixelRatioCap', 'shadows', 'shadowMapSize', 'maxChunkRadius'], 'graphics');

  const onlineRaw = raw.online === undefined ? {} : raw.online;
  if (!isRecord(onlineRaw)) throw Error('Setting "online" must be an object');
  checkKeys(
    onlineRaw,
    ['cacheLimitMiB', 'defaultGateway', 'connectTimeoutMs', 'requestTimeoutMs', 'downloadTimeoutMs'],
    'online',
  );

  const d = DEFAULT_CLIENT_SETTINGS;
  const shadowSize =
    graphicsRaw.shadowMapSize === undefined ? d.graphics.shadowMapSize : graphicsRaw.shadowMapSize;
  if (shadowSize !== 512 && shadowSize !== 1024 && shadowSize !== 2048 && shadowSize !== 4096) {
    throw Error('Setting "graphics.shadowMapSize" must be one of: 512, 1024, 2048, 4096');
  }

  return {
    version: 1,
    paths: {
      gateways: str(pathsRaw.gateways, d.paths.gateways, 'paths.gateways', false),
      cache: str(pathsRaw.cache, d.paths.cache, 'paths.cache', true),
      zones: str(pathsRaw.zones, d.paths.zones, 'paths.zones', true),
    },
    gameplay: {
      audioEnabled: bool(gameplayRaw.audioEnabled, d.gameplay.audioEnabled, 'gameplay.audioEnabled'),
      showHudHints: bool(gameplayRaw.showHudHints, d.gameplay.showHudHints, 'gameplay.showHudHints'),
      editorUndoLimit: int(
        gameplayRaw.editorUndoLimit,
        d.gameplay.editorUndoLimit,
        10,
        1000,
        'gameplay.editorUndoLimit',
      ),
      editorDefaultSnap: bool(
        gameplayRaw.editorDefaultSnap,
        d.gameplay.editorDefaultSnap,
        'gameplay.editorDefaultSnap',
      ),
    },
    controls: {
      orbitSensitivity: num(
        controlsRaw.orbitSensitivity,
        d.controls.orbitSensitivity,
        0.2,
        3,
        'controls.orbitSensitivity',
      ),
      zoomSensitivity: num(
        controlsRaw.zoomSensitivity,
        d.controls.zoomSensitivity,
        0.2,
        3,
        'controls.zoomSensitivity',
      ),
      invertY: bool(controlsRaw.invertY, d.controls.invertY, 'controls.invertY'),
    },
    graphics: {
      pixelRatioCap: num(
        graphicsRaw.pixelRatioCap,
        d.graphics.pixelRatioCap,
        0.5,
        3,
        'graphics.pixelRatioCap',
      ),
      shadows: bool(graphicsRaw.shadows, d.graphics.shadows, 'graphics.shadows'),
      shadowMapSize: shadowSize,
      maxChunkRadius: int(
        graphicsRaw.maxChunkRadius,
        d.graphics.maxChunkRadius,
        2,
        16,
        'graphics.maxChunkRadius',
      ),
    },
    online: {
      cacheLimitMiB: int(
        onlineRaw.cacheLimitMiB,
        d.online.cacheLimitMiB,
        0,
        16384,
        'online.cacheLimitMiB',
      ),
      defaultGateway: str(onlineRaw.defaultGateway, d.online.defaultGateway, 'online.defaultGateway', true),
      connectTimeoutMs: int(
        onlineRaw.connectTimeoutMs,
        d.online.connectTimeoutMs,
        5000,
        600000,
        'online.connectTimeoutMs',
      ),
      requestTimeoutMs: int(
        onlineRaw.requestTimeoutMs,
        d.online.requestTimeoutMs,
        2000,
        120000,
        'online.requestTimeoutMs',
      ),
      downloadTimeoutMs: int(
        onlineRaw.downloadTimeoutMs,
        d.online.downloadTimeoutMs,
        5000,
        600000,
        'online.downloadTimeoutMs',
      ),
    },
  };
}

export function parseClientSettings(text: string): ClientSettings {
  const cleaned = text.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return structuredClone(DEFAULT_CLIENT_SETTINGS);
  return validateClientSettings(parse(cleaned, { maxAliasCount: 50 }));
}

export function stringifyClientSettings(settings: ClientSettings = DEFAULT_CLIENT_SETTINGS): string {
  const validated = validateClientSettings(settings);
  return '# Inkforge client and Studio application settings\n' + stringify(validated, { lineWidth: 0 });
}

export type SettingsLoadResult = {
  text?: string;
  settings?: ClientSettings;
  path?: string;
  error?: string;
};

export type SettingsBackend = {
  load(): Promise<SettingsLoadResult>;
  save(text: string, settings: ClientSettings): Promise<{ path?: string } | void>;
};

export function browserSettingsBackend(storageKey = 'inkforge.settings.yaml'): SettingsBackend {
  return {
    async load() {
      try {
        const text = typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey) : null;
        return { text: text ?? undefined, path: 'Browser localStorage' };
      } catch (error) {
        return { error: String(error), path: 'Browser localStorage' };
      }
    },
    async save(text) {
      if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, text);
      return { path: 'Browser localStorage' };
    },
  };
}

export class SettingManager extends EventTarget {
  private value: ClientSettings = structuredClone(DEFAULT_CLIENT_SETTINGS);
  version = 0;
  path = '';
  error = '';
  loaded = false;

  constructor(private readonly backend: SettingsBackend) {
    super();
  }

  get current(): ClientSettings {
    return this.value;
  }

  subscribe = (fn: () => void) => {
    this.addEventListener('change', fn);
    return () => this.removeEventListener('change', fn);
  };

  private emit() {
    this.version++;
    this.dispatchEvent(new Event('change'));
  }

  apply(next: ClientSettings) {
    this.value = validateClientSettings(next);
    this.error = '';
    this.emit();
    return this.value;
  }

  async load(): Promise<ClientSettings> {
    try {
      const result = await this.backend.load();
      if (result.path) this.path = result.path;
      if (result.error) {
        this.value = structuredClone(DEFAULT_CLIENT_SETTINGS);
        this.error = result.error;
      } else if (result.settings !== undefined) {
        this.value = validateClientSettings(result.settings);
        this.error = '';
      } else if (result.text !== undefined) {
        this.value = parseClientSettings(result.text);
        this.error = '';
      } else {
        this.value = structuredClone(DEFAULT_CLIENT_SETTINGS);
        this.error = '';
      }
    } catch (error) {
      this.value = structuredClone(DEFAULT_CLIENT_SETTINGS);
      this.error = String(error);
    } finally {
      this.loaded = true;
      this.emit();
    }
    return this.value;
  }

  async save(next: ClientSettings = this.value): Promise<ClientSettings> {
    const validated = validateClientSettings(next);
    const text = stringifyClientSettings(validated);
    const saved = await this.backend.save(text, validated);
    if (saved?.path) this.path = saved.path;
    this.value = validated;
    this.error = '';
    this.emit();
    return this.value;
  }

  async update(mutate: (draft: ClientSettings) => void): Promise<ClientSettings> {
    const draft = structuredClone(this.value);
    mutate(draft);
    return this.save(draft);
  }

  async reset(): Promise<ClientSettings> {
    return this.save(structuredClone(DEFAULT_CLIENT_SETTINGS));
  }
}
