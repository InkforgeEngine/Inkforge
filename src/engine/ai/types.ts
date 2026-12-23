/** Six-axis procedural personality profile (0-100) driving emotion appraisal, utility scoring, and dialogue tone. */
export interface NpcTraits {
  greed: number;
  curiosity: number;
  industrious: number;
  courage: number;
  patience: number;
  teamwork: number;
}

export type NpcTraitBiases = Partial<NpcTraits>;

/** Sparse semantic affordance values keyed by authored or built-in channel ID (normalized 0..1). */
export type AffordanceValues = Record<string, number>;

/** Entity-neutral authored AI configuration. Missing fields inherit; null references clear lower layers. */
export interface AiAgentConfig {
  enabled?: boolean;
  behaviour?: string | null;
  personality?: string | null;
  role?: string;
  dialogueRole?: string;
  socialId?: string;
  sightRadius?: number;
  hearingRadius?: number;
  moveSpeed?: number;
  movementProfile?: string;
  decisionCooldown?: number;
  softmaxTemperature?: number;
  conspicuous?: boolean;
  useBuiltInLocomotion?: boolean;
  traitBiases?: NpcTraitBiases;
  /** Multiplier on procedural trait-roll spread; 0 deterministic, 1 default. */
  variation?: number;
}

export interface EmotionState {
  stress: number;
  excitement: number;
  frustration: number;
  boredom: number;
}

export interface EmotionDeltaSpec {
  stress?: number;
  excitement?: number;
  frustration?: number;
  boredom?: number;
}

export interface SituationAppraisalSpec {
  enter?: EmotionDeltaSpec;
  tick?: EmotionDeltaSpec;
}

export type AiConditionOperator = '==' | '!=' | '~=' | '>' | '>=' | '<' | '<=' | 'exists';

export interface AiConditionSpec {
  all?: AiConditionSpec[];
  any?: AiConditionSpec[];
  not?: AiConditionSpec;
  fact?: string;
  op?: AiConditionOperator;
  value?: unknown;
  tag?: string;
}

export interface SituationDefinition {
  id: string;
  name?: string;
  priority?: number;
  minDuration?: number;
  cooldown?: number;
  when?: AiConditionSpec;
  exit?: AiConditionSpec;
  appraisal?: SituationAppraisalSpec;
}

export interface DialogueLineDefinition {
  key?: string;
  text: string;
  weight?: number;
  tone?: string;
  condition?: AiConditionSpec;
}

export interface DialoguePoolDefinition {
  id: string;
  triggers: string[];
  role?: string;
  priority?: number;
  weight?: number;
  cooldown?: number;
  speakerCooldown?: number;
  condition?: AiConditionSpec;
  lines: DialogueLineDefinition[];
}

export type NpcTaskKind =
  | 'Idle'
  | 'Wander'
  | 'ApproachEntity'
  | 'InteractEntity'
  | 'InvestigateStimulus'
  | 'FleeDanger'
  | 'Socialize';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface UtilityActionCandidate {
  task: NpcTaskKind;
  label: string;
  score: number;
  targetEntityId?: string;
  targetCoord?: Vec3;
  durationSec?: number;
  reasonTags?: string[];
}

export interface Stimulus {
  id: number;
  at: number;
  kind: string;
  tags: string[];
  worldPos?: Vec3;
  radius: number;
  loud: boolean;
  intensity: number;
  actorId?: string;
  targetId?: string;
  entityId?: string;
  situationId?: string;
  itemId?: string;
}

export interface NpcDialogueSpokenEvent {
  speakerEntityId: string;
  speakerName: string;
  poolId: string;
  lineKey: string;
  tone: string;
  text: string;
  at: number;
}

export interface EntityMemoryEntry {
  entityId: string;
  prefabId?: string;
  lastPosition: Vec3;
  lastSeenAt: number;
  uses: number;
  witnessed: number;
  isAlive: boolean;
}

export interface EpisodicMemoryEntry {
  at: number;
  kind: string;
  salience: number;
  entityId?: string;
  position?: Vec3;
  tags: string[];
}

export interface AcquaintanceEntry {
  entityId: string;
  displayName: string;
  firstMetAt: number;
  lastSeenAt: number;
  familiarity: number;
  trust: number;
  sharedEvents: number;
}

export interface NpcMindSnapshot {
  version: number;
  emotion: EmotionState;
  entities: EntityMemoryEntry[];
  memories: EpisodicMemoryEntry[];
  acquaintances: AcquaintanceEntry[];
  situationCooldowns: Record<string, number>;
  recentLineIds: string[];
}

export interface SavedNpcState {
  spec: AiAgentConfig;
  traits: NpcTraits;
  hpRatio: number;
  mind: NpcMindSnapshot;
}
