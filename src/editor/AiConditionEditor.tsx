import type { ReactNode } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { Session } from '../engine/session';
import { ENGINE_AI_DEFINITIONS } from '../engine/ai/definitions';
import type { AiConditionOperator, AiConditionSpec } from '../engine/ai/types';
import { librariesFor } from '../engine/gameplay/library';

const OPERATORS: AiConditionOperator[] = ['==', '!=', '~=', '>', '>=', '<', '<=', 'exists'];

export interface AiFactOption {
  id: string;
  name: string;
  group: string;
  type: 'number' | 'boolean' | 'string';
  description?: string;
}

export function availableAiFacts(s: Session): AiFactOption[] {
  const zone = s.zone;
  const scopes = [zone.ai, ...(librariesFor(zone) ?? []).map((lib) => lib.ai)];
  const channelIds = new Set<string>(Object.keys(ENGINE_AI_DEFINITIONS.channels ?? {}));
  const providerIds = new Set<string>();
  const situations = new Set<string>();
  for (const ai of scopes) {
    for (const id of Object.keys(ai?.channels ?? {})) channelIds.add(id);
    for (const id of Object.keys(ai?.factProviders ?? {})) providerIds.add(id);
    for (const id of Object.keys(ai?.situations ?? {})) situations.add(id);
  }
  const out: AiFactOption[] = [
    { id: 'self.hpRatio', name: 'Health ratio', group: 'Agent', type: 'number', description: 'Current health fraction 0..1.' },
    { id: 'self.health', name: 'Current health', group: 'Agent', type: 'number' },
    { id: 'self.stress', name: 'Stress', group: 'Emotion', type: 'number' },
    { id: 'self.excitement', name: 'Excitement', group: 'Emotion', type: 'number' },
    { id: 'self.frustration', name: 'Frustration', group: 'Emotion', type: 'number' },
    { id: 'self.boredom', name: 'Boredom', group: 'Emotion', type: 'number' },
    ...(['greed', 'curiosity', 'industrious', 'courage', 'patience', 'teamwork'] as const).map((trait) => ({
      id: `self.${trait}`,
      name: trait[0].toUpperCase() + trait.slice(1),
      group: 'Traits',
      type: 'number' as const,
    })),
    { id: 'self.role', name: 'Role metadata', group: 'Identity', type: 'string' },
    { id: 'self.behaviour', name: 'Behaviour package ID', group: 'Identity', type: 'string' },
    { id: 'self.personality', name: 'Personality profile ID', group: 'Identity', type: 'string' },
    { id: 'self.socialId', name: 'Social ID', group: 'Identity', type: 'string' },
    { id: 'self.hasAffordances', name: 'Has affordances', group: 'Agent', type: 'boolean' },
    { id: 'target.hasAffordances', name: 'Target has affordances', group: 'Target', type: 'boolean' },
    { id: 'target.distance', name: 'Distance to target', group: 'Target', type: 'number' },
    { id: 'target.interactive', name: 'Target interactive', group: 'Target', type: 'boolean' },
    { id: 'target.name', name: 'Target name', group: 'Target', type: 'string' },
    { id: 'memory.salience', name: 'Memory salience', group: 'Memory', type: 'number' },
    { id: 'memory.age', name: 'Memory age', group: 'Memory', type: 'number' },
    { id: 'memory.kind', name: 'Memory kind', group: 'Memory', type: 'string' },
    { id: 'world.zone', name: 'Zone ID', group: 'World', type: 'string' },
    { id: 'world.height', name: 'Terrain height', group: 'World', type: 'number' },
    { id: 'world.slope', name: 'Terrain slope', group: 'World', type: 'number' },
    { id: 'world.surface', name: 'Surface material', group: 'World', type: 'string' },
    { id: 'world.waterDepth', name: 'Water depth', group: 'World', type: 'number' },
    { id: 'world.submerged', name: 'Submerged', group: 'World', type: 'boolean' },
    { id: 'social.relationship', name: 'Relationship value', group: 'Social', type: 'number' },
    { id: 'social.relationshipTier', name: 'Relationship tier', group: 'Social', type: 'string' },
    { id: 'social.nearbyThreats', name: 'Nearby threats', group: 'Social', type: 'number' },
    { id: 'social.nearbyAllies', name: 'Nearby allies', group: 'Social', type: 'number' },
  ];
  for (const channel of [...channelIds].sort()) {
    const description = `Resolved ${channel} affordance value 0..1.`;
    out.push({ id: `self.affordance.${channel}`, name: `Self ${channel}`, group: 'Affordances', type: 'number', description });
    out.push({ id: `target.affordance.${channel}`, name: `Target ${channel}`, group: 'Affordances', type: 'number', description });
  }
  for (const id of [...situations].sort()) {
    out.push({ id: `situation.${id}`, name: `Situation ${id}`, group: 'Situations', type: 'boolean' });
  }
  for (const id of [...providerIds].sort()) {
    out.push({ id: `lua.${id}`, name: id, group: 'Lua fact providers', type: 'number', description: 'Pure Lua fact provider result.' });
  }
  return out;
}

