import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Copy, Plus, Trash2 } from 'lucide-react';
import type { Session } from '../engine/session';
import type { GameLibrary } from '../engine/gameplay/library';
import { librariesFor } from '../engine/gameplay/library';
import { isCallbackModule } from '../engine/callbackModule';
import {
  ENGINE_AI_DEFINITIONS,
  effectiveAiDefinitions,
  type ActionDefinition,
  type AiActionStep,
  type AiAgentDefaults,
  type AiDefinitions,
  type AiSituationDefinition,
  type AiTargetSpec,
  type BehaviourDefinition,
  type ConsiderationDefinition,
  type ConsiderationUse,
  type AiFactProviderDefinition,
  type PersonalityProfileDefinition,
} from '../engine/ai/definitions';
import type { NpcTraitBiases } from '../engine/ai/types';
import { rollNpcTraits } from '../engine/ai/mind';
import { availableAffordanceChannels } from '../engine/ai/affordances';
import { ConditionBuilder } from './AiConditionEditor';
import { ConsiderationEditor, defaultConsideration } from './AiConsiderationEditor';
import { DescriptionField, Entry, Num, Range } from './fields';
import { ResourcePicker, type PickerItem } from './ResourcePicker';

const TRAITS = ['greed', 'curiosity', 'industrious', 'courage', 'patience', 'teamwork'] as const;
const EMOTIONS = ['stress', 'excitement', 'frustration', 'boredom'] as const;

export function effectiveStudioAi(s: Session): AiDefinitions {
  let merged: AiDefinitions = {};
  for (const lib of librariesFor(s.zone) ?? []) {
    if (lib.ai) {
      const next: AiDefinitions = { ...merged };
      for (const key of Object.keys(lib.ai) as (keyof AiDefinitions)[]) {
        (next as Record<string, unknown>)[key] = {
          ...((merged as Record<string, Record<string, unknown>>)[key] ?? {}),
          ...(lib.ai[key] as Record<string, unknown>),
        };
      }
      merged = next;
    }
  }
  if (s.zone.ai) {
    for (const key of Object.keys(s.zone.ai) as (keyof AiDefinitions)[]) {
      (merged as Record<string, unknown>)[key] = {
        ...(((merged as Record<string, Record<string, unknown>>)[key]) ?? {}),
        ...(s.zone.ai[key] as Record<string, unknown>),
      };
    }
  }
  return effectiveAiDefinitions(merged);
}

function availableModules(s: Session): PickerItem[] {
  const scripts = new Map<string, string | undefined>();
  for (const lib of librariesFor(s.zone) ?? []) {
    for (const [id, script] of Object.entries(lib.scripts ?? {})) scripts.set(id, script.source);
  }
  for (const [id, script] of Object.entries(s.zone.scripts ?? {})) scripts.set(id, script.source);
  return [...scripts.keys()]
    .filter((id) => isCallbackModule(s.zone, id))
    .sort()
    .map((id) => ({ id, name: id, subtitle: 'server/shared Lua module', group: 'Lua modules' }));
}

function defaultTarget(kind: AiTargetSpec['kind']): AiTargetSpec {
  switch (kind) {
    case 'self':
      return { kind: 'self' };
    case 'entity':
      return { kind: 'entity', source: 'perceived', range: 18, stopDistance: 1.8 };
    case 'pointAroundSelf':
      return { kind: 'pointAroundSelf', minRadius: 2, maxRadius: 6 };
    case 'memory':
      return { kind: 'memory', mode: 'toward', distance: 4 };
    case 'stimulus':
      return { kind: 'stimulus', mode: 'toward', distance: 4 };
  }
}

function removeUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(removeUndefined);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry !== undefined) out[key] = removeUndefined(entry);
  }
  return out;
}

function clean<T extends Record<string, unknown>>(value: T): T {
  return removeUndefined(value) as T;
}

