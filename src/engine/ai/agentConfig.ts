import type { Entity } from '../scene';
import type { Zone } from '../world';
import {
  effectiveAiDefinitions,
  type ActionDefinition,
  type BehaviourDefinition,
  type BehaviourActionBinding,
  type PersonalityProfileDefinition,
} from './definitions';
import type { AiAgentConfig, NpcTraitBiases, NpcTraits } from './types';

export const AI_ENGINE_DEFAULTS: Required<
  Pick<
    AiAgentConfig,
    | 'enabled'
    | 'role'
    | 'dialogueRole'
    | 'sightRadius'
    | 'hearingRadius'
    | 'moveSpeed'
    | 'movementProfile'
    | 'decisionCooldown'
    | 'softmaxTemperature'
    | 'conspicuous'
    | 'useBuiltInLocomotion'
  >
> & { behaviour: string | null; personality: string | null; variation: number } = {
  enabled: false,
  behaviour: 'Default',
  personality: null,
  role: 'scout',
  dialogueRole: 'any',
  sightRadius: 18,
  hearingRadius: 28,
  moveSpeed: 3.6,
  movementProfile: 'human',
  decisionCooldown: 1.6,
  softmaxTemperature: 13,
  conspicuous: false,
  useBuiltInLocomotion: true,
  variation: 1,
};

export interface ResolvedAiAgentConfig {
  config: AiAgentConfig & {
    enabled: boolean;
    behaviour: string | null;
    personality: string | null;
    role: string;
    dialogueRole: string;
    sightRadius: number;
    hearingRadius: number;
    moveSpeed: number;
    movementProfile: string;
    decisionCooldown: number;
    softmaxTemperature: number;
    conspicuous: boolean;
    useBuiltInLocomotion: boolean;
    traitBiases: NpcTraitBiases;
    variation: number;
  };
  behaviourDefinition?: BehaviourDefinition;
  personalityDefinition?: PersonalityProfileDefinition;
  actionBindings: BehaviourActionBinding[];
  situations: string[];
}

type AnyConfig = Partial<AiAgentConfig>;

function own<T extends object>(obj: T | undefined, key: keyof T): boolean {
  return !!obj && Object.hasOwn(obj, key) && obj[key] !== undefined;
}

function highestField<K extends keyof AiAgentConfig>(
  key: K,
  layers: { label: string; value: AnyConfig | undefined }[],
  fallback: AiAgentConfig[K],
): AiAgentConfig[K] {
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i].value;
    if (own(layer, key)) {
      const value = layer![key];
      // Null is meaningful only for references; scalar null falls back to engine default.
      if (value === null) {
        // Reference fields accept explicit null as a clear signal.
        if (key === 'behaviour' || key === 'personality') return null as unknown as AiAgentConfig[K];
        continue;
      }
      return value as AiAgentConfig[K];
    }
  }
  return fallback;
}

function mergeTraitBiases(layers: AnyConfig[]): NpcTraitBiases {
  const out: NpcTraitBiases = {};
  for (const layer of layers) {
    if (!layer.traitBiases) continue;
    for (const [key, value] of Object.entries(layer.traitBiases)) {
      if ((key === 'greed' || key === 'curiosity' || key === 'industrious' || key === 'courage' || key === 'patience' || key === 'teamwork') && typeof value === 'number' && Number.isFinite(value)) {
        out[key] = value;
      }
    }
  }
  return out;
}

/**
 * Resolve engine defaults -> behaviour package defaults -> RPG archetype -> entity config
 * -> explicit runtime override. References distinguish absent (inherit) from null (clear).
 */
