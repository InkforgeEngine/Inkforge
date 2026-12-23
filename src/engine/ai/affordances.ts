import type { Entity, Prefab, PrefabOverride } from '../scene';
import type { Zone } from '../world';
import {
  ENGINE_AI_DEFINITIONS,
  type AffordanceChannelDefinition,
  type AffordanceProfileDefinition,
  type AiDefinitions,
  type ConsiderationUse,
} from './definitions';
import { effectiveZone, librariesFor, type GameLibrary } from '../gameplay/library';
import type { AffordanceValues } from './types';

export type AffordanceChannelInfo = {
  id: string;
  name: string;
  description?: string;
  source: string;
  libraryId?: string;
  builtin: boolean;
};

export type AffordanceProfileInfo = {
  id: string;
  name: string;
  description?: string;
  values: AffordanceValues;
  source: string;
  libraryId?: string;
};

export type ResolvedAffordances = {
  values: AffordanceValues;
  inherited: AffordanceValues;
  direct: AffordanceValues;
  profileId?: string;
  profile?: AffordanceProfileDefinition;
  errors: string[];
};

export type AiReferenceKind =
  | 'profile'
  | 'consideration'
  | 'action-consideration'
  | 'entity'
  | 'prefab'
  | 'prefab-override';

export type AiReferenceConsumer = {
  kind: AiReferenceKind;
  /** `local` or the owning library ID. */
  scope: string;
  label: string;
  definitionId?: string;
  entityId?: string;
  prefabId?: string;
  nodeId?: string;
  path?: string[];
  libraryId?: string;
};

function ownId(record: Record<string, unknown> | undefined, id: string) {
  return !!record && Object.hasOwn(record, id);
}