function StepEditor({
  s,
  step,
  onChange,
  onOpenScript,
}: {
  s: Session;
  step: AiActionStep;
  onChange: (next: AiActionStep) => void;
  onOpenScript?: (id: string) => void;
}) {
  const modules = useMemo(() => availableModules(s), [s.zone, s.version]);
  const update = (patch: Partial<AiActionStep>) => onChange({ ...step, ...patch } as AiActionStep);
  const timeout = 'timeoutSec' in step ? step.timeoutSec : undefined;
  return (
    <div className="ai-step-grid">
      {step.kind === 'navigate' && (
        <>
          <label>
            Navigate to
            <select value={step.to} onChange={(e) => update({ to: e.target.value as 'target' | 'targetPoint' })}>
              <option value="target">Resolved target entity/point</option>
              <option value="targetPoint">Target point</option>
            </select>
          </label>
          <Num label="Stop distance" value={step.stopDistance ?? 0.7} min={0} max={1000} step={0.1} set={(stopDistance) => update({ stopDistance })} />
          <Num label="Timeout (sec)" value={timeout ?? 0} min={0} max={3600} step={0.1} set={(value) => update({ timeoutSec: value > 0 ? value : undefined })} />
        </>
      )}
      {step.kind === 'face' && (
        <>
          <label>
            Face toward
            <select value={step.toward} onChange={(e) => update({ toward: e.target.value as 'target' | 'targetPoint' })}>
              <option value="target">Resolved target entity/point</option>
              <option value="targetPoint">Target point</option>
            </select>
          </label>
          <Num label="Yaw offset (°)" value={step.yawOffset ?? 0} min={-360} max={360} step={5} set={(yawOffset) => update({ yawOffset })} />
        </>
      )}
      {step.kind === 'animate' && (
        <>
          <Entry label="Animation clip/state ID" value={step.clip} save={(clip) => update({ clip })} placeholder="e.g. Hammer" />
          <Num label="Duration (sec)" value={step.durationSec ?? 0.5} min={0} max={3600} step={0.05} set={(durationSec) => update({ durationSec })} />
          <label className="ai-check"><input type="checkbox" checked={step.loop ?? false} onChange={(e) => update({ loop: e.target.checked || undefined })} /> Loop</label>
          <label className="ai-check"><input type="checkbox" checked={step.awaitCompletion ?? true} onChange={(e) => update({ awaitCompletion: e.target.checked ? undefined : false })} /> Await completion</label>
          <Num label="Timeout (sec)" value={timeout ?? 0} min={0} max={3600} step={0.1} set={(value) => update({ timeoutSec: value > 0 ? value : undefined })} />
          <p className="field-hint">Animation clips use the existing entity clip/state identifier. Awaited animations require a positive duration.</p>
        </>
      )}
      {step.kind === 'interact' && (
        <>
          <Entry label="Interaction ID" value={step.interaction ?? ''} save={(interaction) => update({ interaction: interaction || undefined })} placeholder="e.g. forge (required when multiple exist)" />
          <Num label="Timeout (sec)" value={timeout ?? 0} min={0} max={3600} step={0.1} set={(value) => update({ timeoutSec: value > 0 ? value : undefined })} />
        </>
      )}
      {step.kind === 'wait' && (
        <Num label="Wait seconds" value={step.seconds} min={0} max={3600} step={0.1} set={(seconds) => update({ seconds: Math.max(0.05, seconds) })} />
      )}
      {step.kind === 'lua' && (
        <>
          <ResourcePicker
            label="Lua module"
            value={step.module}
            items={modules}
            placeholder="Choose callback module"
            emptyText="No server/shared callback modules in this scope."
            onChange={(module) => module && update({ module })}
          />
          <Entry label="Export function" value={step.export} save={(exportName) => update({ export: exportName || 'run' })} placeholder="run" />
          <Entry
            label="Arguments JSON"
            value={JSON.stringify(step.args ?? {})}
            save={(raw) => {
              try {
                const parsed = JSON.parse(raw || '{}') as Record<string, string | number | boolean>;
                update({ args: parsed });
              } catch {
                update({ args: {} });
              }
            }}
            placeholder='{"count": 1}'
          />
          <Num label="Timeout (sec)" value={timeout ?? 1} min={0} max={3600} step={0.1} set={(value) => update({ timeoutSec: value > 0 ? value : 1 })} />
          {onOpenScript && step.module && (
            <button type="button" className="ai-small-btn" onClick={() => onOpenScript(step.module!)}>
              Open module in Lua
            </button>
          )}
        </>
      )}
    </div>
  );
}

