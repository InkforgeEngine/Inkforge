import type { Entity, Prefab } from '../engine/scene';
import type { Zone } from '../engine/world';
import type { Session } from '../engine/session';
import { effectiveZone, librariesFor, rememberLibraries, type GameLibrary } from '../engine/gameplay/library';
import { validateZoneAi } from '../engine/ai/content';
import {
  ENGINE_AI_DEFINITIONS,
  parseAiDefinitions,
  type AffordanceChannelDefinition,
  type AffordanceProfileDefinition,
  type AiDefinitions,
} from '../engine/ai/definitions';
import {
  findChannelReferences,
  findProfileReferences,
  isBuiltinChannel,
  referencesOutsideScope,
  removeChannelFromAiDefinitions,
  removeChannelFromEntity,
  removeChannelFromPrefab,
  removeProfileFromAiDefinitions,
  removeProfileFromEntity,
  removeProfileFromPrefab,
  renameChannelInAiDefinitions,
  renameChannelInEntity,
  renameChannelInPrefab,
  renameProfileInAiDefinitions,
  renameProfileInEntity,
  renameProfileInPrefab,
  type AiReferenceConsumer,
} from '../engine/ai/affordances';
import type { SaveLibraryOutcome } from './sharedLibraryClient';

export type AiScope = 'local' | string;

export class AiReferenceError extends Error {
  constructor(
    message: string,
    readonly references: AiReferenceConsumer[],
  ) {
    super(message);
  }
}

export type AiScopeSaveResult = {
  ai?: AiDefinitions;
  library?: GameLibrary;
  outcome?: SaveLibraryOutcome;
};

export type AiMutationResult = AiScopeSaveResult & {
  changed: boolean;
};

const RECORD_ID = /^[a-zA-Z0-9_-]{1,80}$/;

function assertRecordId(id: string, kind: 'channel' | 'profile') {
  const clean = id.trim();
  if (!RECORD_ID.test(clean)) {
    throw Error('ID must be 1–80 letters, numbers, underscores, or hyphens.');
  }
  if (kind === 'channel' && Object.hasOwn(ENGINE_AI_DEFINITIONS.channels ?? {}, clean)) {
    throw Error(`"${clean}" is a reserved built-in affordance channel.`);
  }
  return clean;
}

function normalizeAi(ai: AiDefinitions | undefined): AiDefinitions | undefined {
  if (!ai) return undefined;
  const copy = structuredClone(ai);
  for (const key of Object.keys(copy) as (keyof AiDefinitions)[]) {
    const value = copy[key] as Record<string, unknown> | undefined;
    if (value && !Object.keys(value).length) delete copy[key];
  }
  return Object.keys(copy).length ? copy : undefined;
}

function json(value: unknown) {
  return JSON.stringify(value ?? null);
}

function validateLocalCandidate(s: Session, patch: Partial<Zone>) {
  const candidate: Zone = { ...s.zone, ...patch };
  const libs = librariesFor(s.zone);
  if (libs) rememberLibraries(candidate, libs);
  validateZoneAi(effectiveZone(candidate));
}

function validateLibraryCandidate(s: Session, updated: GameLibrary) {
  const libs = (librariesFor(s.zone) ?? []).slice();
  const index = libs.findIndex((lib) => lib.id === updated.id);
  if (index >= 0) libs[index] = updated;
  else libs.push(updated);
  const candidate: Zone = { ...s.zone };
  rememberLibraries(candidate, libs);
  validateZoneAi(effectiveZone(candidate));
}

export async function currentLibrary(s: Session, scope: string, provided?: GameLibrary): Promise<GameLibrary> {
  if (provided?.id === scope) return structuredClone(provided);
  const existing = (librariesFor(s.zone) ?? []).find((lib) => lib.id === scope);
  if (existing) return structuredClone(existing);
  throw Error(`Shared library "${scope}" is not loaded in this zone.`);
}

function stampedLibrary(scope: string, library: GameLibrary, ai: AiDefinitions | undefined): GameLibrary {
  const next: GameLibrary = { ...library, version: 1, id: scope };
  if (ai) next.ai = ai;
  else delete next.ai;
  return next;
}

