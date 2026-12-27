import type { ModelRepresentation } from '../representation';
import { validateModelRepresentation } from '../representation';
import { parseCatalog, sourceFor, type Catalog } from './catalog';
import type { Zone } from '../world';
import type { Entity } from '../scene';

/** Resolve the authoritative player appearance from the zone/RPG catalog. */
export function playerRepresentationForZone(zone: Zone): ModelRepresentation | null {
  try {
    const catalog = parseCatalog(sourceFor(zone));
    if (catalog.player.representation !== undefined) {
      return validateModelRepresentation(
        catalog.player.representation,
        'player representation',
      );
    }
    if (catalog.player.model) return { base: catalog.player.model };
    return null;
  } catch {
    return null;
  }
}

/** Resolve an NPC archetype's reusable representation by ID. */
export function npcRepresentationForCatalog(
  catalog: Catalog,
  archetypeId: string | undefined,
): ModelRepresentation | null {
  if (!archetypeId) return null;
  const raw = catalog.npcs[archetypeId]?.representation;
  if (raw === undefined) return null;
  return validateModelRepresentation(raw, `npc ${archetypeId} representation`);
}

/** Apply archetype representation defaults only where no entity visual was authored. */
export function applyNpcRepresentationDefaults(zone: Pick<Zone, 'entities'>, catalog: Catalog): void {
  for (const entity of zone.entities) applyNpcRepresentationDefault(entity, catalog);
}

export function applyNpcRepresentationDefault(entity: Entity, catalog: Catalog): void {
  if (!entity.npc || entity.representation !== undefined || entity.representationRef || entity.mesh) return;
  const representation = npcRepresentationForCatalog(catalog, entity.npc);
  if (!representation) return;
  entity.representation = representation;
  const pin = catalog.npcs[entity.npc]?.representationRef;
  if (pin) entity.representationRef = pin;
}
