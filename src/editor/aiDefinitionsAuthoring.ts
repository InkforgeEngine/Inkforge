import { stringify } from 'yaml';
import type { Entity, Prefab } from '../engine/scene';
import type { Session } from '../engine/session';
import { librariesFor, type GameLibrary } from '../engine/gameplay/library';
import { groups, parseCatalog, type Catalog, type Definition } from '../engine/gameplay/catalog';
import {
  ENGINE_AI_DEFINITIONS,
  parseAiDefinitions,
  type AiDefinitions,
  type ActionDefinition,
  type ConsiderationDefinition,
  type ConsiderationUse,
} from '../engine/ai/definitions';
import type { AiAgentConfig, AiConditionSpec } from '../engine/ai/types';
import {
  AiReferenceError,
  applyLocalContentPatch,
  currentLibrary,
  persistLibraryContent,
  referenceSummary,
  saveAiDefinitionsInScope,
  type AiMutationResult,
  type AiScope,
  type AiScopeSaveResult,
} from './aiAuthoring';

export type AiDefinitionKind =
  | 'behaviours'
  | 'actions'
  | 'considerations'
  | 'personalities'
  | 'situations'
  | 'factProviders';

export type AiDefinitionRecord = Record<string, unknown>;

export interface AiDefinitionReference {
  kind: AiDefinitionKind | 'agent' | 'prefab-override' | 'rpg-archetype' | 'fact-condition';
  scope: string;
  label: string;
  definitionId?: string;
  entityId?: string;
  prefabId?: string;
  nodeId?: string;
  path?: string[];
  libraryId?: string;
}

const RECORD_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function assertId(kind: AiDefinitionKind, id: string): string {
  const clean = id.trim();
  if (!RECORD_ID.test(clean) || BAD_KEYS.has(clean)) {
    throw Error('ID must be 1–80 letters, numbers, underscores, or hyphens.');
  }
  if (Object.hasOwn(ENGINE_AI_DEFINITIONS[kind] ?? {}, clean)) {
    throw Error(`"${clean}" is a reserved engine-owned ${kind} definition.`);
  }
  return clean;
}

function isReserved(kind: AiDefinitionKind, id: string): boolean {
  return Object.hasOwn(ENGINE_AI_DEFINITIONS[kind] ?? {}, id);
}

function mapFor(defs: AiDefinitions | undefined, kind: AiDefinitionKind): Record<string, unknown> | undefined {
  return defs?.[kind] as Record<string, unknown> | undefined;
}

function withMap(
  defs: AiDefinitions | undefined,
  kind: AiDefinitionKind,
  map: Record<string, unknown> | undefined,
): AiDefinitions | undefined {
  const next = defs ? structuredClone(defs) : {};
  if (map && Object.keys(map).length) (next as Record<string, unknown>)[kind] = map;
  else delete (next as Record<string, unknown>)[kind];
  return Object.keys(next).length ? next : undefined;
}

export async function createAiDefinitionInScope(
  s: Session,
  scope: AiScope,
  kind: AiDefinitionKind,
  id: string,
  definition: AiDefinitionRecord,
  library?: GameLibrary,
): Promise<AiScopeSaveResult> {
  const clean = assertId(kind, id);
  const base = scope === 'local' ? s.zone.ai : (await currentLibrary(s, scope, library)).ai;
  if (mapFor(base, kind)?.[clean]) throw Error(`Definition "${clean}" already exists in ${scope}.`);
  const next = withMap(base, kind, {
    ...(mapFor(base, kind) ?? {}),
    [clean]: structuredClone(definition),
  });
  return saveAiDefinitionsInScope(s, scope, next, library);
}