function rememberUpdatedLibrary(s: Session, updated: GameLibrary) {
  const libs = (librariesFor(s.zone) ?? []).slice();
  const index = libs.findIndex((lib) => lib.id === updated.id);
  if (index >= 0) libs[index] = updated;
  else if (updated.id) libs.push(updated);
  rememberLibraries(s.zone, libs);
}

export async function persistLibraryContent(
  s: Session,
  updated: GameLibrary,
): Promise<SaveLibraryOutcome | undefined> {
  if (!updated.id) throw Error('Shared library id is required.');
  validateLibraryCandidate(s, updated);
  const outcome = await s.persistSharedLibraryResource(updated.id, updated);
  rememberUpdatedLibrary(s, updated);
  return outcome;
}

/**
 * Save AI definitions to the selected owning resource. Local edits use Session history;
 * shared edits use the existing library resource/revision persistence path.
 */
export async function saveAiDefinitionsInScope(
  s: Session,
  scope: AiScope,
  nextAi: AiDefinitions | undefined,
  library?: GameLibrary,
): Promise<AiScopeSaveResult> {
  const normalized = normalizeAi(nextAi);
  if (normalized) parseAiDefinitions(normalized, scope === 'local' ? 'zone.ai' : `${scope}.ai`);
  if (scope === 'local') {
    validateLocalCandidate(s, { ai: normalized });
    if (json(s.zone.ai ?? {}) !== json(normalized ?? {})) {
      s.change('ai', normalized, 'editor.scripts');
    }
    return { ai: normalized };
  }
  const base = await currentLibrary(s, scope, library);
  const updated = stampedLibrary(scope, base, normalized);
  validateLibraryCandidate(s, updated);
  const outcome = await s.persistSharedLibraryResource(scope, updated);
  rememberUpdatedLibrary(s, updated);
  return { ai: normalized, library: updated, outcome };
}

async function mutateScopeAi(
  s: Session,
  scope: AiScope,
  library: GameLibrary | undefined,
  mutate: (base: AiDefinitions | undefined) => AiDefinitions | undefined,
): Promise<AiScopeSaveResult> {
  if (scope === 'local') {
    const next = mutate(s.zone.ai ? structuredClone(s.zone.ai) : undefined);
    return saveAiDefinitionsInScope(s, 'local', next);
  }
  const lib = await currentLibrary(s, scope, library);
  const next = mutate(lib.ai ? structuredClone(lib.ai) : undefined);
  return saveAiDefinitionsInScope(s, scope, next, lib);
}

export async function createChannelInScope(
  s: Session,
  scope: AiScope,
  id: string,
  def: AffordanceChannelDefinition,
  library?: GameLibrary,
): Promise<AiScopeSaveResult> {
  const cleanId = assertRecordId(id, 'channel');
  return mutateScopeAi(s, scope, library, (base) => {
    if (base?.channels?.[cleanId]) throw Error(`Channel "${cleanId}" already exists in ${scope}.`);
    const next: AiDefinitions = base ?? {};
    next.channels = { ...(next.channels ?? {}), [cleanId]: structuredClone(def) };
    return next;
  });
}

export async function updateChannelInScope(
  s: Session,
  scope: AiScope,
  id: string,
  def: AffordanceChannelDefinition,
  library?: GameLibrary,
): Promise<AiScopeSaveResult> {
  if (isBuiltinChannel(id)) throw Error('Built-in channels are read-only.');
  return mutateScopeAi(s, scope, library, (base) => {
    if (!base?.channels?.[id]) throw Error(`Unknown channel "${id}" in ${scope}.`);
    const next: AiDefinitions = base;
    next.channels = { ...(next.channels ?? {}), [id]: structuredClone(def) };
    return next;
  });
}

export async function createProfileInScope(
  s: Session,
  scope: AiScope,
  id: string,
  def: AffordanceProfileDefinition,
  library?: GameLibrary,
): Promise<AiScopeSaveResult> {
  const cleanId = assertRecordId(id, 'profile');
  return mutateScopeAi(s, scope, library, (base) => {
    if (base?.profiles?.[cleanId]) throw Error(`Profile "${cleanId}" already exists in ${scope}.`);
    const next: AiDefinitions = base ?? {};
    next.profiles = { ...(next.profiles ?? {}), [cleanId]: structuredClone(def) };
    return next;
  });
}

