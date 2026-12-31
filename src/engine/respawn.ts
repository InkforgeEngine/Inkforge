import type { Point } from './terrain';
import type { SceneData } from './scene';
import type { Zone } from './world';

type RespawnSettings = Zone['respawn'];

export type RespawnMarker = {
  id: string;
  spawn: string;
  pool?: string;
  x: number;
  y: number;
  z: number;
};

function clean(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Active authored spawn markers in scene order, with world-space positions. */
export function collectRespawnMarkers(scene: SceneData): RespawnMarker[] {
  const markers: RespawnMarker[] = [];
  for (const node of scene.nodes.values()) {
    if (!scene.enabled.has(node.id)) continue;
    const spawn = clean(node.spawn);
    if (!spawn) continue;
    const p = scene.position(node.id);
    const pool = clean(node.respawnPool);
    markers.push({
      id: node.id,
      spawn,
      ...(pool ? { pool } : {}),
      x: p.x,
      y: p.y,
      z: p.z,
    });
  }
  return markers;
}

/**
 * Select a spawn marker for the configured respawn pool.
 * Returns undefined when no respawn selection is configured or no marker matches,
 * leaving default/custom spawn handling to the caller.
 */
export function selectRespawnMarker(
  markers: readonly RespawnMarker[],
  settings: RespawnSettings | undefined,
  actorPosition?: Point,
  random: () => number = Math.random,
): RespawnMarker | undefined {
  if (!settings) return undefined;
  const pool = clean(settings.pool);
  const candidates = pool ? markers.filter((marker) => marker.pool === pool) : markers.slice();
  if (!candidates.length) return undefined;

  if (settings.mode === 'random') {
    const roll = random();
    const normalized = Number.isFinite(roll) ? Math.min(Math.max(roll, 0), 0.9999999999999999) : 0;
    return candidates[Math.floor(normalized * candidates.length)];
  }

  if (!actorPosition || !Number.isFinite(actorPosition.x) || !Number.isFinite(actorPosition.z)) {
    return undefined;
  }
  let best: RespawnMarker | undefined;
  let bestDistance = Infinity;
  for (const marker of candidates) {
    const dx = marker.x - actorPosition.x;
    const dz = marker.z - actorPosition.z;
    const distance = dx * dx + dz * dz;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = marker;
    }
  }
  return best;
}

/** Resolve the authoritative pool spawn for a zone actor, or undefined to fall back. */
export function resolveRespawnSpawn(
  zone: Zone,
  scene: SceneData,
  actorPosition?: Point,
  random: () => number = Math.random,
): Point | undefined {
  const settings = zone.respawn;
  if (!settings) return undefined;
  const marker = selectRespawnMarker(collectRespawnMarkers(scene), settings, actorPosition, random);
  return marker ? { x: marker.x, y: marker.y, z: marker.z } : undefined;
}