export async function updateAiDefinitionInScope(
  s: Session,
  scope: AiScope,
  kind: AiDefinitionKind,
  id: string,
  definition: AiDefinitionRecord,
  library?: GameLibrary,
): Promise<AiScopeSaveResult> {
  if (isReserved(kind, id)) throw Error(`"${id}" is a read-only engine-owned definition.`);
  const base = scope === 'local' ? s.zone.ai : (await currentLibrary(s, scope, library)).ai;
  if (!mapFor(base, kind)?.[id]) throw Error(`Unknown ${kind} definition "${id}" in ${scope}.`);
  const next = withMap(base, kind, {
    ...(mapFor(base, kind) ?? {}),
    [id]: structuredClone(definition),
  });
  return saveAiDefinitionsInScope(s, scope, next, library);
}

function conditionHasFact(condition: AiConditionSpec | undefined, providerId: string): boolean {
  if (!condition) return false;
  const needle = `lua.${providerId}`.toLowerCase();
  if (condition.fact && condition.fact.toLowerCase() === needle) return true;
  if (condition.all?.some((child) => conditionHasFact(child, providerId))) return true;
  if (condition.any?.some((child) => conditionHasFact(child, providerId))) return true;
  return condition.not ? conditionHasFact(condition.not, providerId) : false;
}

function considerationUsesFact(definition: ConsiderationDefinition, providerId: string): boolean {
  const needle = `lua.${providerId}`.toLowerCase();
  return definition.terms.some(
    (term) => term.input.source === 'fact' && term.input.key.toLowerCase() === needle,
  );
}

function scanConditions(
  condition: AiConditionSpec | undefined,
  providerId: string,
  label: string,
  scope: string,
  libraryId: string | undefined,
  definitionId: string | undefined,
  out: AiDefinitionReference[],
) {
  if (!condition) return;
  if (conditionHasFact(condition, providerId)) {
    out.push({
      kind: 'fact-condition',
      scope,
      libraryId,
      definitionId,
      label,
    });
  }
}

function scanAgentConfig(
  ai: AiAgentConfig | undefined,
  kind: AiDefinitionKind,
  id: string,
  scope: string,
  libraryId: string | undefined,
  label: string,
  extra: { entityId?: string; prefabId?: string; nodeId?: string; definitionId?: string },
  out: AiDefinitionReference[],
) {
  if (!ai) return;
  if (kind === 'behaviours' && ai.behaviour === id) {
    out.push({ kind: 'agent', scope, libraryId, label, ...extra });
  }
  if (kind === 'personalities' && ai.personality === id) {
    out.push({ kind: 'agent', scope, libraryId, label, ...extra });
  }
}

function scanEntityReferences(
  entity: Pick<Entity, 'name' | 'id' | 'ai' | 'prefabOverrides'>,
  kind: AiDefinitionKind,
  id: string,
  scope: string,
  libraryId: string | undefined,
  out: AiDefinitionReference[],
  prefabId?: string,
  nodeId?: string,
) {
  scanAgentConfig(
    entity.ai,
    kind,
    id,
    scope,
    libraryId,
    prefabId ? `Prefab node ${entity.name}` : `Entity ${entity.name}`,
    prefabId ? { prefabId, nodeId } : { entityId: entity.id },
    out,
  );
  for (const entry of entity.prefabOverrides ?? []) {
    if (entry.remove) continue;
    if (entry.path.length === 2 && entry.path[0] === 'ai' && entry.path[1] === kind) {
      if (entry.value === id) {
        out.push({
          kind: 'prefab-override',
          scope,
          libraryId,
          entityId: entity.id,
          path: [...entry.path],
          label: `Instance override ${entity.name} · ai.${kind}`,
        });
      }
    }
    if (
      entry.path.length === 1 &&
      entry.path[0] === 'ai' &&
      entry.value &&
      typeof entry.value === 'object' &&
      (entry.value as Record<string, unknown>)[kind] === id
    ) {
      out.push({
        kind: 'prefab-override',
        scope,
        libraryId,
        entityId: entity.id,
        path: [...entry.path],
        label: `Instance override ${entity.name} · ai`,
      });
    }
  }
}

