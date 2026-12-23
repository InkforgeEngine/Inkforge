import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { Session } from '../engine/session';
import type {
  AiConsiderationInput,
  AiConsiderationTerm,
  AiResponseCurve,
  ConsiderationDefinition,
} from '../engine/ai/definitions';
import {
  evaluateConsiderationDefinition,
  normalizeResponseCurve,
  type ConsiderationContext,
} from '../engine/ai/evaluation';
import { FactBag } from '../engine/ai/factBag';
import { availableAffordanceChannels } from '../engine/ai/affordances';
import { availableAiFacts } from './AiConditionEditor';

const TRAITS = ['greed', 'curiosity', 'industrious', 'courage', 'patience', 'teamwork'] as const;
const EMOTIONS = ['stress', 'excitement', 'frustration', 'boredom'] as const;

function defaultInput(): AiConsiderationInput {
  return { source: 'affordance', channel: 'comfort' };
}

function defaultTerm(): AiConsiderationTerm {
  return { input: defaultInput(), range: [0, 1], curve: { type: 'linear' } };
}

function sampleFor(term: AiConsiderationTerm, fallback = 0.5): number {
  const [lo, hi] = term.range;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return 0;
  return lo + (hi - lo) * fallback;
}

function setInputSample(ctx: ConsiderationContext, input: AiConsiderationInput, sample: number): void {
  switch (input.source) {
    case 'trait':
      ctx.traits[input.trait] = sample;
      break;
    case 'emotion':
      ctx.emotion[input.emotion] = sample;
      break;
    case 'affordance':
      ctx.targetAffordances[input.channel] = sample;
      break;
    case 'distance':
      ctx.distance = sample;
      break;
    case 'health':
      ctx.hpRatio = sample;
      break;
    case 'memory':
      if (input.metric === 'salience' && ctx.memory) ctx.memory.salience = sample;
      else if (ctx.memory) ctx.memory.at = ctx.now - sample;
      break;
    case 'fact':
      ctx.facts.set(input.key, sample);
      break;
    case 'constant':
      break;
  }
}

function baseContext(): ConsiderationContext {
  return {
    traits: { greed: 50, curiosity: 50, industrious: 50, courage: 50, patience: 50, teamwork: 50 },
    emotion: { stress: 0.2, excitement: 0.2, frustration: 0.2, boredom: 0.2 },
    hpRatio: 1,
    distance: 0,
    targetAffordances: {},
    memory: { at: 0, kind: 'preview', salience: 0.5, tags: [] },
    facts: new FactBag(),
    now: 10,
  };
}

function evaluatePreview(def: ConsiderationDefinition, samples: number[]): {
  contribution: number;
  combined: number;
  missing: boolean;
} {
  const ctx = baseContext();
  def.terms.forEach((term, index) => {
    setInputSample(ctx, term.input, samples[index] ?? sampleFor(term));
  });
  const result = evaluateConsiderationDefinition(def, ctx, { breakdown: true });
  return {
    contribution: result.contribution,
    combined: result.breakdown?.combined ?? 0,
    missing: result.breakdown?.missing ?? false,
  };
}

function CurveEditor({
  curve,
  onChange,
}: {
  curve: AiResponseCurve;
  onChange: (curve: AiResponseCurve) => void;
}) {
  return (
    <>
      <select
        aria-label="Response curve"
        value={curve.type}
        onChange={(event) => {
          const type = event.target.value as AiResponseCurve['type'];
          if (type === 'threshold') onChange({ type, threshold: 0.5, below: 0, above: 1 });
          else if (type === 'power') onChange({ type, exponent: 2 });
          else onChange({ type } as AiResponseCurve);
        }}
      >
        <option value="linear">Linear</option>
        <option value="inverse">Inverse</option>
        <option value="threshold">Threshold</option>
        <option value="power">Power</option>
        <option value="smoothstep">Smoothstep</option>
      </select>
      {curve.type === 'threshold' && (
        <>
          <label>
            Threshold
            <input
              aria-label="Curve threshold"
              type="number"
              step="0.05"
              value={curve.threshold}
              onChange={(event) => onChange({ ...curve, threshold: Number(event.target.value) || 0 })}
            />
          </label>
          <label>
            Below
            <input
              aria-label="Curve below"
              type="number"
              step="0.05"
              value={curve.below ?? 0}
              onChange={(event) => onChange({ ...curve, below: Number(event.target.value) || 0 })}
            />
          </label>
          <label>
            Above
            <input
              aria-label="Curve above"
              type="number"
              step="0.05"
              value={curve.above ?? 1}
              onChange={(event) => onChange({ ...curve, above: Number(event.target.value) || 0 })}
            />
          </label>
        </>
      )}
      {curve.type === 'power' && (
        <label>
          Exponent
          <input
            aria-label="Curve exponent"
            type="number"
            step="0.1"
            value={curve.exponent}
            onChange={(event) => onChange({ ...curve, exponent: Number(event.target.value) || 0 })}
          />
        </label>
      )}
    </>
  );
}