function ConsiderationUseEditor({
  s,
  use,
  considerations,
  onChange,
  onSaveReusable,
}: {
  s: Session;
  use: ConsiderationUse;
  considerations: readonly { id: string; label: string }[];
  onChange: (next: ConsiderationUse | undefined) => void;
  onSaveReusable?: (def: ConsiderationDefinition) => Promise<string | undefined>;
}) {
  const isRef = 'ref' in use;
  return (
    <div className="ai-consideration-use">
      <div className="ai-condition-row">
        <label>
          Consideration form
          <select
            value={isRef ? 'ref' : 'inline'}
            onChange={(event) => {
              if (event.target.value === 'ref') {
                onChange({ ref: considerations[0]?.id ?? '', weight: undefined });
              } else {
                onChange(defaultConsideration());
              }
            }}
          >
            <option value="ref">Reusable definition</option>
            <option value="inline">Inline consideration</option>
          </select>
        </label>
        {isRef ? (
          <>
            <label>
              Reusable consideration
              <select
                value={use.ref}
                onChange={(event) => onChange({ ...use, ref: event.target.value })}
              >
                {considerations.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label} ({entry.id})
                  </option>
                ))}
                {!considerations.some((entry) => entry.id === use.ref) && (
                  <option value={use.ref}>{use.ref || '(choose)'}</option>
                )}
              </select>
            </label>
            <Num
              label="Per-use weight multiplier"
              value={use.weight ?? 1}
              min={0}
              max={10000}
              step={0.1}
              set={(weight) => onChange(weight === 1 ? { ref: use.ref } : { ref: use.ref, weight })}
            />
            <p className="field-hint">Reference edits update every action using this reusable definition. The per-use multiplier scales this action only.</p>
          </>
        ) : (
          <>
            <ConsiderationEditor s={s} value={use as ConsiderationDefinition} onChange={(next) => onChange(next)} />
            {onSaveReusable && (
              <button
                type="button"
                className="ai-small-btn"
                onClick={() => {
                  void onSaveReusable(use as ConsiderationDefinition).then((id) => {
                    if (id) onChange({ ref: id });
                  });
                }}
              >
                Save as reusable consideration
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="ai-icon-action"
          aria-label="Remove consideration"
          onClick={() => onChange(undefined)}
        >
          <Trash2 />
        </button>
      </div>
    </div>
  );
}

export function ActionEditor({
  s,
  value,
  onChange,
  onOpenDefinition,
  onOpenScript,
  onCreateConsideration,
}: {
  s: Session;
  value: ActionDefinition;
  onChange: (next: ActionDefinition) => void;
  onOpenDefinition: (kind: 'considerations' | 'actions' | 'behaviours', id: string) => void;
  onOpenScript?: (id: string) => void;
  onCreateConsideration?: (definition: ConsiderationDefinition) => Promise<string | undefined>;
}) {
  const [subtab, setSubtab] = useState<'target' | 'eligibility' | 'scoring' | 'steps' | 'interruption'>('target');
  const effective = useMemo(() => effectiveStudioAi(s), [s.zone.ai, s.zone.libraryRefs, s.version]);
  const considerationOptions = useMemo(
    () =>
      Object.entries({ ...(ENGINE_AI_DEFINITIONS.considerations ?? {}), ...(effective.considerations ?? {}) }).map(
        ([id, def]) => ({ id, label: def.name?.trim() || id, builtin: Object.hasOwn(ENGINE_AI_DEFINITIONS.considerations ?? {}, id) }),
      ),
    [effective],
  );
  const update = (patch: Partial<ActionDefinition>) => onChange(clean({ ...value, ...patch }) as ActionDefinition);
  const target = value.target;
  const targetKinds: AiTargetSpec['kind'][] = ['self', 'entity', 'pointAroundSelf', 'memory', 'stimulus'];
  const scoring = value.scoring ?? { base: 10, considerations: [] };
  const steps = value.steps ?? [];
  const interruption = value.interruption;

  return (
    <div className="ai-action-editor">
      <div className="rpg-subtabs" role="tablist" aria-label="Action authoring sections">
        {(
          [
            ['target', 'Target'],
            ['eligibility', 'Eligibility'],
            ['scoring', 'Scoring'],
            ['steps', `Steps (${steps.length})`],
            ['interruption', 'Interruption'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={subtab === id}
            className={subtab === id ? 'active' : ''}
            onClick={() => setSubtab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {subtab === 'target' && (
        <div className="ai-editor-section">
          <div className="ai-record-fields">
            <label>
              Target form
              <select
                aria-label="Action target kind"
                value={target.kind}
                onChange={(event) => update({ target: defaultTarget(event.target.value as AiTargetSpec['kind']) })}
              >
                {targetKinds.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </select>
            </label>
            {target.kind === 'self' && <p className="field-hint">The agent acts on itself; scoring context can still read self affordances and traits.</p>}
            {target.kind === 'entity' && (
              <>
                <label>
                  Target source
                  <select value={target.source ?? 'perceived'} onChange={(e) => update({ target: { ...target, source: e.target.value as 'perceived' | 'remembered' } })}>
                    <option value="perceived">Currently perceived entities</option>
                    <option value="remembered">Remembered entities</option>
                  </select>
                </label>
                <Num label="Search range" value={target.range} min={0} max={1000} step={1} set={(range) => update({ target: { ...target, range } })} />
                <Num label="Stop distance" value={target.stopDistance ?? 1.8} min={0} max={1000} step={0.1} set={(stopDistance) => update({ target: { ...target, stopDistance } })} />
                <p className="field-hint">Perceived targets come from bounded entity memory updated by perception. Nearest valid targets are selected up to the runtime target cap.</p>
              </>
            )}
            {target.kind === 'pointAroundSelf' && (
              <>
                <Num label="Minimum radius" value={target.minRadius ?? 0} min={0} max={1000} step={0.5} set={(minRadius) => update({ target: { ...target, minRadius } })} />
                <Num label="Maximum radius" value={target.maxRadius} min={0} max={1000} step={0.5} set={(maxRadius) => update({ target: { ...target, maxRadius } })} />
              </>
            )}
            {(target.kind === 'memory' || target.kind === 'stimulus') && (
              <>
                <label>
                  Direction
                  <select value={target.mode} onChange={(e) => update({ target: { ...target, mode: e.target.value as 'toward' | 'away' } })}>
                    <option value="toward">Toward memory/stimulus</option>
                    <option value="away">Away from memory/stimulus</option>
                  </select>
                </label>
                <Entry label="Tag filter" value={target.tag ?? ''} save={(tag) => update({ target: { ...target, tag: tag || undefined } })} placeholder="e.g. threat" />
                <Num
                  label={target.kind === 'memory' ? 'Minimum salience' : 'Minimum intensity'}
                  value={(target.kind === 'memory' ? target.minSalience : target.minIntensity) ?? 0}
                  min={0}
                  max={1}
                  step={0.05}
                  set={(v) =>
                    update({
                      target:
                        target.kind === 'memory'
                          ? { ...target, minSalience: v > 0 ? v : undefined }
                          : { ...target, minIntensity: v > 0 ? v : undefined },
                    })
                  }
                />
                <Num label="Offset distance" value={target.distance ?? 4} min={0} max={1000} step={0.5} set={(distance) => update({ target: { ...target, distance } })} />
              </>
            )}
          </div>
        </div>
      )}
      {subtab === 'eligibility' && (
        <div className="ai-editor-section">
          <div className="ai-section-head">
            <h3>Eligibility gate</h3>
            <small>Hard gate evaluated before utility scoring; missing facts never pass comparisons.</small>
          </div>
          <ConditionBuilder
            s={s}
            label="Eligibility condition"
            value={value.eligibility}
            onChange={(eligibility) => update({ eligibility })}
          />
          {!value.eligibility && <p className="field-hint">No eligibility condition: eligible whenever a target exists.</p>}
        </div>
      )}
      {subtab === 'scoring' && (
        <div className="ai-editor-section">
          <div className="ai-record-fields">
            <Num label="Base score" value={scoring.base} min={-100000} max={100000} step={1} set={(base) => update({ scoring: { ...scoring, base } })} />
          </div>
          <div className="ai-section-head">
            <h3>Considerations</h3>
            <small>{scoring.considerations.length} configured · consideration weights scale their contributions; a package action weight of 0 excludes the action.</small>
          </div>
          {scoring.considerations.map((use, index) => (
            <div className="ai-assigned-row" key={index}>
              <span className="ai-assigned-index">{index + 1}</span>
              <div className="ai-assigned-main">
                <ConsiderationUseEditor
                  s={s}
                  use={use}
                  considerations={considerationOptions}
                  onChange={(next) => {
                    const list = [...scoring.considerations];
                    if (!next) list.splice(index, 1);
                    else list[index] = next;
                    update({ scoring: { ...scoring, considerations: list } });
                  }}
                  onSaveReusable={onCreateConsideration}
                />
                {'ref' in use && (
                  <button type="button" className="ai-link ai-small-btn" onClick={() => onOpenDefinition('considerations', use.ref)}>
                    Open reusable definition
                  </button>
                )}
              </div>
            </div>
          ))}
          <div className="ai-condition-row">
            <button
              type="button"
              className="ai-small-btn"
              disabled={scoring.considerations.length >= 32}
              onClick={() =>
                update({
                  scoring: {
                    ...scoring,
                    considerations: [...scoring.considerations, considerationOptions[0] ? { ref: considerationOptions[0].id } : defaultConsideration()],
                  },
                })
              }
            >
              <Plus /> Add reusable consideration
            </button>
            <button
              type="button"
              className="ai-small-btn"
              disabled={scoring.considerations.length >= 32}
              onClick={() => update({ scoring: { ...scoring, considerations: [...scoring.considerations, defaultConsideration()] } })}
            >
              <Plus /> Add inline consideration
            </button>
          </div>
        </div>
      )}
      {subtab === 'steps' && (
        <div className="ai-editor-section">
          <div className="ai-section-head">
            <h3>Ordered execution steps</h3>
            <small>{steps.length} / 32 · steps run sequentially with per-step timeouts and token-scoped completion.</small>
          </div>
          {steps.map((step, index) => (
            <div className="ai-step-card" key={index}>
              <div className="ai-condition-row">
                <span className="ai-assigned-index">{index + 1}</span>
                <strong>{step.kind}</strong>
                <select
                  aria-label={`Step ${index + 1} kind`}
                  value={step.kind}
                  onChange={(event) => {
                    const kind = event.target.value as AiActionStep['kind'];
                    const next: AiActionStep =
                      kind === 'navigate' ? { kind, to: 'target' }
                        : kind === 'face' ? { kind, toward: 'target' }
                        : kind === 'animate' ? { kind, clip: 'idle', durationSec: 0.5 }
                        : kind === 'interact' ? { kind }
                        : kind === 'wait' ? { kind, seconds: 0.5 }
                        : { kind: 'lua', module: availableModules(s)[0]?.id ?? '', export: 'run' };
                    const list = [...steps];
                    list[index] = next;
                    update({ steps: list });
                  }}
                >
                  {['navigate', 'face', 'animate', 'interact', 'wait', 'lua'].map((kind) => (
                    <option key={kind} value={kind}>{kind}</option>
                  ))}
                </select>
                <button type="button" className="ai-icon-action" aria-label={`Move step ${index + 1} up`} disabled={index === 0} onClick={() => {
                  const list = [...steps]; [list[index - 1], list[index]] = [list[index], list[index - 1]]; update({ steps: list });
                }}><ChevronUp /></button>
                <button type="button" className="ai-icon-action" aria-label={`Move step ${index + 1} down`} disabled={index === steps.length - 1} onClick={() => {
                  const list = [...steps]; [list[index + 1], list[index]] = [list[index], list[index + 1]]; update({ steps: list });
                }}><ChevronDown /></button>
                <button type="button" className="ai-icon-action" aria-label={`Duplicate step ${index + 1}`} onClick={() => {
                  const list = [...steps]; list.splice(index + 1, 0, structuredClone(step)); update({ steps: list });
                }}><Copy /></button>
                <button type="button" className="ai-icon-action" aria-label={`Remove step ${index + 1}`} onClick={() => update({ steps: steps.filter((_, i) => i !== index) })}><Trash2 /></button>
              </div>
              <StepEditor
                s={s}
                step={step}
                onOpenScript={onOpenScript}
                onChange={(next) => {
                  const list = [...steps];
                  list[index] = next;
                  update({ steps: list });
                }}
              />
            </div>
          ))}
          <button
            type="button"
            className="ai-small-btn"
            disabled={steps.length >= 32}
            onClick={() => update({ steps: [...steps, { kind: 'wait', seconds: 0.5 }] })}
          >
            <Plus /> Add execution step
          </button>
        </div>
      )}
      {subtab === 'interruption' && (
        <div className="ai-editor-section">
          <div className="ai-section-head">
            <h3>Reactive interruption and lifecycle</h3>
            <small>Interruption is policy-driven; completion, failure and replacement are distinct outcomes.</small>
          </div>
          <div className="ai-record-fields">
            <label className="ai-check">
              <input
                type="checkbox"
                checked={interruption?.allowInterruption ?? false}
                onChange={(event) => update({ interruption: clean({ ...(interruption ?? {}), allowInterruption: event.target.checked || undefined }) })}
              />
              Permit replacement by a significantly better action
            </label>
            <Num label="Switch score threshold" value={interruption?.switchThreshold ?? 0} min={0} max={1000} step={0.5} set={(switchThreshold) => update({ interruption: clean({ ...(interruption ?? {}), switchThreshold: switchThreshold || undefined }) })} />
            <Num label="Reevaluation cadence (sec)" value={interruption?.reevaluateAfterSec ?? 0.5} min={0.05} max={3600} step={0.05} set={(reevaluateAfterSec) => update({ interruption: clean({ ...(interruption ?? {}), reevaluateAfterSec }) })} />
            <Num label="Action cooldown (sec)" value={value.cooldownSec ?? 0} min={0} max={3600} step={0.1} set={(cooldownSec) => update({ cooldownSec: cooldownSec > 0 ? cooldownSec : undefined })} />
            <Num label="Maximum duration (sec)" value={value.maxDurationSec ?? 0} min={0} max={3600} step={0.1} set={(maxDurationSec) => update({ maxDurationSec: maxDurationSec > 0 ? maxDurationSec : undefined })} />
          </div>
          <div className="ai-section-head">
            <h3>Cancellation condition</h3>
            <small>Evaluated at the bounded reevaluation cadence while this action is active.</small>
          </div>
          <ConditionBuilder
            s={s}
            label="Cancellation condition"
            value={interruption?.cancelWhen}
            onChange={(cancelWhen) => update({ interruption: clean({ ...(interruption ?? {}), cancelWhen }) })}
          />
          <p className="field-hint">Completion finishes the action normally; failure reports a step/timeout error; policy interruption cancels the action when a cancel condition holds or a better eligible action exceeds the threshold.</p>
        </div>
      )}
    </div>
  );
}

export function BehaviourEditor({
  s,
  value,
  onChange,
  onOpenDefinition,
}: {
  s: Session;
  value: BehaviourDefinition;
  onChange: (next: BehaviourDefinition) => void;
  onOpenDefinition: (kind: 'actions' | 'personalities' | 'situations', id: string) => void;
}) {
  const effective = useMemo(() => effectiveStudioAi(s), [s.zone.ai, s.zone.libraryRefs, s.version]);
  const update = (patch: Partial<BehaviourDefinition>) => onChange(clean({ ...value, ...patch }) as BehaviourDefinition);
  const personalityItems = useMemo(
    () =>
      Object.entries({ ...(ENGINE_AI_DEFINITIONS.personalities ?? {}), ...(effective.personalities ?? {}) }).map(([id, def]) => ({
        id,
        name: def.name?.trim() || id,
        subtitle: def.description || 'Reusable personality profile',
        group: 'Personalities',
      })),
    [effective],
  );
  const actionItems = useMemo(
    () =>
      Object.entries({ ...(ENGINE_AI_DEFINITIONS.actions ?? {}), ...(effective.actions ?? {}) }).map(([id, def]) => ({
        id,
        name: def.name?.trim() || id,
        subtitle: def.target.kind,
        group: 'Actions',
      })),
    [effective],
  );
  const situationItems = useMemo(
    () =>
      Object.entries({ ...(ENGINE_AI_DEFINITIONS.situations ?? {}), ...(effective.situations ?? {}) }).map(([id, def]) => ({
        id,
        name: def.name?.trim() || id,
        subtitle: 'Situation membership',
        group: 'Situations',
      })),
    [effective],
  );
  const actions = value.actions ?? [];
  const addableActions = actionItems.filter((item) => !actions.some((binding) => binding.action === item.id));
  const updateDefault = (patch: Partial<AiAgentDefaults>) => update({ defaults: clean({ ...(value.defaults ?? {}), ...patch }) });
  return (
    <div className="ai-editor-section">
      <div className="ai-record-fields">
        <ResourcePicker
          label="Default personality"
          value={value.defaultPersonality ?? undefined}
          items={personalityItems}
          placeholder="Inherit / none"
          onChange={(id) => update({ defaultPersonality: id ?? undefined })}
        />
      </div>
      <div className="ai-section-head">
        <h3>Action membership</h3>
        <small>Assign actions with package weights. Weight 0 excludes the action from candidate generation.</small>
      </div>
      {actions.map((binding, index) => (
        <div className="ai-assigned-row" key={binding.action}>
          <span className="ai-assigned-index">{index + 1}</span>
          <div className="ai-assigned-main">
            <button type="button" className="ai-link" onClick={() => onOpenDefinition('actions', binding.action)}>
              {effective.actions?.[binding.action]?.name?.trim() || binding.action}
            </button>
            <code>{binding.action}</code>
          </div>
          <Num
            label="Weight"
            value={binding.weight ?? 1}
            min={0}
            max={10000}
            step={0.1}
            set={(weight) => {
              const list = [...actions];
              list[index] = weight === 1 ? { action: binding.action } : { action: binding.action, weight };
              update({ actions: list });
            }}
          />
          {binding.weight === 0 && <span className="ai-badge custom">excluded</span>}
          <button
            type="button"
            className="ai-icon-action"
            aria-label={`Remove action ${binding.action}`}
            onClick={() => update({ actions: actions.filter((_, i) => i !== index) })}
          >
            <Trash2 />
          </button>
        </div>
      ))}
      <div className="ai-add-channel-row">
        <ResourcePicker
          compact
          label="Add action"
          value={undefined}
          items={addableActions}
          placeholder="Choose action to assign…"
          clearable={false}
          emptyText="All available actions are assigned."
          onChange={(action) => {
            if (!action) return;
            update({ actions: [...actions, { action }] });
          }}
        />
      </div>
      <div className="ai-section-head">
        <h3>Situation membership</h3>
        <small>Only listed situations are selected for this package when the list is present.</small>
      </div>
      <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
        {(value.situations ?? []).map((id) => (
          <button
            key={id}
            type="button"
            className="ai-usage-chip"
            onClick={() => onOpenDefinition('situations', id)}
            title="Open situation"
          >
            {effective.situations?.[id]?.name?.trim() || id}
          </button>
        ))}
        {(value.situations ?? []).length === 0 && <span className="field-hint">All active situations available to the agent.</span>}
      </div>
      <div className="ai-add-channel-row">
        <ResourcePicker
          compact
          label="Add situation membership"
          value={undefined}
          items={situationItems.filter((item) => !(value.situations ?? []).includes(item.id))}
          placeholder="Choose situation…"
          clearable={false}
          onChange={(id) => {
            if (!id) return;
            update({ situations: [...(value.situations ?? []), id] });
          }}
        />
      </div>
      <div className="ai-section-head">
        <h3>Operational defaults</h3>
        <small>Applied after engine defaults and before RPG archetype/entity overrides.</small>
      </div>
      <div className="ai-default-grid">
        <Entry label="Dialogue role" value={value.defaults?.dialogueRole ?? ''} save={(dialogueRole) => updateDefault({ dialogueRole: dialogueRole || undefined })} />
        <Entry label="Social ID" value={value.defaults?.socialId ?? ''} save={(socialId) => updateDefault({ socialId: socialId || undefined })} />
        <Num label="Sight radius" value={value.defaults?.sightRadius ?? 18} min={1} max={1000} step={1} set={(sightRadius) => updateDefault({ sightRadius })} />
        <Num label="Hearing radius" value={value.defaults?.hearingRadius ?? 28} min={1} max={1000} step={1} set={(hearingRadius) => updateDefault({ hearingRadius })} />
        <Num label="Move speed" value={value.defaults?.moveSpeed ?? 3.6} min={0.1} max={1000} step={0.1} set={(moveSpeed) => updateDefault({ moveSpeed })} />
        <Entry label="Movement profile" value={value.defaults?.movementProfile ?? ''} save={(movementProfile) => updateDefault({ movementProfile: movementProfile || undefined })} />
        <Num label="Decision cooldown" value={value.defaults?.decisionCooldown ?? 1.6} min={0.05} max={3600} step={0.05} set={(decisionCooldown) => updateDefault({ decisionCooldown })} />
        <Num label="Softmax temperature" value={value.defaults?.softmaxTemperature ?? 1} min={0.01} max={1000} step={0.05} set={(softmaxTemperature) => updateDefault({ softmaxTemperature })} />
        <label className="ai-check">
          <input type="checkbox" checked={value.defaults?.conspicuous ?? false} onChange={(e) => updateDefault({ conspicuous: e.target.checked || undefined })} />
          Conspicuous
        </label>
        <label className="ai-check">
          <input type="checkbox" checked={value.defaults?.useBuiltInLocomotion ?? true} onChange={(e) => updateDefault({ useBuiltInLocomotion: e.target.checked })} />
          Use built-in navigation locomotion
        </label>
      </div>
      <p className="field-hint">
        Package preview: {actions.length} action binding{actions.length === 1 ? '' : 's'} · {actions.filter((a) => (a.weight ?? 1) <= 0).length} excluded · default personality {value.defaultPersonality || 'inherited'} · {(value.situations ?? []).length || 'all'} situation memberships.
      </p>
    </div>
  );
}

export function PersonalityEditor({
  s,
  value,
  onChange,
}: {
  s: Session;
  value: PersonalityProfileDefinition;
  onChange: (next: PersonalityProfileDefinition) => void;
}) {
  const [sample, setSample] = useState(() => rollNpcTraits(value.traitBiases ?? {}, Math.random, value.variation ?? 1));
  const update = (patch: Partial<PersonalityProfileDefinition>) => onChange(clean({ ...value, ...patch }) as PersonalityProfileDefinition);
  const biases = value.traitBiases ?? {};
  return (
    <div className="ai-editor-section">
      <div className="ai-record-fields">
        <Range label="Procedural variation" value={value.variation ?? 1} min={0} max={2} step={0.05} set={(variation) => update({ variation })} />
      </div>
      <p className="field-hint">
        Engine trait defaults are 0–100. Biases shift the roll per trait; variation 0 disables spread, 1 is
        the standard spread. Stored NPC traits are never rerolled by previewing this profile.
      </p>
      <div className="ai-default-grid">
        {TRAITS.map((trait) => (
          <Num
            key={trait}
            label={`${trait} bias`}
            value={biases[trait] ?? 0}
            min={-50}
            max={50}
            step={5}
            set={(bias) => update({ traitBiases: clean({ ...biases, [trait]: bias || undefined }) as NpcTraitBiases })}
          />
        ))}
      </div>
      <div className="ai-section-head">
        <h3>Sample resolved personality</h3>
        <small>Representative roll using actual engine trait resolution.</small>
      </div>
      <div className="ai-preview-values">
        {TRAITS.map((trait) => (
          <span key={trait}>
            {trait} <strong>{sample[trait].toFixed(0)}</strong>
          </span>
        ))}
      </div>
      <button type="button" className="ai-small-btn" onClick={() => setSample(rollNpcTraits(biases, Math.random, value.variation ?? 1))}>
        Roll another sample
      </button>
      <p className="field-hint">This preview is transient and does not write entity traits or persistent mind state.</p>
    </div>
  );
}

export function SituationEditor({
  s,
  value,
  onChange,
}: {
  s: Session;
  value: AiSituationDefinition;
  onChange: (next: AiSituationDefinition) => void;
}) {
  const update = (patch: Partial<AiSituationDefinition>) => onChange(clean({ ...value, ...patch }) as AiSituationDefinition);
  const appraisal = value.appraisal ?? {};
  const updateAppraisal = (phase: 'enter' | 'tick', emotion: (typeof EMOTIONS)[number], delta: number) => {
    const nextPhase = clean({ ...(appraisal[phase] ?? {}), [emotion]: delta || undefined });
    update({
      appraisal: clean({
        ...appraisal,
        [phase]: Object.keys(nextPhase).length ? nextPhase : undefined,
      }),
    });
  };
  return (
    <div className="ai-editor-section">
      <div className="ai-default-grid">
        <Num label="Priority" value={value.priority ?? 30} min={-10000} max={10000} step={1} set={(priority) => update({ priority })} />
        <Num label="Minimum duration (sec)" value={value.minDuration ?? 0} min={0} max={3600} step={0.1} set={(minDuration) => update({ minDuration })} />
        <Num label="Cooldown (sec)" value={value.cooldown ?? 0} min={0} max={3600} step={0.1} set={(cooldown) => update({ cooldown })} />
      </div>
      <div className="ai-section-head">
        <h3>Entry condition</h3>
        <small>Evaluated against agent facts, resolved affordances, memory and situations.</small>
      </div>
      <ConditionBuilder s={s} label="Entry condition" value={value.when} onChange={(when) => update({ when })} />
      <div className="ai-section-head">
        <h3>Exit condition</h3>
      </div>
      <ConditionBuilder s={s} label="Exit condition" value={value.exit} onChange={(exit) => update({ exit })} />
      <div className="ai-section-head">
        <h3>Emotional appraisal</h3>
        <small>Applied to the agent mind on entry and while active each tick.</small>
      </div>
      {(['enter', 'tick'] as const).map((phase) => (
        <div key={phase}>
          <strong>{phase === 'enter' ? 'On enter' : 'Per tick'}</strong>
          <div className="ai-default-grid">
            {EMOTIONS.map((emotion) => (
              <Num
                key={emotion}
                label={emotion}
                value={appraisal[phase]?.[emotion] ?? 0}
                min={-1000}
                max={1000}
                step={0.05}
                set={(delta) => updateAppraisal(phase, emotion, delta)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function FactProviderEditor({
  s,
  value,
  onChange,
  onOpenScript,
}: {
  s: Session;
  value: AiFactProviderDefinition;
  onChange: (next: AiFactProviderDefinition) => void;
  onOpenScript?: (id: string) => void;
}) {
  const modules = useMemo(() => availableModules(s), [s.zone, s.version, s.zone.libraryRefs]);
  const update = (patch: Partial<AiFactProviderDefinition>) => onChange(clean({ ...value, ...patch }) as AiFactProviderDefinition);
  return (
    <div className="ai-editor-section">
      <div className="ai-record-fields">
        <ResourcePicker
          label="Lua module"
          value={value.module}
          items={modules}
          placeholder="Choose a callback module"
          emptyText="Create a server/shared Lua module first."
          onChange={(module) => module && update({ module })}
        />
        <Entry label="Export function" value={value.export} save={(exportName) => update({ export: exportName || 'fact' })} placeholder="fact" />
        <Num label="Timeout (sec, max 0.2)" value={value.timeoutSec ?? 0.1} min={0.01} max={0.2} step={0.01} set={(timeoutSec) => update({ timeoutSec })} />
      </div>
      <div className="ai-readonly-note">
        <strong>Pure read-only fact context</strong>
        <p>
          Fact providers run in a dedicated pure Lua environment with no World, Net, Clock, require,
          timers, metatables, GUI or mutation APIs. The callback receives a bounded immutable snapshot:
          requested key, agent traits/emotion/hp/affordances/situations, target point/affordances/tags,
          bounded memory entities/episodes/acquaintances, world terrain summary and already-resolved primitive
          facts. Return a finite number, string, boolean, or nil for missing. String output is capped at 512 bytes.
          Fact calls are capped per decision and cached per agent/action/target.
        </p>
      </div>
      {onOpenScript && value.module && (
        <button type="button" className="ai-small-btn" onClick={() => onOpenScript(value.module)}>
          Open module in Lua
        </button>
      )}
    </div>
  );
}

export { TRAITS, EMOTIONS };