function scanAiDefinitions(
  defs: AiDefinitions | undefined,
  kind: AiDefinitionKind,
  id: string,
  scope: string,
  libraryId: string | undefined,
  out: AiDefinitionReference[],
) {
  if (!defs) return;
  for (const [behaviourId, behaviour] of Object.entries(defs.behaviours ?? {})) {
    const defId = `behaviours.${behaviourId}`;
    if (kind === 'actions' && behaviour.actions.some((binding) => binding.action === id)) {
      out.push({
        kind: 'behaviours',
        scope,
        libraryId,
        definitionId: behaviourId,
        label: `Behaviour ${behaviour.name?.trim() || behaviourId} · action binding`,
      });
    }
    if (kind === 'personalities' && behaviour.defaultPersonality === id) {
      out.push({
        kind: 'behaviours',
        scope,
        libraryId,
        definitionId: behaviourId,
        label: `Behaviour ${behaviour.name?.trim() || behaviourId} · default personality`,
      });
    }
    if (kind === 'situations' && behaviour.situations?.includes(id)) {
      out.push({
        kind: 'behaviours',
        scope,
        libraryId,
        definitionId: behaviourId,
        label: `Behaviour ${behaviour.name?.trim() || behaviourId} · situation membership`,
      });
    }
    void defId;
  }
  for (const [actionId, action] of Object.entries(defs.actions ?? {})) {
    if (kind === 'considerations' && action.scoring.considerations.some((use) => 'ref' in use && use.ref === id)) {
      out.push({
        kind: 'actions',
        scope,
        libraryId,
        definitionId: actionId,
        label: `Action ${action.name?.trim() || actionId} · consideration`,
      });
    }
    if (kind === 'factProviders') {
      scanConditions(action.eligibility, id, `Action ${action.name?.trim() || actionId} · eligibility`, scope, libraryId, actionId, out);
      scanConditions(action.interruption?.cancelWhen, id, `Action ${action.name?.trim() || actionId} · interruption`, scope, libraryId, actionId, out);
      for (const use of action.scoring.considerations) {
        if ('ref' in use) {
          const consideration = defs.considerations?.[use.ref];
          if (consideration && considerationUsesFact(consideration, id)) {
            out.push({
              kind: 'actions',
              scope,
              libraryId,
              definitionId: actionId,
              label: `Action ${action.name?.trim() || actionId} · ${use.ref}`,
            });
          }
        } else if (considerationUsesFact(use, id)) {
          out.push({
            kind: 'actions',
            scope,
            libraryId,
            definitionId: actionId,
            label: `Action ${action.name?.trim() || actionId} · inline consideration`,
          });
        }
      }
    }
  }
  if (kind === 'factProviders') {
    for (const [idKey, consideration] of Object.entries(defs.considerations ?? {})) {
      if (considerationUsesFact(consideration, id)) {
        out.push({
          kind: 'considerations',
          scope,
          libraryId,
          definitionId: idKey,
          label: `Consideration ${consideration.name?.trim() || idKey}`,
        });
      }
    }
    for (const [situationId, situation] of Object.entries(defs.situations ?? {})) {
      scanConditions(situation.when, id, `Situation ${situation.name?.trim() || situationId} · entry`, scope, libraryId, situationId, out);
      scanConditions(situation.exit, id, `Situation ${situation.name?.trim() || situationId} · exit`, scope, libraryId, situationId, out);
    }
    for (const [poolId, pool] of Object.entries(defs.dialoguePools ?? {})) {
      scanConditions(pool.condition, id, `Dialogue pool ${poolId} · condition`, scope, libraryId, poolId, out);
      pool.lines.forEach((line, index) =>
        scanConditions(line.condition, id, `Dialogue pool ${poolId} · line ${index + 1}`, scope, libraryId, poolId, out),
      );
    }
  }
}