function InputEditor({
  s,
  input,
  onChange,
}: {
  s: Session;
  input: AiConsiderationInput;
  onChange: (input: AiConsiderationInput) => void;
}) {
  const channels = availableAffordanceChannels(s.zone);
  const facts = availableAiFacts(s);
  return (
    <>
      <select
        aria-label="Consideration input source"
        value={input.source}
        onChange={(event) => {
          const source = event.target.value as AiConsiderationInput['source'];
          if (source === 'trait') onChange({ source, trait: 'greed' });
          else if (source === 'emotion') onChange({ source, emotion: 'stress' });
          else if (source === 'affordance') onChange({ source, channel: channels[0]?.id ?? 'comfort' });
          else if (source === 'memory') onChange({ source, metric: 'salience' });
          else if (source === 'fact') onChange({ source, key: facts[0]?.id ?? 'self.hpRatio' });
          else if (source === 'constant') onChange({ source, value: 1 });
          else onChange({ source } as AiConsiderationInput);
        }}
      >
        <option value="affordance">Target affordance channel</option>
        <option value="trait">Personality trait</option>
        <option value="emotion">Emotion</option>
        <option value="distance">Target distance</option>
        <option value="health">Health ratio</option>
        <option value="memory">Memory</option>
        <option value="fact">Fact</option>
        <option value="constant">Constant</option>
      </select>
      {input.source === 'trait' && (
        <select
          aria-label="Trait input"
          value={input.trait}
          onChange={(event) => onChange({ source: 'trait', trait: event.target.value as typeof input.trait })}
        >
          {TRAITS.map((trait) => (
            <option key={trait} value={trait}>
              {trait}
            </option>
          ))}
        </select>
      )}
      {input.source === 'emotion' && (
        <select
          aria-label="Emotion input"
          value={input.emotion}
          onChange={(event) =>
            onChange({ source: 'emotion', emotion: event.target.value as typeof input.emotion })
          }
        >
          {EMOTIONS.map((emotion) => (
            <option key={emotion} value={emotion}>
              {emotion}
            </option>
          ))}
        </select>
      )}
      {input.source === 'affordance' && (
        <select
          aria-label="Affordance channel input"
          value={input.channel}
          onChange={(event) => onChange({ source: 'affordance', channel: event.target.value })}
        >
          {channels.map((channel) => (
            <option key={channel.id} value={channel.id}>
              {channel.name} ({channel.id})
            </option>
          ))}
          {!channels.some((channel) => channel.id === input.channel) && (
            <option value={input.channel}>{input.channel}</option>
          )}
        </select>
      )}
      {input.source === 'memory' && (
        <select
          aria-label="Memory metric"
          value={input.metric}
          onChange={(event) => onChange({ source: 'memory', metric: event.target.value as 'salience' | 'age' })}
        >
          <option value="salience">Salience</option>
          <option value="age">Age</option>
        </select>
      )}
      {input.source === 'fact' && (
        <select
          aria-label="Fact input"
          value={input.key}
          onChange={(event) => onChange({ source: 'fact', key: event.target.value })}
        >
          {facts.map((fact) => (
            <option key={fact.id} value={fact.id}>
              {fact.name} ({fact.id})
            </option>
          ))}
          {!facts.some((fact) => fact.id === input.key) && <option value={input.key}>{input.key}</option>}
        </select>
      )}
      {input.source === 'constant' && (
        <input
          aria-label="Constant value"
          type="number"
          step="any"
          value={input.value}
          onChange={(event) => onChange({ source: 'constant', value: Number(event.target.value) || 0 })}
        />
      )}
    </>
  );
}

