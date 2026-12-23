import type { Zone } from './world';

/** True when `key` names a project-owned Lua module eligible for engine callback execution. */
export function isCallbackModule(zone: Zone, key: string): boolean {
  const m = zone.scripts[key];
  return (
    m?.kind === 'module' &&
    m.profile !== 'restricted' &&
    !zone.imports?.[key] &&
    (m.audience === 'shared' || m.audience === 'server')
  );
}