function scanRpgReferences(
  rpg: string | undefined,
  kind: AiDefinitionKind,
  id: string,
  scope: string,
  libraryId: string | undefined,
  out: AiDefinitionReference[],
) {
  if (!rpg?.trim() || rpg.trim() === '{}') return;
  let catalog: Catalog;
  try {
    catalog = parseCatalog(rpg);
  } catch {
    return;
  }
  for (const group of groups) {
    for (const [recordId, definition] of Object.entries(catalog[group])) {
      scanAgentConfig(
        (definition as Definition).ai,
        kind,
        id,
        scope,
        libraryId,
        `RPG ${group} · ${(definition as Definition).name?.trim() || recordId}`,
        { definitionId: recordId },
        out,
      );
    }
  }
}

function scanPrefabs(
  prefabs: Record<string, Prefab> | undefined,
  kind: AiDefinitionKind,
  id: string,
  scope: string,
  libraryId: string | undefined,
  out: AiDefinitionReference[],
) {
  for (const [prefabId, prefab] of Object.entries(prefabs ?? {})) {
    for (const node of prefab.nodes ?? []) {
      scanAgentConfig(
        node.ai,
        kind,
        id,
        scope,
        libraryId,
        `Prefab ${prefab.name || prefabId} · ${node.name}`,
        { prefabId, nodeId: node.id },
        out,
      );
    }
  }
}

function allLibraries(zone: Session['zone']): GameLibrary[] {
  return librariesFor(zone) ?? [];
}

export function findAiDefinitionReferences(
  session: Session,
  kind: AiDefinitionKind,
  id: string,
): AiDefinitionReference[] {
  const zone = session.zone;
  const out: AiDefinitionReference[] = [];
  scanAiDefinitions(zone.ai, kind, id, 'local', undefined, out);
  scanRpgReferences(zone.rpg, kind, id, 'local', undefined, out);
  for (const entity of zone.entities) {
    scanEntityReferences(entity, kind, id, 'local', undefined, out);
  }
  scanPrefabs(zone.prefabs, kind, id, 'local', undefined, out);
  for (const lib of allLibraries(zone)) {
    const scope = lib.id ?? 'library';
    scanAiDefinitions(lib.ai, kind, id, scope, lib.id, out);
    scanRpgReferences(lib.rpg, kind, id, scope, lib.id, out);
    scanPrefabs(lib.prefabs, kind, id, scope, lib.id, out);
  }
  return out;
}

function referencesOutsideScope(
  refs: readonly AiDefinitionReference[],
  owner: string,
): AiDefinitionReference[] {
  return refs.filter((ref) => ref.scope !== owner);
}

function conditionReplaceFact(condition: AiConditionSpec | undefined, kind: AiDefinitionKind, oldId: string, newId: string): AiConditionSpec | undefined {
  if (!condition || kind !== 'factProviders') return condition;
  const from = `lua.${oldId}`.toLowerCase();
  const to = `lua.${newId}`;
  const next: AiConditionSpec = { ...condition };
  if (next.fact && next.fact.toLowerCase() === from) next.fact = to;
  if (next.all) next.all = next.all.map((child) => conditionReplaceFact(child, kind, oldId, newId)!).filter(Boolean);
  if (next.any) next.any = next.any.map((child) => conditionReplaceFact(child, kind, oldId, newId)!).filter(Boolean);
  if (next.not) next.not = conditionReplaceFact(next.not, kind, oldId, newId);
  return next;
}

function conditionRemoveFact(condition: AiConditionSpec | undefined, providerId: string): AiConditionSpec | undefined {
  if (!condition) return undefined;
  const from = `lua.${providerId}`.toLowerCase();
  if (condition.fact && condition.fact.toLowerCase() === from) return undefined;
  const next: AiConditionSpec = { ...condition };
  if (next.all) {
    const list = next.all.map((child) => conditionRemoveFact(child, providerId)).filter((x): x is AiConditionSpec => x !== undefined);
    if (!list.length) return undefined;
    next.all = list;
  }
  if (next.any) {
    const list = next.any.map((child) => conditionRemoveFact(child, providerId)).filter((x): x is AiConditionSpec => x !== undefined);
    if (!list.length) return undefined;
    next.any = list;
  }
  if (next.not) {
    const inner = conditionRemoveFact(next.not, providerId);
    if (!inner) return undefined;
    next.not = inner;
  }
  return next;
}