export async function updateProfileInScope(
  s: Session,
  scope: AiScope,
  id: string,
  def: AffordanceProfileDefinition,
  library?: GameLibrary,
): Promise<AiScopeSaveResult> {
  return mutateScopeAi(s, scope, library, (base) => {
    if (!base?.profiles?.[id]) throw Error(`Unknown profile "${id}" in ${scope}.`);
    const next: AiDefinitions = base;
    next.profiles = { ...(next.profiles ?? {}), [id]: structuredClone(def) };
    return next;
  });
}

export type LocalContentPatch = {
  ai?: AiDefinitions | undefined;
  entities?: Entity[];
  prefabs?: Record<string, Prefab>;
  rpg?: string;
};

export function applyLocalContentPatch(s: Session, patch: LocalContentPatch): void {
  validateLocalCandidate(s, patch);
  if (patch.ai !== undefined && json(patch.ai ?? {}) !== json(s.zone.ai ?? {})) {
    s.change('ai', normalizeAi(patch.ai), 'editor.scripts');
  }
  if (patch.rpg !== undefined && patch.rpg !== s.zone.rpg) {
    s.change('rpg', patch.rpg, 'editor.scripts');
  }
  if (patch.prefabs && patch.prefabs !== s.zone.prefabs) {
    s.change('prefabs', patch.prefabs, 'editor.entities');
  }
  if (!patch.entities) return;
  const previous = new Map(s.zone.entities.map((e) => [e.id, e]));
  for (const entity of patch.entities) {
    const old = previous.get(entity.id);
    if (!old || json(old) === json(entity)) continue;
    const changes: Partial<Entity> = {};
    if (json(old.ai) !== json(entity.ai)) {
      changes.ai = entity.ai;
    }
    if (json(old.affordances) !== json(entity.affordances)) {
      changes.affordances = entity.affordances;
    }
    if (old.affordanceProfile !== entity.affordanceProfile) {
      changes.affordanceProfile = entity.affordanceProfile;
    }
    if (json(old.prefabOverrides) !== json(entity.prefabOverrides) || old.prefab) {
      changes.prefabOverrides = entity.prefabOverrides;
    }
    if (Object.keys(changes).length) s.editId(entity.id, changes);
  }
}

function applyDefinitionsToLocalEntities(
  entities: readonly Entity[],
  transform: (entity: Entity) => Entity,
): Entity[] {
  let changed = false;
  const next = entities.map((entity) => {
    const updated = transform(entity);
    if (updated !== entity) changed = true;
    return updated;
  });
  return changed ? next : (entities as Entity[]);
}

function applyDefinitionsToLocalPrefabs(
  prefabs: Record<string, Prefab>,
  transform: (prefab: Prefab) => Prefab,
): Record<string, Prefab> {
  let changed = false;
  const next: Record<string, Prefab> = {};
  for (const [id, prefab] of Object.entries(prefabs)) {
    const updated = transform(prefab);
    if (updated !== prefab) changed = true;
    next[id] = updated;
  }
  return changed ? next : prefabs;
}

function blockIfReferences(message: string, references: AiReferenceConsumer[]): never {
  throw new AiReferenceError(message, references);
}

