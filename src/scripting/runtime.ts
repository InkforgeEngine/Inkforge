import LuaBridge, {
  createLuaBridge,
  globalBindings,
  jsonBindings,
  regexBindings,
  timersBindings,
} from 'webluabridge';
import wasmUrl from 'wasmoon/dist/glue.wasm?url';
import { customBindings } from './bindings';
import { clearClock, setClockErrorReporter } from './clock';
import { VFS_FILES } from './vfs';
import { ENGINE_INFO } from '../config';
import { uiStore } from '../ui/declarative/store';

export type EngineGlobals = {
  EngineInfo: typeof ENGINE_INFO;
};

export type EngineEvents = {
  'script:error': [payload: { source: string; handler: string; error: string }];
  'gui:error': [payload: { method: string; error: string }];
};

export type EngineBridge = LuaBridge<EngineGlobals, EngineEvents>;

const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
let mainBridge: Promise<EngineBridge> | undefined;
let resolvedBridge: EngineBridge | null = null;

async function setupBridge(): Promise<EngineBridge> {
  const bridge = await createLuaBridge<EngineGlobals, EngineEvents>(
    { EngineInfo: ENGINE_INFO },
    {
      wasmUri: isNode ? undefined : wasmUrl,
      functionTimeout: 1000,
      // World scripts and PlayerData expect plain Lua tables, including nested slot arrays.
      enableProxy: false,
      files: VFS_FILES,
      bindings: [globalBindings, jsonBindings, regexBindings, timersBindings, ...customBindings],
    },
  );

  await bridge.loadCommon(false);
  bridge.onPrint((message) => console.log('[Lua]', message));
  setClockErrorReporter((handler, error) => {
    bridge.emit('script:error', {
      source: 'clock',
      handler,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  resolvedBridge = bridge;
  return bridge;
}

export default function getBridge(): Promise<EngineBridge> {
  if (!mainBridge) {
    mainBridge = setupBridge().catch((error) => {
      mainBridge = undefined;
      resolvedBridge = null;
      throw error;
    });
  }
  return mainBridge;
}

export function getBridgeSync(): EngineBridge | null {
  return resolvedBridge;
}

export function resetBridge(): void {
  setClockErrorReporter(null);
  clearClock();
  uiStore.reset();
  try {
    resolvedBridge?.close();
  } catch {
    // Ignore shutdown errors while the page is being disposed.
  }
  resolvedBridge = null;
  mainBridge = undefined;
}