function transformConsiderations(
  considerations: ConsiderationDefinition[],
  kind: AiDefinitionKind,
  oldId: string,
  newId?: string,
): ConsiderationDefinition[] {
  if (kind === 'factProviders') {
    return considerations.map((consideration) => {
      const terms = consideration.terms
        .map((term) => {
          if (term.input.source !== 'fact') return term;
          const from = `lua.${oldId}`.toLowerCase();
          if (term.input.key.toLowerCase() !== from) return term;
          if (newId === undefined) return undefined;
          return { ...term, input: { ...term.input, key: `lua.${newId}` } };
        })
        .filter((term): term is ConsiderationDefinition['terms'][number] => term !== undefined);
      return { ...consideration, terms };
    }).filter((consideration) => consideration.terms.length > 0);
  }
  return considerations;
}

function renameInAiDefinitions(
  defs: AiDefinitions | undefined,
  kind: AiDefinitionKind,
  oldId: string,
  newId: string,
): AiDefinitions | undefined {
  if (!defs) return undefined;
  const next = structuredClone(defs);
  if (kind === 'behaviours' || kind === 'personalities' || kind === 'situations') {
    // handled below by collection transforms
  }
  for (const behaviour of Object.values(next.behaviours ?? {})) {
    if (kind === 'actions') {
      for (const binding of behaviour.actions) if (binding.action === oldId) binding.action = newId;
    }
    if (kind === 'personalities' && behaviour.defaultPersonality === oldId) behaviour.defaultPersonality = newId;
    if (kind === 'situations' && behaviour.situations) {
      behaviour.situations = behaviour.situations.map((id) => (id === oldId ? newId : id));
    }
  }
  for (const action of Object.values(next.actions ?? {})) {
    if (kind === 'considerations') {
      for (const use of action.scoring.considerations) {
        if ('ref' in use && use.ref === oldId) use.ref = newId;
      }
    }
    if (kind === 'factProviders') {
      action.eligibility = conditionReplaceFact(action.eligibility, kind, oldId, newId);
      if (action.interruption?.cancelWhen) {
        action.interruption = { ...action.interruption, cancelWhen: conditionReplaceFact(action.interruption.cancelWhen, kind, oldId, newId) };
      }
      action.scoring.considerations = action.scoring.considerations.map((use) => {
        if ('ref' in use) {
          const consideration = next.considerations?.[use.ref];
          if (consideration) {
            const terms = transformConsiderations([consideration], kind, oldId, newId)[0]?.terms;
            if (terms) next.considerations![use.ref] = { ...consideration, terms };
          }
          return use;
        }
        const terms = transformConsiderations([use], kind, oldId, newId)[0]?.terms;
        return terms ? { ...use, terms } : use;
      });
    }
  }
  if (kind === 'factProviders') {
    for (const consideration of Object.values(next.considerations ?? {})) {
      consideration.terms = transformConsiderations([consideration], kind, oldId, newId)[0]?.terms ?? [];
    }
    for (const situation of Object.values(next.situations ?? {})) {
      situation.when = conditionReplaceFact(situation.when, kind, oldId, newId);
      situation.exit = conditionReplaceFact(situation.exit, kind, oldId, newId);
    }
    for (const pool of Object.values(next.dialoguePools ?? {})) {
      pool.condition = conditionReplaceFact(pool.condition, kind, oldId, newId);
      for (const line of pool.lines) line.condition = conditionReplaceFact(line.condition, kind, oldId, newId);
    }
  }
  const collection = mapFor(next, kind);
  if (collection && Object.hasOwn(collection, oldId)) {
    const updated: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(collection)) {
      if (id === oldId) updated[newId] = value;
      else updated[id] = value;
    }
    (next as Record<string, unknown>)[kind] = updated;
  }
  return next;
}