export async function renameChannelInScope(
  s: Session,
  scope: AiScope,
  oldId: string,
  rawNewId: string,
  library?: GameLibrary,
): Promise<AiMutationResult> {
  if (isBuiltinChannel(oldId)) throw Error('Built-in channels cannot be renamed.');
  const newId = assertRecordId(rawNewId, 'channel');
  if (newId === oldId) return { changed: false };
  const references = findChannelReferences(s.zone, oldId);
  const external = referencesOutsideScope(references, scope);
  if (external.length) {
    blockIfReferences(
      `Channel "${oldId}" is referenced outside the ${scope === 'local' ? 'local zone' : scope} scope.`,
      external,
    );
  }
  if (scope === 'local') {
    const localDefs = s.zone.ai;
    if (localDefs?.channels?.[newId]) throw Error(`Channel "${newId}" already exists in the zone.`);
    const nextAi = renameChannelInAiDefinitions(localDefs, oldId, newId);
    const nextEntities = applyDefinitionsToLocalEntities(s.zone.entities, (e) =>
      renameChannelInEntity(e, oldId, newId),
    );
    const nextPrefabs = applyDefinitionsToLocalPrefabs(s.zone.prefabs, (p) =>
      renameChannelInPrefab(p, oldId, newId),
    );
    applyLocalContentPatch(s, { ai: nextAi, entities: nextEntities, prefabs: nextPrefabs });
    return { changed: true, ai: nextAi };
  }
  const base = await currentLibrary(s, scope, library);
  if (base.ai?.channels?.[newId]) throw Error(`Channel "${newId}" already exists in ${scope}.`);
  const nextAi = renameChannelInAiDefinitions(base.ai, oldId, newId);
  const nextPrefabs: Record<string, Prefab> = {};
  for (const [id, prefab] of Object.entries(base.prefabs ?? {})) {
    nextPrefabs[id] = renameChannelInPrefab(prefab, oldId, newId);
  }
  const updated: GameLibrary = { ...base, version: 1, id: scope, prefabs: nextPrefabs };
  if (nextAi) updated.ai = nextAi;
  else delete updated.ai;
  validateLibraryCandidate(s, updated);
  const outcome = await s.persistSharedLibraryResource(scope, updated);
  rememberUpdatedLibrary(s, updated);
  return { changed: true, ai: nextAi, library: updated, outcome };
}

export async function renameProfileInScope(
  s: Session,
  scope: AiScope,
  oldId: string,
  rawNewId: string,
  library?: GameLibrary,
): Promise<AiMutationResult> {
  const newId = assertRecordId(rawNewId, 'profile');
  if (newId === oldId) return { changed: false };
  const references = findProfileReferences(s.zone, oldId);
  const external = referencesOutsideScope(references, scope);
  if (external.length) {
    blockIfReferences(
      `Profile "${oldId}" is referenced outside the ${scope === 'local' ? 'local zone' : scope} scope.`,
      external,
    );
  }
  if (scope === 'local') {
    if (s.zone.ai?.profiles?.[newId]) throw Error(`Profile "${newId}" already exists in the zone.`);
    const nextAi = renameProfileInAiDefinitions(s.zone.ai, oldId, newId);
    const nextEntities = applyDefinitionsToLocalEntities(s.zone.entities, (e) =>
      renameProfileInEntity(e, oldId, newId),
    );
    const nextPrefabs = applyDefinitionsToLocalPrefabs(s.zone.prefabs, (p) =>
      renameProfileInPrefab(p, oldId, newId),
    );
    applyLocalContentPatch(s, { ai: nextAi, entities: nextEntities, prefabs: nextPrefabs });
    return { changed: true, ai: nextAi };
  }
  const base = await currentLibrary(s, scope, library);
  if (base.ai?.profiles?.[newId]) throw Error(`Profile "${newId}" already exists in ${scope}.`);
  const nextAi = renameProfileInAiDefinitions(base.ai, oldId, newId);
  const nextPrefabs: Record<string, Prefab> = {};
  for (const [id, prefab] of Object.entries(base.prefabs ?? {})) {
    nextPrefabs[id] = renameProfileInPrefab(prefab, oldId, newId);
  }
  const updated: GameLibrary = { ...base, version: 1, id: scope, prefabs: nextPrefabs };
  if (nextAi) updated.ai = nextAi;
  else delete updated.ai;
  validateLibraryCandidate(s, updated);
  const outcome = await s.persistSharedLibraryResource(scope, updated);
  rememberUpdatedLibrary(s, updated);
  return { changed: true, ai: nextAi, library: updated, outcome };
}