export function humanizeAffordanceId(id: string): string {
  const leaf = id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id;
  return leaf
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function isBuiltinChannel(id: string): boolean {
  return ownId(ENGINE_AI_DEFINITIONS.channels, id);
}

export function effectiveAuthoredAiDefinitions(zone: Zone): AiDefinitions {
  return effectiveZone(zone).ai ?? {};
}

function libraryScope(lib: GameLibrary): string {
  return lib.id ?? 'library';
}

/** Built-in channels plus effective authored channels, annotated with their owner. */
export function availableAffordanceChannels(zone: Zone): AffordanceChannelInfo[] {
  const result = new Map<string, AffordanceChannelInfo>();
  for (const [id, def] of Object.entries(ENGINE_AI_DEFINITIONS.channels ?? {})) {
    result.set(id, {
      id,
      name: def.name ?? humanizeAffordanceId(id),
      description: def.description,
      source: 'Built-in',
      builtin: true,
    });
  }
  const authored = effectiveAuthoredAiDefinitions(zone).channels ?? {};
  const localChannels = zone.ai?.channels;
  const libs = librariesFor(zone) ?? [];
  for (const [id, def] of Object.entries(authored)) {
    if (result.has(id)) continue;
    let source = 'This Zone';
    let libraryId: string | undefined;
    if (ownId(localChannels, id)) {
      source = 'This Zone';
    } else {
      for (let i = libs.length - 1; i >= 0; i--) {
        if (ownId(libs[i].ai?.channels, id)) {
          source = libs[i].name ?? libs[i].id ?? 'Shared library';
          libraryId = libs[i].id;
          break;
        }
      }
    }
    result.set(id, {
      id,
      name: def.name?.trim() || humanizeAffordanceId(id),
      description: def.description,
      source,
      libraryId,
      builtin: false,
    });
  }
  return [...result.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Effective reusable profiles, annotated with their owning scope. */
export function availableAffordanceProfiles(zone: Zone): AffordanceProfileInfo[] {
  const authored = effectiveAuthoredAiDefinitions(zone).profiles ?? {};
  const localProfiles = zone.ai?.profiles;
  const libs = librariesFor(zone) ?? [];
  const out: AffordanceProfileInfo[] = [];
  for (const [id, def] of Object.entries(authored)) {
    let source = 'This Zone';
    let libraryId: string | undefined;
    if (ownId(localProfiles, id)) {
      source = 'This Zone';
    } else {
      for (let i = libs.length - 1; i >= 0; i--) {
        if (ownId(libs[i].ai?.profiles, id)) {
          source = libs[i].name ?? libs[i].id ?? 'Shared library';
          libraryId = libs[i].id;
          break;
        }
      }
    }
    out.push({
      id,
      name: def.name?.trim() || humanizeAffordanceId(id),
      description: def.description,
      values: { ...(def.values ?? {}) },
      source,
      libraryId,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function normalizedValue(value: unknown, label: string, errors: string[]): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    errors.push(`${label}: expected a normalized number in 0..1`);
    return undefined;
  }
  return value;
}

export function resolveAffordanceProfile(
  zone: Zone,
  profileId: string | null | undefined,
  options: { strict?: boolean } = {},
): { profileId?: string; profile?: AffordanceProfileDefinition; values: AffordanceValues; errors: string[] } {
  const errors: string[] = [];
  if (profileId === undefined || profileId === null || profileId === '') {
    return { values: {}, errors };
  }
  const profile = effectiveAuthoredAiDefinitions(zone).profiles?.[profileId];
  if (!profile) {
    errors.push(`Unknown affordance profile "${profileId}"`);
    if (options.strict) throw Error(errors.join('; '));
    return { profileId, values: {}, errors };
  }
  const values: AffordanceValues = {};
  for (const [channel, raw] of Object.entries(profile.values ?? {})) {
    if (!effectiveChannelExists(zone, channel)) {
      errors.push(`Profile "${profileId}" references unknown affordance channel "${channel}"`);
    }
    const value = normalizedValue(raw, `profile "${profileId}" channel "${channel}"`, errors);
    if (value !== undefined) values[channel] = value;
  }
  if (options.strict && errors.length) throw Error(errors.join('; '));
  return { profileId, profile, values, errors };
}

function effectiveChannelExists(zone: Zone, id: string): boolean {
  return isBuiltinChannel(id) || ownId(effectiveAuthoredAiDefinitions(zone).channels, id);
}

/**
 * The single authoritative affordance resolution path for runtime and authoring UI.
 * Profile values form the inherited layer and direct entity values override them per channel.
 * Explicit zero and other normalized values are preserved via own-property lookup.
 */
export function resolveEntityAffordances(
  zone: Zone,
  entity: Pick<Entity, 'affordanceProfile' | 'affordances'>,
  options: { strict?: boolean } = {},
): ResolvedAffordances {
  const errors: string[] = [];
  const profileId =
    typeof entity.affordanceProfile === 'string' && entity.affordanceProfile
      ? entity.affordanceProfile
      : undefined;
  const profileResult = resolveAffordanceProfile(zone, profileId, { strict: false });
  errors.push(...profileResult.errors);
  const direct: AffordanceValues = {};
  for (const [channel, raw] of Object.entries(entity.affordances ?? {})) {
    if (!effectiveChannelExists(zone, channel)) {
      errors.push(`Entity references unknown affordance channel "${channel}"`);
    }
    const value = normalizedValue(raw, `entity affordance channel "${channel}"`, errors);
    if (value !== undefined) direct[channel] = value;
  }
  if (options.strict && errors.length) throw Error(errors.join('; '));
  return {
    values: { ...profileResult.values, ...direct },
    inherited: { ...profileResult.values },
    direct,
    profileId,
    profile: profileResult.profile,
    errors,
  };
}

export function summarizeAffordanceValues(
  values: AffordanceValues | undefined,
  channels: readonly AffordanceChannelInfo[] = [],
): string {
  const entries = Object.entries(values ?? {});
  if (!entries.length) return 'No channel values';
  const names = new Map(channels.map((channel) => [channel.id, channel.name]));
  return entries
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, value]) => `${names.get(id) ?? humanizeAffordanceId(id)} ${Number(value.toFixed(3))}`)
    .join(' · ');
}

function scanAiConsumerRefs(
  defs: AiDefinitions | undefined,
  scope: string,
  libraryId: string | undefined,
  channelId: string,
  out: AiReferenceConsumer[],
) {
  if (!defs) return;
  for (const [id, profile] of Object.entries(defs.profiles ?? {})) {
    if (ownId(profile.values, channelId)) {
      out.push({
        kind: 'profile',
        scope,
        libraryId,
        label: `Profile ${profile.name?.trim() || id} (${id})`,
        definitionId: id,
      });
    }
  }
  for (const [id, consideration] of Object.entries(defs.considerations ?? {})) {
    if (consideration.terms.some((term) => term.input.source === 'affordance' && term.input.channel === channelId)) {
      out.push({
        kind: 'consideration',
        scope,
        libraryId,
        label: `Consideration ${consideration.name?.trim() || id} (${id})`,
        definitionId: id,
      });
    }
  }
  for (const [actionId, action] of Object.entries(defs.actions ?? {})) {
    let hit = false;
    for (const use of action.scoring.considerations) {
      if ('terms' in use && termsReferenceChannel(use.terms, channelId)) hit = true;
    }
    if (hit) {
      out.push({
        kind: 'action-consideration',
        scope,
        libraryId,
        label: `Action ${action.name?.trim() || actionId} consideration (${actionId})`,
        definitionId: actionId,
      });
    }
  }
}

function termsReferenceChannel(terms: readonly { input: { source: string; channel?: string } }[], channelId: string) {
  return terms.some((term) => term.input.source === 'affordance' && term.input.channel === channelId);
}

function scanPrefabRefs(
  prefabs: Record<string, Prefab> | undefined,
  scope: string,
  libraryId: string | undefined,
  channelId: string | undefined,
  profileId: string | undefined,
  out: AiReferenceConsumer[],
) {
  for (const [prefabId, prefab] of Object.entries(prefabs ?? {})) {
    for (const node of prefab.nodes ?? []) {
      if (channelId && ownId(node.affordances, channelId)) {
        out.push({
          kind: 'prefab',
          scope,
          libraryId,
          prefabId,
          nodeId: node.id,
          label: `Prefab ${prefab.name || prefabId} · ${node.name}`,
        });
      }
      if (profileId && node.affordanceProfile === profileId) {
        out.push({
          kind: 'prefab',
          scope,
          libraryId,
          prefabId,
          nodeId: node.id,
          label: `Prefab ${prefab.name || prefabId} · ${node.name}`,
        });
      }
    }
  }
}

function scanEntityPrefabOverrideRefs(
  entity: Entity,
  channelId: string | undefined,
  profileId: string | undefined,
  out: AiReferenceConsumer[],
) {
  for (const entry of entity.prefabOverrides ?? []) {
    if (channelId && entry.path[0] === 'affordances' && entry.path[1] === channelId) {
      out.push({
        kind: 'prefab-override',
        scope: 'local',
        entityId: entity.id,
        path: [...entry.path],
        label: `Instance override ${entity.name} · ${entry.path.join('.')}`,
      });
    }
    if (
      profileId &&
      entry.path.length === 1 &&
      entry.path[0] === 'affordanceProfile' &&
      !entry.remove &&
      entry.value === profileId
    ) {
      out.push({
        kind: 'prefab-override',
        scope: 'local',
        entityId: entity.id,
        path: [...entry.path],
        label: `Instance override ${entity.name} · affordanceProfile`,
      });
    }
  }
}

export function findChannelReferences(zone: Zone, channelId: string): AiReferenceConsumer[] {
  const out: AiReferenceConsumer[] = [];
  scanAiConsumerRefs(zone.ai, 'local', undefined, channelId, out);
  for (const lib of librariesFor(zone) ?? []) {
    scanAiConsumerRefs(lib.ai, libraryScope(lib), lib.id, channelId, out);
  }
  for (const entity of zone.entities) {
    if (ownId(entity.affordances, channelId)) {
      out.push({
        kind: 'entity',
        scope: 'local',
        entityId: entity.id,
        label: `Entity ${entity.name}`,
      });
    }
    scanEntityPrefabOverrideRefs(entity, channelId, undefined, out);
  }
  scanPrefabRefs(zone.prefabs, 'local', undefined, channelId, undefined, out);
  for (const lib of librariesFor(zone) ?? []) {
    scanPrefabRefs(lib.prefabs, libraryScope(lib), lib.id, channelId, undefined, out);
  }
  return out;
}

export function findProfileReferences(zone: Zone, profileId: string): AiReferenceConsumer[] {
  const out: AiReferenceConsumer[] = [];
  for (const entity of zone.entities) {
    if (entity.affordanceProfile === profileId) {
      out.push({
        kind: 'entity',
        scope: 'local',
        entityId: entity.id,
        label: `Entity ${entity.name}`,
      });
    }
    scanEntityPrefabOverrideRefs(entity, undefined, profileId, out);
  }
  scanPrefabRefs(zone.prefabs, 'local', undefined, undefined, profileId, out);
  for (const lib of librariesFor(zone) ?? []) {
    scanPrefabRefs(lib.prefabs, libraryScope(lib), lib.id, undefined, profileId, out);
  }
  return out;
}

export function referencesOutsideScope(
  references: readonly AiReferenceConsumer[],
  ownerScope: string,
): AiReferenceConsumer[] {
  return references.filter((ref) => ref.scope !== ownerScope);
}

export function renameChannelValueMap(
  values: AffordanceValues,
  oldId: string,
  newId: string,
): AffordanceValues {
  if (!Object.hasOwn(values, oldId)) return values;
  const out: AffordanceValues = {};
  for (const [key, value] of Object.entries(values)) {
    const target = key === oldId ? newId : key;
    if (target === '__proto__' || target === 'prototype' || target === 'constructor') {
      throw Error('Invalid affordance channel ID');
    }
    out[target] = value;
  }
  return out;
}

export function renameChannelInOverrides(
  overrides: PrefabOverride[] | undefined,
  oldId: string,
  newId: string,
): PrefabOverride[] | undefined {
  if (!overrides) return overrides;
  let changed = false;
  const next = overrides.map((entry) => {
    if (entry.path[0] !== 'affordances' || entry.path[1] !== oldId) return entry;
    changed = true;
    return { ...entry, path: ['affordances', newId, ...entry.path.slice(2)] };
  });
  return changed ? next : overrides;
}

export function renameChannelInEntity(entity: Entity, oldId: string, newId: string): Entity {
  const nextAffordances = entity.affordances
    ? renameChannelValueMap(entity.affordances, oldId, newId)
    : entity.affordances;
  const nextOverrides = renameChannelInOverrides(entity.prefabOverrides, oldId, newId);
  if (nextAffordances === entity.affordances && nextOverrides === entity.prefabOverrides) return entity;
  const next = { ...entity };
  if (nextAffordances === undefined) delete next.affordances;
  else next.affordances = nextAffordances;
  if (nextOverrides === undefined) delete next.prefabOverrides;
  else next.prefabOverrides = nextOverrides;
  return next;
}

export function renameChannelInPrefab(prefab: Prefab, oldId: string, newId: string): Prefab {
  let changed = false;
  const nodes = prefab.nodes.map((node) => {
    if (!node.affordances || !Object.hasOwn(node.affordances, oldId)) return node;
    changed = true;
    return { ...node, affordances: renameChannelValueMap(node.affordances, oldId, newId) };
  });
  return changed ? { ...prefab, nodes } : prefab;
}

export function renameProfileInEntity(entity: Entity, oldId: string, newId: string): Entity {
  let changed = false;
  let profile = entity.affordanceProfile;
  if (profile === oldId) {
    profile = newId;
    changed = true;
  }
  let overrides = entity.prefabOverrides;
  if (overrides?.some((entry) => entry.path.length === 1 && entry.path[0] === 'affordanceProfile' && !entry.remove && entry.value === oldId)) {
    overrides = overrides.map((entry) =>
      entry.path.length === 1 &&
      entry.path[0] === 'affordanceProfile' &&
      !entry.remove &&
      entry.value === oldId
        ? { ...entry, value: newId }
        : entry,
    );
    changed = true;
  }
  if (!changed) return entity;
  const next = { ...entity };
  if (profile === undefined) delete next.affordanceProfile;
  else if (profile === null) next.affordanceProfile = null;
  else next.affordanceProfile = profile;
  if (overrides !== undefined) next.prefabOverrides = overrides;
  return next;
}

export function renameProfileInPrefab(prefab: Prefab, oldId: string, newId: string): Prefab {
  let changed = false;
  const nodes = prefab.nodes.map((node) => {
    if (node.affordanceProfile !== oldId) return node;
    changed = true;
    return { ...node, affordanceProfile: newId };
  });
  return changed ? { ...prefab, nodes } : prefab;
}

export function removeChannelFromEntity(entity: Entity, channelId: string): Entity {
  let changed = false;
  let affordances = entity.affordances;
  if (affordances && Object.hasOwn(affordances, channelId)) {
    const { [channelId]: _removed, ...rest } = affordances;
    affordances = Object.keys(rest).length ? rest : undefined;
    changed = true;
  }
  let overrides = entity.prefabOverrides;
  if (overrides?.some((entry) => entry.path[0] === 'affordances' && entry.path[1] === channelId)) {
    overrides = overrides.filter(
      (entry) => !(entry.path[0] === 'affordances' && entry.path[1] === channelId),
    );
    changed = true;
  }
  if (!changed) return entity;
  const next = { ...entity };
  if (affordances === undefined) delete next.affordances;
  else next.affordances = affordances;
  if (overrides === undefined) delete next.prefabOverrides;
  else next.prefabOverrides = overrides;
  return next;
}

export function removeChannelFromPrefab(prefab: Prefab, channelId: string): Prefab {
  let changed = false;
  const nodes = prefab.nodes.map((node) => {
    if (!node.affordances || !Object.hasOwn(node.affordances, channelId)) return node;
    changed = true;
    const { [channelId]: _removed, ...rest } = node.affordances;
    const next = { ...node };
    if (Object.keys(rest).length) next.affordances = rest;
    else delete next.affordances;
    return next;
  });
  return changed ? { ...prefab, nodes } : prefab;
}

export function removeProfileFromEntity(entity: Entity, profileId: string): Entity {
  let changed = false;
  let profile = entity.affordanceProfile;
  if (profile === profileId) {
    profile = undefined;
    changed = true;
  }
  let overrides = entity.prefabOverrides;
  if (
    overrides?.some(
      (entry) =>
        entry.path.length === 1 &&
        entry.path[0] === 'affordanceProfile' &&
        !entry.remove &&
        entry.value === profileId,
    )
  ) {
    overrides = overrides.filter(
      (entry) =>
        !(
          entry.path.length === 1 &&
          entry.path[0] === 'affordanceProfile' &&
          !entry.remove &&
          entry.value === profileId
        ),
    );
    changed = true;
  }
  if (!changed) return entity;
  const next = { ...entity };
  if (profile === undefined) delete next.affordanceProfile;
  else next.affordanceProfile = profile;
  if (overrides === undefined) delete next.prefabOverrides;
  else next.prefabOverrides = overrides;
  return next;
}

export function removeProfileFromPrefab(prefab: Prefab, profileId: string): Prefab {
  let changed = false;
  const nodes = prefab.nodes.map((node) => {
    if (node.affordanceProfile !== profileId) return node;
    changed = true;
    const next = { ...node };
    delete next.affordanceProfile;
    return next;
  });
  return changed ? { ...prefab, nodes } : prefab;
}

export function renameChannelInAiDefinitions(
  ai: AiDefinitions | undefined,
  oldId: string,
  newId: string,
): AiDefinitions | undefined {
  if (!ai) return ai;
  const next = structuredClone(ai);
  if (next.channels && Object.hasOwn(next.channels, oldId)) {
    const channels: Record<string, AffordanceChannelDefinition> = {};
    for (const [id, def] of Object.entries(next.channels)) {
      if (id === '__proto__' || id === 'prototype' || id === 'constructor') continue;
      channels[id === oldId ? newId : id] = def;
    }
    next.channels = channels;
  }
  for (const profile of Object.values(next.profiles ?? {})) {
    profile.values = renameChannelValueMap(profile.values, oldId, newId);
  }
  for (const consideration of Object.values(next.considerations ?? {})) {
    for (const term of consideration.terms) {
      if (term.input.source === 'affordance' && term.input.channel === oldId) {
        term.input = { ...term.input, channel: newId };
      }
    }
  }
  for (const action of Object.values(next.actions ?? {})) {
    renameChannelInConsiderationUses(action.scoring.considerations, oldId, newId);
  }
  return next;
}

function renameChannelInConsiderationUses(
  uses: ConsiderationUse[],
  oldId: string,
  newId: string,
) {
  for (const use of uses) {
    if (!('terms' in use)) continue;
    for (const term of use.terms) {
      if (term.input.source === 'affordance' && term.input.channel === oldId) {
        term.input = { ...term.input, channel: newId };
      }
    }
  }
}

export function renameProfileInAiDefinitions(
  ai: AiDefinitions | undefined,
  oldId: string,
  newId: string,
): AiDefinitions | undefined {
  if (!ai?.profiles || !Object.hasOwn(ai.profiles, oldId)) return ai;
  const next = structuredClone(ai);
  const profiles: Record<string, AffordanceProfileDefinition> = {};
  for (const [id, def] of Object.entries(next.profiles ?? {})) {
    if (id === '__proto__' || id === 'prototype' || id === 'constructor') continue;
    profiles[id === oldId ? newId : id] = def;
  }
  next.profiles = profiles;
  return next;
}

export function removeChannelFromAiDefinitions(
  ai: AiDefinitions | undefined,
  channelId: string,
): AiDefinitions | undefined {
  if (!ai) return ai;
  const next = structuredClone(ai);
  if (next.channels && Object.hasOwn(next.channels, channelId)) {
    delete next.channels[channelId];
  }
  for (const profile of Object.values(next.profiles ?? {})) {
    if (profile.values && Object.hasOwn(profile.values, channelId)) {
      delete profile.values[channelId];
    }
  }
  return next;
}

export function removeProfileFromAiDefinitions(
  ai: AiDefinitions | undefined,
  profileId: string,
): AiDefinitions | undefined {
  if (!ai?.profiles || !Object.hasOwn(ai.profiles, profileId)) return ai;
  const next = structuredClone(ai);
  delete next.profiles![profileId];
  return next;
}