function removeInAiDefinitions(
  defs: AiDefinitions | undefined,
  kind: AiDefinitionKind,
  id: string,
): AiDefinitions | undefined {
  if (!defs) return undefined;
  const next = structuredClone(defs);
  const collection = mapFor(next, kind);
  if (collection) {
    delete collection[id];
    if (!Object.keys(collection).length) delete (next as Record<string, unknown>)[kind];
  }
  for (const behaviour of Object.values(next.behaviours ?? {})) {
    if (kind === 'actions') behaviour.actions = behaviour.actions.filter((binding) => binding.action !== id);
    if (kind === 'personalities' && behaviour.defaultPersonality === id) delete behaviour.defaultPersonality;
    if (kind === 'situations' && behaviour.situations) {
      const remaining = behaviour.situations.filter((sid) => sid !== id);
      if (remaining.length) behaviour.situations = remaining;
      else delete behaviour.situations;
    }
  }
  for (const action of Object.values(next.actions ?? {})) {
    if (kind === 'considerations') {
      action.scoring.considerations = action.scoring.considerations.filter(
        (use) => !('ref' in use && use.ref === id),
      );
    }
    if (kind === 'factProviders') {
      action.eligibility = conditionRemoveFact(action.eligibility, id);
      if (action.interruption?.cancelWhen) {
        const cancelWhen = conditionRemoveFact(action.interruption.cancelWhen, id);
        if (cancelWhen) action.interruption.cancelWhen = cancelWhen;
        else {
          const { cancelWhen: _removed, ...rest } = action.interruption;
          action.interruption = rest;
        }
      }
      action.scoring.considerations = action.scoring.considerations.filter(
        (use) => ('ref' in use ? true : transformConsiderations([use], kind, id)[0]?.terms.length > 0),
      );
    }
  }
  if (kind === 'factProviders') {
    for (const [cid, consideration] of Object.entries(next.considerations ?? {})) {
      const terms = transformConsiderations([consideration], kind, id)[0]?.terms;
      if (!terms || !terms.length) delete next.considerations![cid];
      else consideration.terms = terms;
    }
    for (const situation of Object.values(next.situations ?? {})) {
      situation.when = conditionRemoveFact(situation.when, id);
      situation.exit = conditionRemoveFact(situation.exit, id);
    }
    for (const pool of Object.values(next.dialoguePools ?? {})) {
      pool.condition = conditionRemoveFact(pool.condition, id);
      for (const line of pool.lines) line.condition = conditionRemoveFact(line.condition, id);
    }
  }
  return next;
}

function transformAgentConfig(
  config: AiAgentConfig | undefined,
  kind: AiDefinitionKind,
  oldId: string,
  newId?: string,
): AiAgentConfig | undefined {
  if (!config) return config;
  const next: AiAgentConfig = { ...config };
  const field = kind === 'behaviours' ? 'behaviour' : kind === 'personalities' ? 'personality' : undefined;
  if (!field || next[field] !== oldId) return config;
  if (newId === undefined) delete next[field];
  else next[field] = newId;
  return next;
}

function transformEntityRefs<T extends Pick<Entity, 'ai' | 'prefabOverrides'>>(
  entity: T,
  kind: AiDefinitionKind,
  oldId: string,
  newId?: string,
): T {
  let changed = false;
  const next: T = { ...entity };
  const ai = transformAgentConfig(entity.ai, kind, oldId, newId);
  if (ai !== entity.ai) {
    changed = true;
    if (ai === undefined) delete (next as Record<string, unknown>).ai;
    else (next as Record<string, unknown>).ai = ai;
  }
  if (entity.prefabOverrides) {
    let overridesChanged = false;
    const overrides = entity.prefabOverrides.map((entry) => {
      if (entry.remove) return entry;
      if (entry.path.length === 2 && entry.path[0] === 'ai' && entry.path[1] === kind && entry.value === oldId) {
        overridesChanged = true;
        if (newId === undefined) return { path: [...entry.path], remove: true };
        return { ...entry, value: newId };
      }
      if (
        entry.path.length === 1 &&
        entry.path[0] === 'ai' &&
        entry.value &&
        typeof entry.value === 'object' &&
        (entry.value as Record<string, unknown>)[kind] === oldId
      ) {
        overridesChanged = true;
        const config = { ...(entry.value as Record<string, unknown>) };
        if (newId === undefined) delete config[kind];
        else config[kind] = newId;
        return { ...entry, value: config };
      }
      return entry;
    });
    if (overridesChanged) {
      changed = true;
      (next as Record<string, unknown>).prefabOverrides = overrides;
    }
  }
  return changed ? next : entity;
}