export function ConsiderationEditor({
  s,
  value,
  onChange,
  compact = false,
}: {
  s: Session;
  value: ConsiderationDefinition;
  onChange: (next: ConsiderationDefinition) => void;
  compact?: boolean;
}) {
  const [samples, setSamples] = useState<number[]>(() => value.terms.map((term) => sampleFor(term)));
  const [graphTerm, setGraphTerm] = useState(0);
  const definition: ConsiderationDefinition = {
    terms: value.terms.length ? value.terms : [defaultTerm()],
    operator: value.operator ?? (value.terms.length > 1 ? 'product' : undefined),
    weight: value.weight ?? 10,
    name: value.name,
    description: value.description,
  };
  const normalizedSamples = definition.terms.map(
    (term, index) => samples[index] ?? sampleFor(term),
  );
  const preview = evaluatePreview(definition, normalizedSamples);
  const graphIndex = Math.min(Math.max(0, graphTerm), Math.max(0, definition.terms.length - 1));
  const graphTermDef = definition.terms[graphIndex];
  const graphPoints = useMemo(() => {
    if (!graphTermDef) return [];
    const [lo, hi] = graphTermDef.range;
    const count = 24;
    const points: number[] = [];
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const x = lo + (hi - lo) * t;
      const sample = [...normalizedSamples];
      sample[graphIndex] = x;
      const ctx = baseContext();
      definition.terms.forEach((term, index) => setInputSample(ctx, term.input, sample[index] ?? sampleFor(term)));
      points.push(evaluateConsiderationDefinition(definition, ctx).contribution);
    }
    return points;
  }, [definition, normalizedSamples, graphIndex, graphTermDef]);
  const minY = Math.min(...graphPoints, 0);
  const maxY = Math.max(...graphPoints, 1);
  const rangeY = Math.max(1e-6, maxY - minY);

  const update = (patch: Partial<ConsiderationDefinition>) => onChange({ ...definition, ...patch });
  const updateTerm = (index: number, term: AiConsiderationTerm) => {
    const terms = [...definition.terms];
    terms[index] = term;
    onChange({ ...definition, terms, operator: definition.operator ?? (terms.length > 1 ? 'product' : undefined) });
  };
  const addTerm = () => {
    if (definition.terms.length >= 8) return;
    const terms = [...definition.terms, defaultTerm()];
    onChange({ ...definition, terms, operator: definition.operator ?? 'product' });
  };
  const removeTerm = (index: number) => {
    if (definition.terms.length <= 1) return;
    const terms = definition.terms.filter((_, i) => i !== index);
    onChange({ ...definition, terms, operator: terms.length > 1 ? definition.operator ?? 'product' : undefined });
  };

  return (
    <div className="ai-consideration-editor">
      <div className="ai-section-head">
        <h3>Consideration math</h3>
        <small>Canonical evaluator preview · normalized inputs 0..1</small>
      </div>
      <div className="ai-record-fields">
        <label>
          Weight
          <input
            aria-label="Consideration weight"
            type="number"
            step="0.1"
            value={definition.weight}
            onChange={(event) => update({ weight: Number(event.target.value) || 0 })}
          />
        </label>
        <label>
          Combination
          <select
            aria-label="Consideration operator"
            value={definition.operator ?? (definition.terms.length > 1 ? 'product' : 'linear')}
            disabled={definition.terms.length <= 1}
            onChange={(event) => {
              const value = event.target.value;
              update({ operator: value === 'linear' ? undefined : (value as ConsiderationDefinition['operator']) });
            }}
          >
            <option value="linear">Single input</option>
            <option value="product">Product (multiply responses)</option>
            <option value="sum">Sum (add normalized responses, then weight)</option>
            <option value="min">Minimum response</option>
            <option value="max">Maximum response</option>
          </select>
        </label>
      </div>
      <p className="field-hint">
        {definition.terms.length > 1
          ? `Composite: normalized responses are combined with ${definition.operator ?? 'product'} before applying weight ${definition.weight}. Sum can exceed 1 by design.`
          : 'Single-input consideration: input normalized to 0..1, curve applied, then weight.'}
      </p>
      <div className="ai-term-list">
        {definition.terms.map((term, index) => (
          <div className="ai-term-card" key={index}>
            <div className="ai-condition-row">
              <strong>Term {index + 1}</strong>
              <button
                type="button"
                className="ai-small-btn"
                onClick={() => setGraphTerm(index)}
                title="Graph this input"
              >
                {graphTerm === index ? 'Graphing' : 'Graph'}
              </button>
              {definition.terms.length > 1 && (
                <button
                  type="button"
                  className="ai-icon-action"
                  aria-label={`Remove term ${index + 1}`}
                  onClick={() => removeTerm(index)}
                >
                  <Trash2 />
                </button>
              )}
            </div>
            <div className="ai-condition-row">
              <InputEditor
                s={s}
                input={term.input}
                onChange={(input) => updateTerm(index, { ...term, input })}
              />
              <label>
                Min
                <input
                  aria-label={`Term ${index + 1} range min`}
                  type="number"
                  step="any"
                  value={term.range[0]}
                  onChange={(event) => updateTerm(index, { ...term, range: [Number(event.target.value) || 0, term.range[1]] })}
                />
              </label>
              <label>
                Max
                <input
                  aria-label={`Term ${index + 1} range max`}
                  type="number"
                  step="any"
                  value={term.range[1]}
                  onChange={(event) => updateTerm(index, { ...term, range: [term.range[0], Number(event.target.value) || 0] })}
                />
              </label>
              <CurveEditor curve={term.curve} onChange={(curve) => updateTerm(index, { ...term, curve })} />
            </div>
            <div className="ai-condition-row">
              <label>
                Sample input
                <input
                  aria-label={`Term ${index + 1} sample input`}
                  type="number"
                  step="any"
                  value={normalizedSamples[index] ?? sampleFor(term)}
                  onChange={(event) => {
                    const next = [...normalizedSamples];
                    next[index] = Number(event.target.value) || 0;
                    setSamples(next);
                  }}
                />
              </label>
              <span className="ai-source-label">
                response {normalizeResponseCurve(term.curve, (normalizedSamples[index] - term.range[0]) / Math.max(1e-6, term.range[1] - term.range[0])).toFixed(3)}
              </span>
            </div>
          </div>
        ))}
      </div>
      {!compact && definition.terms.length < 8 && (
        <button type="button" className="ai-small-btn" onClick={addTerm}>
          <Plus /> Add input term (composite)
        </button>
      )}
      <div className="ai-preview-card">
        <div className="ai-preview-eyebrow">Graphical preview</div>
        <div className="ai-preview-values">
          <span>Combined response <strong>{preview.combined.toFixed(3)}</strong></span>
          <span>Weighted contribution <strong>{preview.contribution.toFixed(3)}</strong></span>
          {preview.missing && <span className="ai-warning-text">At least one input is missing</span>}
        </div>
        <svg className="ai-curve-preview" viewBox="0 0 240 72" role="img" aria-label="Consideration curve preview">
          <line x1="0" y1="71" x2="240" y2="71" stroke="currentColor" opacity="0.25" />
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            points={graphPoints
              .map((value, index) => `${(index / Math.max(1, graphPoints.length - 1)) * 240},${70 - ((value - minY) / rangeY) * 64}`)
              .join(' ')}
          />
        </svg>
        <small className="field-hint">
          Hold other inputs at sample values; graph shows final contribution for term {graphIndex + 1}
          &apos;s input.
        </small>
      </div>
    </div>
  );
}

export function defaultConsideration(): ConsiderationDefinition {
  return { terms: [defaultTerm()], weight: 10 };
}
