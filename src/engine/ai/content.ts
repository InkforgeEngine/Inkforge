import { isCallbackModule } from '../callbackModule';
import { applyLibraries, type GameLibrary } from '../gameplay/library';
import { groups, parseCatalog, sourceFor } from '../gameplay/catalog';
import type { Zone } from '../world';
import {
  parseAiDefinitions,
  validateAiEntityFields,
  validateAiReferences,
  type AiReferenceEntity,
} from './definitions';
import type { AiAgentConfig } from './types';

export interface AiContentValidationOptions {
  /** Additional authored agent configs, e.g. RPG archetypes keyed by a diagnostic label. */
  agentConfigs?: Readonly<Record<string, AiAgentConfig>>;
  callbackModule?: (scriptId: string) => boolean;
}

function entityRef(entity: AiReferenceEntity): AiReferenceEntity {
  return {
    label: entity.label,
    ai: entity.ai,
    affordances: entity.affordances,
    affordanceProfile: entity.affordanceProfile,
  };
}

/**
 * Validate the effective AI content in a zone (with merged libraries) for authoritative use
 * or publication: structural checks first, then references within the resolved scope.
 */
export interface AiLibraryDependentZone {
  id: string;
  zone: Zone;
  /** All libraries currently referenced by the zone; the candidate replaces its previous entry. */
  libraries: readonly GameLibrary[];
}

/**
 * Validate a shared library revision against every dependent zone before publishing it.
 * An unsafe rename/removal must be rejected rather than making another zone invalid.
 */
export function validateLibraryChange(
  candidate: GameLibrary,
  dependents: readonly AiLibraryDependentZone[],
): void {
  if (!candidate.id) throw Error('Shared library id is required for validation');
  for (const dependent of dependents) {
    const libraries = dependent.libraries.filter((lib) => lib.id !== candidate.id);
    libraries.push(candidate);
    const effective = applyLibraries(dependent.zone, libraries);
    try {
      validateZoneAi(effective);
    } catch (error) {
      throw Error(
        `Library "${candidate.id}" update invalidates dependent Zone "${dependent.id}": ${(error as Error).message}`,
      );
    }
  }
}

export function validateZoneAi(zone: Zone, options: AiContentValidationOptions = {}): void {
  const definitions = zone.ai === undefined ? undefined : parseAiDefinitions(zone.ai, 'zone.ai');
  const agentConfigs: Record<string, AiAgentConfig> = { ...(options.agentConfigs ?? {}) };
  try {
    const catalog = parseCatalog(sourceFor(zone));
    for (const group of groups) {
      for (const [id, definition] of Object.entries(catalog[group])) {
        if (definition.ai) agentConfigs[`rpg.${group}.${id}`] = definition.ai;
      }
    }
  } catch {
    // RPG catalogs have their own validation path; consume archetype configs
    // for AI reference checks when the catalog is structurally readable.
  }
  zone.entities.forEach((entity, index) =>
    validateAiEntityFields(entity, `zone.entities[${entity.id ?? index}]`),
  );
  for (const [id, prefab] of Object.entries(zone.prefabs)) {
    prefab.nodes.forEach((node, index) =>
      validateAiEntityFields(node, `zone.prefabs.${id}.nodes[${node.id ?? index}]`),
    );
  }
  validateAiReferences(definitions, {
    entities: zone.entities.map((entity, index) =>
      entityRef({
        ...entity,
        label: entity.id || String(index),
      }),
    ),
    prefabs: Object.fromEntries(
      Object.entries(zone.prefabs).map(([id, prefab]) => [
        id,
        {
          nodes: prefab.nodes.map((node, index) => ({
            label: node.id || String(index),
            ai: node.ai,
            affordances: node.affordances,
            affordanceProfile: node.affordanceProfile,
          })),
        },
      ]),
    ),
    agentConfigs,
    callbackModule: options.callbackModule ?? ((scriptId) => isCallbackModule(zone, scriptId)),
  });
}
