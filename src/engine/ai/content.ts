import { isCallbackModule } from '../callbackModule';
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
export function validateZoneAi(zone: Zone, options: AiContentValidationOptions = {}): void {
  const definitions = zone.ai === undefined ? undefined : parseAiDefinitions(zone.ai, 'zone.ai');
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
    agentConfigs: options.agentConfigs,
    callbackModule: options.callbackModule ?? ((scriptId) => isCallbackModule(zone, scriptId)),
  });
}
