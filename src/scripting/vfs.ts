let rawLuaModules: Record<string, string> = {};
try {
  rawLuaModules = import.meta.glob<string>('./lua/**/*.lua', {
    eager: true,
    query: '?raw',
    import: 'default',
  });
} catch {
  // Outside Vite (e.g. Bun unit tests), import.meta.glob is unavailable.
}

const vfsFiles: Record<string, string> = {};
for (const [key, source] of Object.entries(rawLuaModules)) {
  const normalized = key.replace(/^\.\/lua\//, '').replaceAll('\\', '/');
  vfsFiles[normalized] = source;
}

/** All Lua files under `src/scripting/lua/`, keyed by their path in the virtual filesystem. */
export const VFS_FILES: Readonly<Record<string, string>> = vfsFiles;

/** Set of all bundled VFS `.lua` paths for definition validation. */
export const VFS_FILE_SET: ReadonlySet<string> = new Set(Object.keys(vfsFiles));

/** Resolve the Lua source of a mounted VFS file by normalized path. */
export function resolveVfsSource(vfsPath: string): string | undefined {
  const normalized = vfsPath.trim().replace(/^\.?\/+/, '').replaceAll('\\', '/');
  return vfsFiles[normalized];
}

/** Return bundled stdlib modules (`core.*`, `lib.*`, `engine.*`) keyed by dotted module name. */
export function getStdlibModules(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, source] of Object.entries(vfsFiles)) {
    if (path === 'engine/scene.lua') continue;
    if (!path.endsWith('.lua')) continue;
    const modName = path.replace(/\.lua$/, '').replaceAll('/', '.');
    out[modName] = source;
  }
  return out;
}