function valueFor(
  fact: AiFactOption | undefined,
  condition: AiConditionSpec,
  update: (next: AiConditionSpec) => void,
): ReactNode {
  const op = condition.op ?? '==';
  if (op === 'exists') return null;
  if (fact?.type === 'boolean') {
    return (
      <select
        aria-label="Expected boolean"
        value={String(condition.value ?? false)}
        onChange={(event) => update({ ...condition, value: event.target.value === 'true' })}
      >
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  if (fact?.type === 'string') {
    return (
      <input
        type="text"
        aria-label="Expected text"
        value={typeof condition.value === 'string' ? condition.value : ''}
        onChange={(event) => update({ ...condition, value: event.target.value })}
      />
    );
  }
  return (
    <input
      type="number"
      aria-label="Expected number"
      value={typeof condition.value === 'number' && Number.isFinite(condition.value) ? condition.value : 0}
      step="any"
      onChange={(event) => {
        const value = Number(event.target.value);
        update({ ...condition, value: Number.isFinite(value) ? value : 0 });
      }}
    />
  );
}


export function ConditionBuilder({
  s,
  value,
  onChange,
  label = 'Condition',
  compact = false,
}: {
  s: Session;
  value: AiConditionSpec | undefined;
  onChange: (next: AiConditionSpec | undefined) => void;
  label?: string;
  compact?: boolean;
}) {
  const facts = availableAiFacts(s);
  const factMap = new Map(facts.map((fact) => [fact.id, fact]));
  if (!value) {
    return (
      <div className="ai-condition-row">
        <button
          type="button"
          className="ai-small-btn"
          onClick={() => onChange({ fact: 'self.hpRatio', op: '>=', value: 0.5 })}
        >
          <Plus /> Add {label.toLowerCase()}
        </button>
        {!compact && (
          <button
            type="button"
            className="ai-small-btn"
            onClick={() => onChange({ all: [{ fact: 'self.hpRatio', op: '>=', value: 0.5 }] })}
          >
            <Plus /> Add condition group
          </button>
        )}
      </div>
    );
  }
  const current = value;
  const update = (next: AiConditionSpec) => onChange(next);
  const stop = (event: React.MouseEvent) => event.stopPropagation();
  if (current.all || current.any || current.not) {
    const kind = current.not ? 'not' : current.all ? 'all' : 'any';
    const list = current.all ?? current.any ?? (current.not ? [current.not] : []);
    return (
      <div className="ai-condition-node">
        <div className="ai-condition-row">
          <select
            aria-label={`${label} group mode`}
            value={kind}
            onChange={(event) => {
              const mode = event.target.value as 'all' | 'any' | 'not';
              if (mode === 'not') update({ not: list[0] ?? { fact: 'self.hpRatio', op: '>=', value: 0.5 } });
              else update({ [mode]: list } as AiConditionSpec);
            }}
          >
            <option value="all">All (AND)</option>
            <option value="any">Any (OR)</option>
            <option value="not">Not</option>
          </select>
          {kind !== 'not' && (
            <button
              type="button"
              className="ai-small-btn"
              onClick={() => update({ [kind]: [...list, { fact: 'self.hpRatio', op: '>=', value: 0.5 }] } as AiConditionSpec)}
            >
              <Plus /> Add condition
            </button>
          )}
          <button
            type="button"
            className="ai-icon-action"
            aria-label={`Remove ${label}`}
            onClick={() => onChange(undefined)}
          >
            <Trash2 />
          </button>
        </div>
        <div className="ai-condition-children">
          {list.map((child, index) =>
            kind === 'not' && index === 0 ? (
              <ConditionBuilder
                key={index}
                s={s}
                value={child}
                label="Child"
                onChange={(next) =>
                  next ? update({ not: next }) : onChange(undefined)
                }
              />
            ) : (
              <div className="ai-condition-child" key={index}>
                <ConditionBuilder
                  s={s}
                  value={child}
                  label="Child"
                  onChange={(next) => {
                    const nextList = [...list];
                    if (next) nextList[index] = next;
                    else nextList.splice(index, 1);
                    if (!nextList.length) onChange(undefined);
                    else update({ [kind]: nextList } as AiConditionSpec);
                  }}
                />
              </div>
            ),
          )}
        </div>
      </div>
    );
  }
  const fact = factMap.get(current.fact ?? '');
  const op = current.op ?? '==';
  return (
    <div className="ai-condition-node">
      <div className="ai-condition-row">
        <select
          aria-label={label}
          value={current.all || current.any || current.not ? 'group' : 'leaf'}
          onChange={(event) => {
            if (event.target.value === 'leaf') {
              update({ fact: current.fact ?? 'self.hpRatio', op: current.op ?? '>=', value: current.value ?? 0 });
            } else update({ all: [current] });
          }}
        >
          <option value="leaf">Fact comparison</option>
          <option value="all">All (AND)</option>
          <option value="any">Any (OR)</option>
          <option value="not">Not</option>
        </select>
        {!compact && (
          <button
            type="button"
            className="ai-small-btn"
            onClick={() => update({ all: [current] })}
          >
            Group
          </button>
        )}
      </div>
      <div className="ai-condition-row">
        <select
          aria-label={`${label} fact`}
          value={current.fact ?? ''}
          onChange={(event) =>
            update({ ...current, fact: event.target.value, value: factMap.get(event.target.value)?.type === 'boolean' ? true : current.value })
          }
        >
          {[...new Set(facts.map((f) => f.group))].map((group) => (
            <optgroup key={group} label={group}>
              {facts
                .filter((f) => f.group === group)
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name} ({f.id})
                  </option>
                ))}
            </optgroup>
          ))}
          {current.fact && !factMap.has(current.fact) && (
            <option value={current.fact}>{current.fact} (advanced)</option>
          )}
        </select>
        <select
          aria-label={`${label} operator`}
          value={op}
          onChange={(event) => update({ ...current, op: event.target.value as AiConditionOperator })}
        >
          {OPERATORS.map((candidate) => (
            <option key={candidate} value={candidate}>
              {candidate}
            </option>
          ))}
        </select>
        {valueFor(fact, current, update)}
        <button
          type="button"
          className="ai-icon-action"
          aria-label={`Remove ${label}`}
          onClick={() => onChange(undefined)}
        >
          <Trash2 />
        </button>
      </div>
      {fact?.description && <small className="field-hint">{fact.description}</small>}
      {value && !compact && (
        <div className="ai-condition-row">
          <button
            type="button"
            className="ai-small-btn"
            onClick={() => onChange({ all: [current] })}
          >
            <Plus /> Group condition
          </button>
          <button
            type="button"
            className="ai-small-btn"
            onClick={() =>
              update(
                current.op === '==' || current.op === '~='
                  ? { not: current }
                  : current,
              )
            }
          >
            Negate
          </button>
        </div>
      )}
      <button type="button" className="ai-small-btn" onClick={stop} hidden />
    </div>
  );
}