function transformPrefabs(
  prefabs: Record<string, Prefab> | undefined,
  kind: AiDefinitionKind,
  oldId: string,
  newId?: string,
): Record<string, Prefab> | undefined {
  if (!prefabs) return prefabs;
  let changed = false;
  const next: Record<string, Prefab> = {};
  for (const [id, prefab] of Object.entries(prefabs)) {
    let nodesChanged = false;
    const nodes = prefab.nodes.map((node) => {
      const updated = transformEntityRefs(node, kind, oldId, newId);
      if (updated !== node) nodesChanged = true;
      return updated;
    });
    if (nodesChanged) {
      changed = true;
      next[id] = { ...prefab, nodes };
    } else next[id] = prefab;
  }
  return changed ? next : prefabs;
}

function transformRpg(
  rpg: string | undefined,
  kind: AiDefinitionKind,
  oldId: string,
  newId?: string,
): string | undefined {
  if (!rpg?.trim() || rpg.trim() === '{}') return rpg;
  let catalog: Catalog;
  try {
    catalog = parseCatalog(rpg);
  } catch {
    return rpg;
  }
  let changed = false;
  for (const group of groups) {
    for (const [id, definition] of Object.entries(catalog[group])) {
      const ai = transformAgentConfig(definition.ai, kind, oldId, newId);
      if (ai !== definition.ai) {
        changed = true;
        catalog[group][id] = { ...definition, ...(ai ? { ai } : { ai: undefined }) };
        if (!ai) delete (catalog[group][id] as Definition).ai;
      }
    }
  }
  if (!changed) return rpg;
  const body: Record<string, unknown> = { player: catalog.player };
  for (const group of groups) body[group] = catalog[group];
  return stringify(body);
}

export async function renameAiDefinitionInScope(
  s: Session,
  scope: AiScope,
  kind: AiDefinitionKind,
  oldId: string,
  rawNewId: string,
  library?: GameLibrary,
): Promise<AiMutationResult> {
  if (isReserved(kind, oldId)) throw Error(`"${oldId}" is a read-only engine-owned definition.`);
  const newId = assertId(kind, rawNewId);
  if (newId === oldId) return { changed: false };
  const refs = findAiDefinitionReferences(s, kind, oldId);
  const external = referencesOutsideScope(refs, scope);
  if (external.length) {
    throw new AiReferenceError(
      `Definition "${oldId}" is referenced outside the ${scope === 'local' ? 'local zone' : scope} scope.`,
      external as unknown as ConstructorParameters<typeof AiReferenceError>[1],
    );
  }
  if (scope === 'local') {
    const current = s.zone.ai;
    if (mapFor(current, kind)?.[newId]) throw Error(`Definition "${newId}" already exists.`);
    const nextAi = renameInAiDefinitions(current, kind, oldId, newId);
    const nextEntities = s.zone.entities.map((e) => transformEntityRefs(e, kind, oldId, newId));
    const nextPrefabs = transformPrefabs(s.zone.prefabs, kind, oldId, newId) ?? s.zone.prefabs;
    const nextRpg = transformRpg(s.zone.rpg, kind, oldId, newId);
    applyLocalContentPatch(s, { ai: nextAi, entities: nextEntities, prefabs: nextPrefabs, rpg: nextRpg });
    return { changed: true, ai: nextAi };
  }
  const base = await currentLibrary(s, scope, library);
  if (mapFor(base.ai, kind)?.[newId]) throw Error(`Definition "${newId}" already exists in ${scope}.`);
  const nextAi = renameInAiDefinitions(base.ai, kind, oldId, newId);
  const nextPrefabs = transformPrefabs(base.prefabs, kind, oldId, newId) ?? base.prefabs;
  const nextRpg = transformRpg(base.rpg, kind, oldId, newId) ?? base.rpg;
  const updated: GameLibrary = { ...base, version: 1, id: scope, rpg: nextRpg };
  if (nextAi) updated.ai = nextAi;
  else delete updated.ai;
  if (nextPrefabs) updated.prefabs = nextPrefabs;
  else delete updated.prefabs;
  const outcome = await persistLibraryContent(s, updated);
  return { changed: true, ai: nextAi, library: updated, outcome };
}