export function resolveAgentConfiguration(
  entity: Entity,
  zone: Zone,
  archetypeConfig?: AiAgentConfig,
  override?: Partial<AiAgentConfig>,
): ResolvedAiAgentConfig {
  const definitions = effectiveAiDefinitions(zone.ai);
  const entityConfig = entity.ai;
  // 1. Resolve the behaviour reference first so its operational defaults can form layer 2.
  const behaviourLayers: { label: string; value: AnyConfig | undefined }[] = [
    { label: 'defaults', value: { behaviour: AI_ENGINE_DEFAULTS.behaviour } },
    { label: 'archetype', value: archetypeConfig },
    { label: 'entity', value: entityConfig },
    { label: 'runtime', value: override },
  ];
  let behaviourRef = highestField('behaviour', behaviourLayers, AI_ENGINE_DEFAULTS.behaviour);
  if (behaviourRef === null) {
    // Explicit null clear must not be silently replaced by the engine default.
  }
  const behaviourDefinition =
    typeof behaviourRef === 'string' && behaviourRef
      ? definitions.behaviours?.[behaviourRef]
      : undefined;
  const behaviourDefaults = behaviourDefinition?.defaults;

  // 2. Full layer stack with selected behaviour defaults below archetype/entity/runtime.
  const layers: { label: string; value: AnyConfig | undefined }[] = [
    { label: 'defaults', value: behaviourDefaults },
    { label: 'archetype', value: archetypeConfig },
    { label: 'entity', value: entityConfig },
    { label: 'runtime', value: override },
  ];
  const scalar = <K extends keyof AiAgentConfig>(key: K): AiAgentConfig[K] =>
    highestField(
      key,
      layers,
      // Engine defaults cover every runtime-consumed scalar; absent fields are undefined.
      AI_ENGINE_DEFAULTS[key as keyof typeof AI_ENGINE_DEFAULTS] as AiAgentConfig[K],
    );

  // Personality reference: defaults -> behaviour.defaultPersonality -> archetype -> entity -> runtime.
  const personalityLayers: { label: string; value: AnyConfig | undefined }[] = [
    { label: 'defaults', value: { personality: AI_ENGINE_DEFAULTS.personality } },
    {
      label: 'behaviour',
      value: behaviourDefinition?.defaultPersonality !== undefined
        ? { personality: behaviourDefinition.defaultPersonality }
        : undefined,
    },
    { label: 'archetype', value: archetypeConfig },
    { label: 'entity', value: entityConfig },
    { label: 'runtime', value: override },
  ];
  const personalityRef = highestField('personality', personalityLayers, AI_ENGINE_DEFAULTS.personality);
  const personalityDefinition =
    typeof personalityRef === 'string' && personalityRef
      ? definitions.personalities?.[personalityRef]
      : undefined;

  // Trait biases: personality profile -> archetype -> entity -> runtime.
  const traitBiases = mergeTraitBiases([
    personalityDefinition?.traitBiases ? { traitBiases: personalityDefinition.traitBiases } : {},
    archetypeConfig ?? {},
    entityConfig ?? {},
    override ?? {},
  ]);
  const variationValue = highestField(
    'variation',
    [
      { label: 'personality', value: personalityDefinition?.variation !== undefined ? { variation: personalityDefinition.variation } : undefined },
      { label: 'archetype', value: archetypeConfig },
      { label: 'entity', value: entityConfig },
      { label: 'runtime', value: override },
    ],
    AI_ENGINE_DEFAULTS.variation,
  );

  const config = {
    enabled: scalar('enabled') === true,
    behaviour: behaviourRef ?? null,
    personality: personalityRef ?? null,
    role: scalar('role') ?? AI_ENGINE_DEFAULTS.role,
    dialogueRole: scalar('dialogueRole') ?? AI_ENGINE_DEFAULTS.dialogueRole,
    sightRadius: scalar('sightRadius') ?? AI_ENGINE_DEFAULTS.sightRadius,
    hearingRadius: scalar('hearingRadius') ?? AI_ENGINE_DEFAULTS.hearingRadius,
    moveSpeed: scalar('moveSpeed') ?? AI_ENGINE_DEFAULTS.moveSpeed,
    movementProfile: scalar('movementProfile') ?? AI_ENGINE_DEFAULTS.movementProfile,
    decisionCooldown: scalar('decisionCooldown') ?? AI_ENGINE_DEFAULTS.decisionCooldown,
    softmaxTemperature: scalar('softmaxTemperature') ?? AI_ENGINE_DEFAULTS.softmaxTemperature,
    conspicuous: scalar('conspicuous') === true,
    useBuiltInLocomotion: scalar('useBuiltInLocomotion') !== false,
    socialId: scalar('socialId'),
    traitBiases,
    variation: variationValue ?? 1,
  } satisfies ResolvedAiAgentConfig['config'];

  const actionBindings = (behaviourDefinition?.actions ?? []).filter(
    (binding) => (binding.weight ?? 1) > 0,
  );
  return {
    config,
    behaviourDefinition,
    personalityDefinition,
    actionBindings,
    situations: behaviourDefinition?.situations ?? [],
  };
}

export function agentActionDefinition(
  definitions: ReturnType<typeof effectiveAiDefinitions>,
  actionId: string,
): ActionDefinition | undefined {
  return definitions.actions?.[actionId];
}

export function personalityForTraits(traits: NpcTraits): NpcTraits {
  // Defensive finite clamp at the runtime boundary.
  return {
    greed: Number.isFinite(traits.greed) ? traits.greed : 48,
    curiosity: Number.isFinite(traits.curiosity) ? traits.curiosity : 48,
    industrious: Number.isFinite(traits.industrious) ? traits.industrious : 48,
    courage: Number.isFinite(traits.courage) ? traits.courage : 48,
    patience: Number.isFinite(traits.patience) ? traits.patience : 48,
    teamwork: Number.isFinite(traits.teamwork) ? traits.teamwork : 48,
  };
}