export async function deleteChannelInScope(
  s: Session,
  scope: AiScope,
  id: string,
  library?: GameLibrary,
): Promise<AiMutationResult> {
  if (isBuiltinChannel(id)) throw Error('Built-in channels cannot be deleted.');
  const references = findChannelReferences(s.zone, id);
  const external = referencesOutsideScope(references, scope);
  if (external.length) {
    blockIfReferences(
      `Channel "${id}" is referenced outside the ${scope === 'local' ? 'local zone' : scope} scope.`,
      external,
    );
  }
  const considerationRefs = references.filter(
    (ref) => ref.kind === 'consideration' || ref.kind === 'action-consideration',
  );
  if (considerationRefs.length) {
    blockIfReferences(
      `Channel "${id}" is used by authored considerations; update those definitions explicitly before deleting it.`,
      considerationRefs,
    );
  }
  if (scope === 'local') {
    const nextAi = removeChannelFromAiDefinitions(s.zone.ai, id);
    const nextEntities = applyDefinitionsToLocalEntities(s.zone.entities, (e) =>
      removeChannelFromEntity(e, id),
    );
    const nextPrefabs = applyDefinitionsToLocalPrefabs(s.zone.prefabs, (p) =>
      removeChannelFromPrefab(p, id),
    );
    applyLocalContentPatch(s, { ai: nextAi, entities: nextEntities, prefabs: nextPrefabs });
    return { changed: true, ai: nextAi };
  }
  const base = await currentLibrary(s, scope, library);
  const nextAi = removeChannelFromAiDefinitions(base.ai, id);
  const nextPrefabs: Record<string, Prefab> = {};
  for (const [prefabId, prefab] of Object.entries(base.prefabs ?? {})) {
    nextPrefabs[prefabId] = removeChannelFromPrefab(prefab, id);
  }
  const updated: GameLibrary = { ...base, version: 1, id: scope, prefabs: nextPrefabs };
  if (nextAi) updated.ai = nextAi;
  else delete updated.ai;
  validateLibraryCandidate(s, updated);
  const outcome = await s.persistSharedLibraryResource(scope, updated);
  rememberUpdatedLibrary(s, updated);
  return { changed: true, ai: nextAi, library: updated, outcome };
}

export async function deleteProfileInScope(
  s: Session,
  scope: AiScope,
  id: string,
  library?: GameLibrary,
): Promise<AiMutationResult> {
  const references = findProfileReferences(s.zone, id);
  const external = referencesOutsideScope(references, scope);
  if (external.length) {
    blockIfReferences(
      `Profile "${id}" is referenced outside the ${scope === 'local' ? 'local zone' : scope} scope.`,
      external,
    );
  }
  if (scope === 'local') {
    const nextAi = removeProfileFromAiDefinitions(s.zone.ai, id);
    const nextEntities = applyDefinitionsToLocalEntities(s.zone.entities, (e) =>
      removeProfileFromEntity(e, id),
    );
    const nextPrefabs = applyDefinitionsToLocalPrefabs(s.zone.prefabs, (p) =>
      removeProfileFromPrefab(p, id),
    );
    applyLocalContentPatch(s, { ai: nextAi, entities: nextEntities, prefabs: nextPrefabs });
    return { changed: true, ai: nextAi };
  }
  const base = await currentLibrary(s, scope, library);
  const nextAi = removeProfileFromAiDefinitions(base.ai, id);
  const nextPrefabs: Record<string, Prefab> = {};
  for (const [prefabId, prefab] of Object.entries(base.prefabs ?? {})) {
    nextPrefabs[prefabId] = removeProfileFromPrefab(prefab, id);
  }
  const updated: GameLibrary = { ...base, version: 1, id: scope, prefabs: nextPrefabs };
  if (nextAi) updated.ai = nextAi;
  else delete updated.ai;
  validateLibraryCandidate(s, updated);
  const outcome = await s.persistSharedLibraryResource(scope, updated);
  rememberUpdatedLibrary(s, updated);
  return { changed: true, ai: nextAi, library: updated, outcome };
}

export function referenceSummary(references: readonly AiReferenceConsumer[]): string {
  return references.map((ref) => `${ref.label} [${ref.scope}]`).join(', ');
}