export async function deleteAiDefinitionInScope(
  s: Session,
  scope: AiScope,
  kind: AiDefinitionKind,
  id: string,
  library?: GameLibrary,
): Promise<AiMutationResult> {
  if (isReserved(kind, id)) throw Error(`"${id}" is a read-only engine-owned definition.`);
  const refs = findAiDefinitionReferences(s, kind, id);
  const external = referencesOutsideScope(refs, scope);
  if (external.length) {
    throw new AiReferenceError(
      `Definition "${id}" is referenced outside the ${scope === 'local' ? 'local zone' : scope} scope.`,
      external as unknown as ConstructorParameters<typeof AiReferenceError>[1],
    );
  }
  if (kind === 'factProviders' && refs.length) {
    throw new AiReferenceError(
      `Fact provider "${id}" is used by authored conditions or considerations; update those definitions explicitly before deleting it.`,
      refs as unknown as ConstructorParameters<typeof AiReferenceError>[1],
    );
  }
  if (scope === 'local') {
    const nextAi = removeInAiDefinitions(s.zone.ai, kind, id);
    const nextEntities = s.zone.entities.map((e) => transformEntityRefs(e, kind, id));
    const nextPrefabs = transformPrefabs(s.zone.prefabs, kind, id) ?? s.zone.prefabs;
    const nextRpg = transformRpg(s.zone.rpg, kind, id);
    applyLocalContentPatch(s, { ai: nextAi, entities: nextEntities, prefabs: nextPrefabs, rpg: nextRpg });
    return { changed: true, ai: nextAi };
  }
  const base = await currentLibrary(s, scope, library);
  const nextAi = removeInAiDefinitions(base.ai, kind, id);
  const nextPrefabs = transformPrefabs(base.prefabs, kind, id) ?? base.prefabs;
  const nextRpg = transformRpg(base.rpg, kind, id) ?? base.rpg;
  const updated: GameLibrary = { ...base, version: 1, id: scope, rpg: nextRpg };
  if (nextAi) updated.ai = nextAi;
  else delete updated.ai;
  if (nextPrefabs) updated.prefabs = nextPrefabs;
  else delete updated.prefabs;
  const outcome = await persistLibraryContent(s, updated);
  return { changed: true, ai: nextAi, library: updated, outcome };
}

export function aiDefinitionReferenceSummary(refs: readonly AiDefinitionReference[]): string {
  return referenceSummary(refs as never);
}

export function readAiRecord(
  defs: AiDefinitions | undefined,
  kind: AiDefinitionKind,
  id: string,
): AiDefinitionRecord | undefined {
  return mapFor(defs, kind)?.[id] as AiDefinitionRecord | undefined;
}

export function listAiRecords(
  defs: AiDefinitions | undefined,
  kind: AiDefinitionKind,
): Record<string, AiDefinitionRecord> {
  return (mapFor(defs, kind) ?? {}) as Record<string, AiDefinitionRecord>;
}

export function parseAiRecordDraft(kind: AiDefinitionKind, draft: Record<string, unknown>, id: string): AiDefinitionRecord {
  const doc = { [kind]: { [id]: draft } } as unknown;
  parseAiDefinitions(doc, 'ai');
  return draft;
}

export type { ConsiderationDefinition, ActionDefinition, ConsiderationUse };
