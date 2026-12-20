const rawLuaModules = import.meta.glob<string>('./lua/**/*.lua', {
  eager: true,
  query: '?raw',
  import: 'default',
});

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
