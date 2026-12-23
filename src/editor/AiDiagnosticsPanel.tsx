import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Activity, ChevronDown, ChevronRight, X } from 'lucide-react';
import type { Session } from '../engine/session';
import type { EngineViewport } from '../engine/viewport';
import type {
  AiAgentDiagnostics,
  AiCandidateOutcomeDiagnostic,
  AiDecisionDiagnostic,
  AiDiagnosticHistoryEntry,
  AiExecutionDiagnostic,
} from '../engine/ai/simulation';
import type { ScoreBreakdown } from '../engine/ai/evaluation';
import './playtestAi.css';

type DiagTab = 'overview' | 'decisions' | 'execution' | 'mind' | 'scheduler';

function num(value: number | undefined, digits = 2): string {
  return value !== undefined && Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function sec(value: number | undefined, simTime: number | undefined): string {
  if (value === undefined || simTime === undefined) return '—';
  const delta = Math.max(0, simTime - value);
  return `${delta.toFixed(2)}s ago`;
}

function pointText(point: { x: number; y: number; z: number } | undefined): string {
  return point ? `${point.x.toFixed(1)}, ${point.y.toFixed(1)}, ${point.z.toFixed(1)}` : '—';
}

function shortValue(value: unknown): string {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? value.toFixed(3) : String(value);
  if (typeof value === 'string') return value.length > 64 ? `${value.slice(0, 64)}…` : value;
  return JSON.stringify(value);
}

function decisionForSnapshot(snapshot: AiAgentDiagnostics | undefined, historyId: number | null): {
  decision?: AiDecisionDiagnostic;
  entry?: AiDiagnosticHistoryEntry;
} {
  if (!snapshot) return {};
  if (historyId !== null) {
    const entry = snapshot.history?.find((item) => item.id === historyId);
    if (entry) return { decision: entry.decision, entry };
  }
  return { decision: snapshot.lastDecision };
}

function ScoreBreakdownView({
  breakdown,
}: {
  breakdown: ScoreBreakdown;
}) {
  return (
    <div className="ai-diag-breakdown">
      <div className="ai-diag-breakdown-head">
        <span>Base score <strong>{num(breakdown.base, 2)}</strong></span>
        <span>Raw total <strong>{num(breakdown.rawScore, 2)}</strong></span>
        <span>Package weight <strong>{num(breakdown.weight, 2)}</strong></span>
        <span>Final score <strong>{num(breakdown.score, 2)}</strong></span>
      </div>
      {breakdown.considerations.map((consideration, index) => (
        <div className="ai-diag-consideration" key={`${consideration.id ?? 'inline'}:${index}`}>
          <div className="ai-diag-consideration-head">
            <strong>{consideration.id ? `Reusable · ${consideration.id}` : 'Inline consideration'}</strong>
            <span>
              {consideration.operator ? `${consideration.operator} combination · ` : ''}
              definition weight {num(consideration.weight, 2)}
              {consideration.useWeight !== undefined && consideration.useWeight !== 1
                ? ` · use multiplier ${num(consideration.useWeight, 2)}`
                : ''}
            </span>
          </div>
          <table className="ai-diag-term-table">
            <thead>
              <tr>
                <th>Input</th>
                <th>Actual</th>
                <th>Normalized</th>
                <th>Curve</th>
                <th>Response</th>
              </tr>
            </thead>
            <tbody>
              {consideration.terms.map((term, termIndex) => (
                <tr key={termIndex} className={term.missing || term.invalid ? 'missing' : ''}>
                  <td>
                    <code>{term.input}</code>
                  </td>
                  <td>
                    {shortValue(term.raw)}
                    {term.missing ? ' · missing' : term.invalid ? ' · invalid' : ''}
                  </td>
                  <td>{num(term.normalized, 3)}</td>
                  <td>
                    {term.curve ? term.curve.type : '—'}
                    {term.range ? ` [${term.range[0]}, ${term.range[1]}]` : ''}
                  </td>
                  <td>{num(term.response, 3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="ai-diag-breakdown-foot">
            <span>Combined response <strong>{num(consideration.combined, 3)}</strong></span>
            <span>Contribution <strong>{num(consideration.contribution, 3)}</strong></span>
            {consideration.missing && <span className="ai-diag-warn">missing/invalid input</span>}
          </div>
        </div>
      ))}
      {breakdown.considerations.length === 0 && (
        <p className="field-hint">No considerations contributed; base score only.</p>
      )}
    </div>
  );
}

function CandidateRow({
  outcome,
  expanded,
  onToggle,
}: {
  outcome: AiCandidateOutcomeDiagnostic;
  expanded: boolean;
  onToggle: () => void;
}) {
  const active = outcome.status === 'eligible';
  const score = outcome.score;
  return (
    <div className={`ai-diag-candidate ${active ? 'eligible' : outcome.status}`}>
      <div className="ai-diag-candidate-row">
        <button
          type="button"
          className="ai-diag-expand"
          aria-label={`Inspect ${outcome.label || outcome.actionId}`}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        <div className="ai-diag-candidate-main">
          <strong>{outcome.label || outcome.actionId}</strong>
          <code>{outcome.actionId}</code>
          <span className="ai-diag-target">
            target {outcome.targetEntityId || outcome.targetKey}
            {outcome.targetPoint ? ` @ ${pointText(outcome.targetPoint)}` : ''}
          </span>
        </div>
        <div className="ai-diag-candidate-score">
          {active ? (
            <>
              <strong>{num(score, 2)}</strong>
              {outcome.selected && <span className="ai-diag-badge selected">selected</span>}
              {outcome.selectionProbability !== undefined && (
                <span className="ai-diag-prob">{Math.round(outcome.selectionProbability * 100)}%</span>
              )}
            </>
          ) : (
            <span className="ai-diag-reject-reason">
              {outcome.status === 'ineligible'
                ? `ineligible · ${outcome.reason ?? 'condition'}`
                : outcome.status === 'not-evaluated'
                  ? `not evaluated · ${outcome.reason ?? 'deferred'}`
                  : outcome.status === 'skipped'
                    ? `skipped · ${outcome.reason ?? 'policy'}`
                    : outcome.reason ?? '—'}
            </span>
          )}
        </div>
      </div>
      <div className="ai-diag-candidate-meta">
        <span>source {outcome.source}</span>
        <span>package weight {num(outcome.packageWeight, 2)}</span>
        {active && outcome.baseScore !== undefined && <span>base {num(outcome.baseScore, 2)}</span>}
        {active && outcome.rawScore !== undefined && <span>raw {num(outcome.rawScore, 2)}</span>}
        {outcome.reason && !active && <span>reason {outcome.reason}</span>}
      </div>
      {expanded && (
        <div className="ai-diag-candidate-detail">
          {active && outcome.breakdown ? (
            <ScoreBreakdownView breakdown={outcome.breakdown} />
          ) : (
            <p className="field-hint">
              {outcome.status === 'eligible'
                ? 'Eligible candidate; no detailed breakdown was retained.'
                : `Candidate was not scored (${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ''}).`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function DecisionView({
  decision,
  snapshot,
  historyEntry,
  onBackLive,
}: {
  decision?: AiDecisionDiagnostic;
  snapshot: AiAgentDiagnostics;
  historyEntry?: AiDiagnosticHistoryEntry;
  onBackLive: () => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const outcomes: AiCandidateOutcomeDiagnostic[] = useMemo(() => {
    if (decision?.outcomes) return decision.outcomes;
    return (decision?.candidates ?? []).map((candidate) => ({
      actionId: candidate.actionId,
      targetKey: candidate.targetKey,
      label: candidate.label,
      targetEntityId: candidate.targetEntityId,
      targetPoint: candidate.targetPoint,
      source: candidate.source,
      packageWeight: candidate.weight,
      status: 'eligible' as const,
      accepted: true,
      baseScore: candidate.baseScore,
      rawScore: candidate.rawScore,
      score: candidate.score,
      selected: candidate.selected,
      selectionProbability: candidate.selectionProbability,
      breakdown: candidate.breakdown,
    }));
  }, [decision]);
  if (!decision) {
    return <p className="ai-diag-empty">No decision has been captured yet.</p>;
  }
  const selected = decision.selected;
  return (
    <div className="ai-diag-section">
      <div className="ai-diag-row-between">
        <div>
          <h4>{historyEntry ? `Historical decision #${decision.decisionId ?? '—'}` : 'Last completed decision'}</h4>
          <small>
            {sec(decision.at, snapshot.simTime)} · decision id {decision.decisionId ?? '—'}
          </small>
        </div>
        {historyEntry && (
          <button type="button" className="ai-diag-small-btn" onClick={onBackLive}>
            Back to live
          </button>
        )}
      </div>
      <div className="ai-diag-summary-grid">
        <span>Outcome <strong>{decision.outcome}</strong></span>
        {decision.reason && <span>Reason <strong>{decision.reason}</strong></span>}
        <span>Selection <strong>{decision.selectionPolicy ?? '—'}</strong></span>
        {decision.selectionTemperature !== undefined && <span>Temperature <strong>{decision.selectionTemperature}</strong></span>}
        <span>Targets considered <strong>{decision.targetsConsidered}</strong></span>
        <span>Actions evaluated <strong>{decision.actionsEvaluated}</strong></span>
        <span>Lua facts <strong>{decision.luaFactCalls}</strong></span>
        <span>Targets truncated <strong>{decision.targetsTruncated ? 'yes' : 'no'}</strong></span>
        <span>Workload deferred <strong>{decision.budgetExhausted ? 'yes' : 'no'}</strong></span>
      </div>
      {selected && (
        <div className="ai-diag-selected-summary">
          Selected: <strong>{selected.label || selected.actionId}</strong> · score {num(selected.score, 2)} ·
          probability {selected.selectionProbability !== undefined ? `${Math.round(selected.selectionProbability * 100)}%` : 'n/a'}
        </div>
      )}
      <div className="ai-diag-subhead">
        <h4>Candidate outcomes ({outcomes.length})</h4>
        <small>Only actual evaluation results are shown; unevaluated candidates have no score.</small>
      </div>
      <div className="ai-diag-candidate-list">
        {outcomes.map((outcome) => {
          const key = `${outcome.actionId}:${outcome.targetKey}`;
          return (
            <CandidateRow
              key={key}
              outcome={outcome}
              expanded={expanded === key}
              onToggle={() => setExpanded(expanded === key ? null : key)}
            />
          );
        })}
        {outcomes.length === 0 && <p className="ai-diag-empty">No candidates were generated for this decision.</p>}
      </div>
      {decision.rejected.length > 0 && (
        <details className="ai-diag-details">
          <summary>Rejected candidate records ({decision.rejected.length})</summary>
          <ul className="ai-diag-list">
            {decision.rejected.map((rejected, index) => (
              <li key={`${rejected.actionId}:${rejected.targetKey}:${index}`}>
                <code>{rejected.actionId}</code> · {rejected.targetKey} · {rejected.reason}
                {rejected.details ? ` · ${rejected.details}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function ExecutionView({
  snapshot,
  historyEntry,
  onBackLive,
}: {
  snapshot: AiAgentDiagnostics;
  historyEntry?: AiDiagnosticHistoryEntry;
  onBackLive: () => void;
}) {
  const execution: AiExecutionDiagnostic | undefined =
    historyEntry?.execution ?? snapshot.execution;
  if (!execution || execution.status === 'idle' && execution.steps.length === 0) {
    return <p className="ai-diag-empty">No active or recorded execution.</p>;
  }
  const navigation = execution.navigation ?? snapshot.navigation;
  return (
    <div className="ai-diag-section">
      <div className="ai-diag-row-between">
        <div>
          <h4>{historyEntry ? `Historical execution #${execution.executionId ?? '—'}` : 'Current / last execution'}</h4>
          <small>
            {execution.actionId || 'no action'} · execution {execution.executionId ?? '—'}
          </small>
        </div>
        {historyEntry && (
          <button type="button" className="ai-diag-small-btn" onClick={onBackLive}>
            Back to live
          </button>
        )}
      </div>
      <div className="ai-diag-summary-grid">
        <span>Status <strong>{execution.status}</strong></span>
        {execution.reason && <span>Reason <strong>{execution.reason}</strong></span>}
        <span>Target <strong>{execution.targetEntityId || execution.targetKey || '—'}</strong></span>
        {execution.targetPoint && <span>Point <strong>{pointText(execution.targetPoint)}</strong></span>}
        <span>Step <strong>{execution.stepIndex !== undefined ? `${execution.stepIndex + 1}/${execution.stepCount ?? execution.steps.length}` : '—'}</strong></span>
        <span>Elapsed <strong>{num(execution.elapsedSec, 2)}s</strong></span>
        {execution.deadlineAt !== undefined && (
          <span>Timeout at <strong>{execution.deadlineAt.toFixed(2)}</strong></span>
        )}
      </div>
      <div className="ai-diag-subhead">
        <h4>Ordered steps</h4>
        <small>Step status reflects the action runner and current owned asynchronous operation.</small>
      </div>
      <ol className="ai-diag-steps">
        {execution.steps.map((step) => (
          <li key={step.index} className={`ai-diag-step ${step.status}`}>
            <span className="ai-diag-step-index">{step.index + 1}</span>
            <div className="ai-diag-step-main">
              <strong>{step.summary}</strong>
              <code>{step.kind}</code>
            </div>
            <span className={`ai-diag-badge ${step.status}`}>{step.status}</span>
            <small>
              {step.timeoutSec !== undefined ? `timeout ${step.timeoutSec}s` : ''}
              {step.reason ? ` · ${step.reason}` : ''}
            </small>
          </li>
        ))}
      </ol>
      {navigation && (
        <div className="ai-diag-subsection">
          <h4>Navigation</h4>
          <div className="ai-diag-summary-grid">
            <span>Status <strong>{navigation.status}</strong></span>
            <span>Owner <strong>{navigation.owner}</strong></span>
            {navigation.token && <span>Token <strong>{navigation.token}</strong></span>}
            <span>Profile <strong>{navigation.profileName}</strong></span>
            <span>Waypoint <strong>{navigation.waypoint}/{navigation.path.length}</strong></span>
            <span>Stop distance <strong>{num(navigation.stopDistance, 2)}</strong></span>
            <span>Requests <strong>{navigation.requests}</strong></span>
            <span>Replans <strong>{navigation.replans}</strong></span>
            {navigation.lastSpeed !== undefined && <span>Speed <strong>{num(navigation.lastSpeed, 2)}</strong></span>}
            {navigation.destination && <span>Destination <strong>{pointText(navigation.destination)}</strong></span>}
            {navigation.targetEntityId && <span>Target entity <strong>{navigation.targetEntityId}</strong></span>}
            {navigation.failureReason && <span>Failure <strong>{navigation.failureReason}</strong></span>}
            {navigation.pendingForSec !== undefined && (
              <span>Pending for <strong>{num(navigation.pendingForSec, 2)}s</strong></span>
            )}
          </div>
        </div>
      )}
      {snapshot.lastResult && (
        <div className="ai-diag-subsection">
          <h4>Last action outcome</h4>
          <div className="ai-diag-summary-grid">
            <span>Outcome <strong>{snapshot.lastResult.outcome}</strong></span>
            {snapshot.lastResult.reason && <span>Reason <strong>{snapshot.lastResult.reason}</strong></span>}
            {snapshot.lastResult.actionId && <span>Action <strong>{snapshot.lastResult.actionId}</strong></span>}
            <span>At <strong>{snapshot.lastResult.at.toFixed(2)}</strong></span>
          </div>
        </div>
      )}
    </div>
  );
}

function MindView({ snapshot }: { snapshot: AiAgentDiagnostics }) {
  const mind = snapshot.mind;
  if (!mind) return <p className="ai-diag-empty">No mind snapshot captured.</p>;
  return (
    <div className="ai-diag-section">
      <div className="ai-diag-summary-grid">
        <span>Traits <strong>{Object.entries(mind.traits).map(([k, v]) => `${k} ${v}`).join(' · ')}</strong></span>
        <span>HP <strong>{num(mind.hpRatio * 100, 0)}%</strong></span>
        <span>Stress <strong>{num(mind.emotion.stress, 2)}</strong></span>
        <span>Excitement <strong>{num(mind.emotion.excitement, 2)}</strong></span>
        <span>Frustration <strong>{num(mind.emotion.frustration, 2)}</strong></span>
        <span>Boredom <strong>{num(mind.emotion.boredom, 2)}</strong></span>
      </div>
      <div className="ai-diag-subsection">
        <h4>Active situations ({mind.situations.length})</h4>
        {mind.situations.length ? (
          <ul className="ai-diag-list">
            {mind.situations.map((situation) => (
              <li key={situation.id}>
                <strong>{situation.id}</strong> · entered {sec(situation.enteredAt, mind.at)}
                {situation.exitCandidateAt !== undefined
                  ? ` · exit pending since ${sec(situation.exitCandidateAt, mind.at)}`
                  : ''}
                {situation.cooldownUntil !== undefined ? ` · cooldown ${situation.cooldownUntil.toFixed(2)}` : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ai-diag-empty">No active situations.</p>
        )}
      </div>
      <div className="ai-diag-subsection">
        <h4>Perceived entities ({mind.perceived.length})</h4>
        {mind.perceived.length ? (
          <ul className="ai-diag-list">
            {mind.perceived.map((entity) => (
              <li key={entity.entityId}>
                <strong>{entity.name || entity.entityId}</strong> · seen {sec(entity.lastSeenAt, mind.at)} ·
                @ {pointText(entity.lastPosition)}
                {entity.tags?.length ? ` · tags ${entity.tags.join(', ')}` : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ai-diag-empty">No currently perceived entities in bounded memory.</p>
        )}
      </div>
      <div className="ai-diag-subsection">
        <h4>Remembered entities ({mind.remembered.length})</h4>
        {mind.remembered.length ? (
          <ul className="ai-diag-list">
            {mind.remembered.map((entity) => (
              <li key={entity.entityId}>
                <strong>{entity.name || entity.entityId}</strong> · last seen {sec(entity.lastSeenAt, mind.at)} ·
                @ {pointText(entity.lastPosition)} · {entity.alive ? 'alive' : 'gone'}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ai-diag-empty">No older remembered entities.</p>
        )}
      </div>
      <div className="ai-diag-subsection">
        <h4>Recent episodes ({mind.episodes.length})</h4>
        {mind.episodes.length ? (
          <ul className="ai-diag-list">
            {mind.episodes.slice().reverse().map((episode, index) => (
              <li key={index}>
                {sec(episode.at, mind.at)} · <strong>{episode.kind}</strong> · salience {num(episode.salience, 2)}
                {episode.entityId ? ` · ${episode.entityId}` : ''}
                {episode.tags.length ? ` · ${episode.tags.join(', ')}` : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ai-diag-empty">No episodic memories.</p>
        )}
      </div>
      <div className="ai-diag-subsection">
        <h4>Recent relevant stimuli ({mind.recentStimuli.length})</h4>
        {mind.recentStimuli.length ? (
          <ul className="ai-diag-list">
            {mind.recentStimuli.slice().reverse().map((stimulus) => (
              <li key={stimulus.id}>
                {sec(stimulus.at, mind.at)} · <strong>{stimulus.kind}</strong> · intensity {num(stimulus.intensity, 2)}
                {stimulus.worldPos ? ` · @ ${pointText(stimulus.worldPos)}` : ''}
                {stimulus.tags.length ? ` · ${stimulus.tags.join(', ')}` : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ai-diag-empty">No recent relevant stimuli captured.</p>
        )}
      </div>
      <div className="ai-diag-subsection">
        <h4>Acquaintances ({mind.acquaintances.length})</h4>
        {mind.acquaintances.length ? (
          <ul className="ai-diag-list">
            {mind.acquaintances.map((entry) => (
              <li key={entry.entityId}>
                <strong>{entry.displayName || entry.entityId}</strong> · familiarity {num(entry.familiarity, 2)} ·
                trust {num(entry.trust, 2)} · shared events {entry.sharedEvents}
              </li>
            ))}
          </ul>
        ) : (
          <p className="ai-diag-empty">No acquaintances recorded.</p>
        )}
      </div>
    </div>
  );
}

function SchedulerView({ snapshot }: { snapshot: AiAgentDiagnostics }) {
  const schedule = snapshot.schedule;
  const scheduler = snapshot.scheduler;
  const simTime = snapshot.simTime;
  const execution = snapshot.execution;
  const noAction = !execution || execution.status === 'idle' || execution.status === 'completed' || execution.status === 'failed' || execution.status === 'interrupted' || execution.status === 'cancelled';
  const stateLabel = schedule?.waitingForAdmission
    ? 'Waiting for scheduler admission'
    : execution && (execution.status === 'running' || execution.status === 'waiting')
      ? `Executing action (${execution.status})`
      : schedule?.decisionDueAt !== undefined && simTime !== undefined && schedule.decisionDueAt <= simTime
        ? 'Decision due'
        : snapshot.lastDecision?.outcome === 'deferred' && schedule?.decisionDueAt !== undefined && simTime !== undefined && schedule.decisionDueAt > simTime
          ? 'Deferred evaluation; retry pending'
          : noAction
            ? 'Waiting for next scheduled decision'
            : 'Active action';
  return (
    <div className="ai-diag-section">
      <div className="ai-diag-summary-grid">
        <span>Current state <strong>{stateLabel}</strong></span>
        <span>Sim time <strong>{num(simTime, 2)}s</strong></span>
        <span>Next decision due <strong>{sec(schedule?.decisionDueAt, simTime)}</strong></span>
        <span>Waiting for admission <strong>{schedule?.waitingForAdmission ? 'yes' : 'no'}</strong></span>
      </div>
      <div className="ai-diag-subsection">
        <h4>Per-agent scheduler metrics</h4>
        <div className="ai-diag-summary-grid">
          <span>Decisions due <strong>{schedule?.due ?? 0}</strong></span>
          <span>Admitted <strong>{schedule?.admitted ?? 0}</strong></span>
          <span>Completed evaluations <strong>{schedule?.completed ?? 0}</strong></span>
          <span>Skipped active locked <strong>{schedule?.skippedActiveLocked ?? 0}</strong></span>
          <span>Deferred admissions <strong>{schedule?.deferredAdmissions ?? 0}</strong></span>
          <span>Deferred evaluations <strong>{schedule?.deferredEvaluations ?? 0}</strong></span>
          <span>Last decision cost <strong>{num(schedule?.lastDecisionMs, 2)} ms</strong></span>
          <span>Last wait <strong>{num(schedule?.lastWaitMs, 2)} ms</strong></span>
          <span>Max wait <strong>{num(schedule?.maxWaitMs, 2)} ms</strong></span>
          <span>Last lateness <strong>{num(schedule?.lastLatenessMs, 2)} ms</strong></span>
          <span>Since last decision <strong>{sec(schedule?.lastDecisionAt, simTime)}</strong></span>
        </div>
      </div>
      {scheduler && (
        <div className="ai-diag-subsection">
          <h4>Zone decisions</h4>
          <div className="ai-diag-summary-grid">
            <span>Due <strong>{scheduler.decisions.due}</strong></span>
            <span>Admitted <strong>{scheduler.decisions.admitted}</strong></span>
            <span>Completed <strong>{scheduler.decisions.completed}</strong></span>
            <span>Skipped active locked <strong>{scheduler.decisions.skippedActiveLocked}</strong></span>
            <span>Deferred admissions <strong>{scheduler.decisions.deferredAdmissions}</strong></span>
            <span>Deferred evaluations <strong>{scheduler.decisions.deferredEvaluations}</strong></span>
            <span>Pending Lua callbacks <strong>{scheduler.pendingLuaCallbacks}</strong></span>
            <span>Update admissions <strong>{scheduler.updateAdmissions}</strong></span>
          </div>
        </div>
      )}
      {scheduler && (
        <div className="ai-diag-subsection">
          <h4>Process-wide shared scheduler</h4>
          <div className="ai-diag-summary-grid">
            <span>Shared window <strong>{num(scheduler.shared.windowMs, 1)} ms</strong></span>
            <span>Decision tokens <strong>{num(scheduler.shared.countTokens, 1)} / {scheduler.shared.max}</strong></span>
            <span>Work tokens <strong>{num(scheduler.shared.workTokens, 2)} / {num(scheduler.shared.workBudgetMs, 1)} ms</strong></span>
            <span>Measured work <strong>{num(scheduler.shared.workMs, 2)} ms</strong></span>
            <span>Shared admitted <strong>{scheduler.shared.admitted}</strong></span>
            <span>Shared completed <strong>{scheduler.shared.completed}</strong></span>
          </div>
          <div className="ai-diag-summary-grid">
            <span>Max candidates/agent <strong>{scheduler.limits.maxCandidatesPerAgent}</strong></span>
            <span>Max targets/action <strong>{scheduler.limits.maxTargetsPerAction}</strong></span>
            <span>Max fact calls/decision <strong>{scheduler.limits.maxFactProviderCalls}</strong></span>
            <span>Max terms/decision <strong>{scheduler.limits.maxConsiderationTermsPerDecision}</strong></span>
            <span>Max decisions/tick <strong>{scheduler.limits.maxDecisionEvaluationsPerTick}</strong></span>
            <span>Max decisions/update <strong>{scheduler.limits.maxDecisionEvaluationsPerUpdate}</strong></span>
            <span>Max step transitions/tick <strong>{scheduler.limits.maxStepTransitionsPerTick}</strong></span>
            <span>Max Lua callbacks <strong>{scheduler.limits.maxConcurrentLuaCallbacks}</strong></span>
          </div>
        </div>
      )}
    </div>
  );
}

export function AiDiagnosticsPanel({ s, view }: { s: Session; view: EngineViewport }) {
  useSyncExternalStore(s.subscribe, () => s.version);
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [agents, setAgents] = useState<{ entityId: string; name: string; archetype?: string }[]>([]);
  const [snapshot, setSnapshot] = useState<AiAgentDiagnostics | undefined>();
  const [tab, setTab] = useState<DiagTab>('overview');
  const [historyId, setHistoryId] = useState<number | null>(null);
  const lastTargetRef = useRef(s.targetId);
  const sim = s.sim;
  const available = Boolean(sim?.isAuthoritative && s.access.can('developer.debug'));

  // Opt-in capture: only the selected agent has detailed traces enabled.
  useEffect(() => {
    if (!open || !sim || !selectedId) return;
    sim.ai.setDiagnostics(selectedId, true);
    const read = () => {
      const next = sim.ai.getDiagnostics(selectedId);
      setSnapshot(next && typeof next === 'object' && 'enabled' in next ? (next as AiAgentDiagnostics) : undefined);
    };
    read();
    let last = 0;
    const stop = view.addRuntimeFrame(() => {
      const now = performance.now();
      if (now - last < 200) return;
      last = now;
      read();
      const list = sim.ai.listAgents();
      setAgents(list);
      if (!list.some((agent) => agent.entityId === selectedId)) {
        setSelectedId('');
      }
    });
    return () => {
      stop();
      sim.ai.setDiagnostics(selectedId, false);
      setSnapshot(undefined);
    };
  }, [open, sim, selectedId, view]);

  // Refresh available agents when opening the panel and follow explicit viewport targeting changes.
  useEffect(() => {
    if (!available || !sim) return;
    if (open) setAgents(sim.ai.listAgents());
    if (!open) {
      lastTargetRef.current = s.targetId;
      return;
    }
    if (s.targetId !== lastTargetRef.current) {
      lastTargetRef.current = s.targetId;
      if (s.targetId && sim.ai.getAgent(s.targetId)) {
        setSelectedId(s.targetId);
        setHistoryId(null);
      }
    }
  }, [open, available, sim, s.targetId, s.version]);

  if (!available || !sim) return null;
  const selectedAgent = agents.find((agent) => agent.entityId === selectedId);
  const selectedEntity = selectedId ? sim.scene.nodes.get(selectedId) : undefined;
  const selectedName = selectedAgent?.name || selectedEntity?.name || selectedId;
  const history = snapshot?.history ?? [];
  const selectedHistory = historyId !== null ? history.find((entry) => entry.id === historyId) : undefined;
  const { decision, entry: decisionEntry } = decisionForSnapshot(snapshot, historyId);
  const executionEntry = selectedHistory?.execution ? selectedHistory : undefined;
  const historyContext =
    selectedHistory &&
    ((tab === 'decisions' && selectedHistory.decision) ||
      (tab === 'execution' && selectedHistory.execution))
      ? selectedHistory
      : undefined;
  const activeExecutionForOverlay = snapshot?.execution;
  const agentPos = selectedId ? view.entityTopPosition(selectedId) ?? sim.scene.position(selectedId) : undefined;
  const agentProjected = agentPos ? view.projectWorld(agentPos) : undefined;
  const targetId = activeExecutionForOverlay?.targetEntityId;
  const targetEntity = targetId ? sim.scene.nodes.get(targetId) : undefined;
  const targetPos =
    activeExecutionForOverlay?.targetPoint ??
    (targetEntity ? view.entityTopPosition(targetId!) ?? sim.scene.position(targetId!) : undefined);
  const targetProjected = targetPos ? view.projectWorld(targetPos) : undefined;

  const toggleOpen = () => {
    if (open) {
      setOpen(false);
      setSelectedId('');
      setHistoryId(null);
      setSnapshot(undefined);
    } else {
      setOpen(true);
      if (s.targetId && sim.ai.getAgent(s.targetId)) setSelectedId(s.targetId);
    }
  };

  return (
    <>
      {open && selectedProjected(agentProjected) && (
        <div className="ai-diag-world-layer" aria-hidden="true">
          <div
            className="ai-diag-world-label agent"
            style={{
              transform: `translate3d(${Math.round(agentProjected!.x)}px, ${Math.round(agentProjected!.y)}px, 0) translate(-50%, -100%)`,
            }}
          >
            <strong>{selectedName}</strong>
            <span>{snapshot?.execution?.actionId ?? 'no active action'}</span>
            <small>{snapshot?.execution?.status ?? 'idle'}</small>
          </div>
          {targetProjected && selectedProjected(targetProjected) && (
            <div
              className="ai-diag-world-label target"
              style={{
                transform: `translate3d(${Math.round(targetProjected!.x)}px, ${Math.round(targetProjected!.y)}px, 0) translate(-50%, -100%)`,
              }}
            >
              <strong>target</strong>
              <span>{targetEntity?.name || targetId || pointText(activeExecutionForOverlay?.targetPoint)}</span>
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        className="entry ai-diag-toggle"
        aria-expanded={open}
        onClick={toggleOpen}
      >
        <Activity size={14} />
        AI Diagnostics {open ? 'Close' : 'Open'}
      </button>
      {open && (
        <aside className="ai-diag-panel" role="region" aria-label="AI playtest diagnostics">
          <header className="ai-diag-head">
            <div>
              <strong>AI diagnostics</strong>
              <small>Selected-agent capture · updates at ~5 Hz · local authoritative playtest</small>
            </div>
            <div className="ai-diag-head-actions">
              <label className="ai-diag-inline-check">
                <input
                  type="checkbox"
                  checked={s.navDebug}
                  onChange={(event) => {
                    s.navDebug = event.target.checked;
                    s.notify();
                  }}
                />
                Nav overlay
              </label>
              <button type="button" className="ai-diag-icon-btn" aria-label="Close diagnostics" onClick={toggleOpen}>
                <X size={14} />
              </button>
            </div>
          </header>
          <div className="ai-diag-controls">
            <label>
              Inspector agent
              <select
                aria-label="Diagnostic inspector agent"
                value={selectedId}
                onChange={(event) => {
                  setSelectedId(event.target.value);
                  setHistoryId(null);
                  setSnapshot(undefined);
                }}
              >
                <option value="">Select an AI-enabled entity…</option>
                {agents.map((agent) => (
                  <option key={agent.entityId} value={agent.entityId}>
                    {agent.name}
                    {agent.archetype ? ` · ${agent.archetype}` : ''} ({agent.entityId.slice(0, 8)})
                  </option>
                ))}
              </select>
            </label>
            {s.targetId && sim.ai.getAgent(s.targetId) && s.targetId !== selectedId && (
              <button
                type="button"
                className="ai-diag-small-btn"
                onClick={() => {
                  setSelectedId(s.targetId);
                  setHistoryId(null);
                  setSnapshot(undefined);
                }}
              >
                Inspect selected target
              </button>
            )}
          </div>
          {!selectedId ? (
            <div className="ai-diag-body">
              <p className="ai-diag-empty">
                Select an AI-enabled entity from the list or target one in the viewport. Detailed capture is
                disabled until an agent is selected.
              </p>
            </div>
          ) : (
            <>
              <nav className="ai-diag-tabs" aria-label="AI diagnostic sections">
                {(
                  [
                    ['overview', 'Overview'],
                    ['decisions', 'Decisions'],
                    ['execution', 'Execution'],
                    ['mind', 'Mind'],
                    ['scheduler', 'Scheduler'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    className={tab === id ? 'active' : ''}
                    onClick={() => setTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </nav>
              {historyContext && (
                <div className="ai-diag-history-banner">
                  Viewing history · {historyContext.summary}
                  <button type="button" className="ai-diag-small-btn" onClick={() => setHistoryId(null)}>
                    Follow live
                  </button>
                </div>
              )}
              <div className="ai-diag-body">
                {!snapshot ? (
                  <p className="ai-diag-empty">Waiting for the next game update…</p>
                ) : (
                  <>
                    {tab === 'overview' && (
                      <div className="ai-diag-section">
                        <div className="ai-diag-agent-title">
                          <div>
                            <h3>{selectedName}</h3>
                            <small>
                              {selectedId} · {snapshot.config?.behaviour ?? 'no behaviour'} ·{' '}
                              {snapshot.config?.personality ?? 'default personality'}
                            </small>
                          </div>
                          <span className={`ai-diag-badge status-${snapshot.execution?.status ?? 'idle'}`}>
                            {snapshot.execution?.status ?? 'idle'}
                          </span>
                        </div>
                        <div className="ai-diag-summary-grid">
                          <span>AI enabled <strong>{snapshot.config?.enabled ? 'yes' : 'no'}</strong></span>
                          <span>Behaviour <strong>{snapshot.config?.behaviour ?? 'engine default'}</strong></span>
                          <span>Personality <strong>{snapshot.config?.personality ?? 'default'}</strong></span>
                          <span>Role <strong>{snapshot.config?.role ?? '—'}</strong></span>
                          <span>Dialogue role <strong>{snapshot.config?.dialogueRole ?? '—'}</strong></span>
                          <span>Social ID <strong>{snapshot.config?.socialId ?? '—'}</strong></span>
                          <span>Sight / hearing <strong>{num(snapshot.config?.sightRadius, 1)} / {num(snapshot.config?.hearingRadius, 1)}</strong></span>
                          <span>Move speed <strong>{num(snapshot.config?.moveSpeed, 2)}</strong></span>
                          <span>Movement profile <strong>{snapshot.config?.movementProfile ?? '—'}</strong></span>
                          <span>Decision cooldown <strong>{num(snapshot.config?.decisionCooldown, 2)}s</strong></span>
                          <span>Softmax temp <strong>{num(snapshot.config?.softmaxTemperature, 2)}</strong></span>
                          <span>Trait variation <strong>{num(snapshot.config?.variation, 2)}</strong></span>
                          <span>Built-in locomotion <strong>{snapshot.config?.useBuiltInLocomotion === false ? 'no' : 'yes'}</strong></span>
                          <span>Conspicuous <strong>{snapshot.config?.conspicuous ? 'yes' : 'no'}</strong></span>
                        </div>
                        <div className="ai-diag-subsection">
                          <h4>Current action</h4>
                          <div className="ai-diag-summary-grid">
                            <span>Action <strong>{snapshot.execution?.label || snapshot.execution?.actionId || 'none'}</strong></span>
                            <span>Step <strong>{snapshot.execution?.stepIndex !== undefined ? `${snapshot.execution.stepIndex + 1}/${snapshot.execution.stepCount ?? snapshot.execution.steps.length}` : '—'}</strong></span>
                            <span>Status <strong>{snapshot.execution?.status ?? 'idle'}</strong></span>
                            <span>Execution <strong>{snapshot.execution?.executionId ?? '—'}</strong></span>
                            {snapshot.execution?.reason && <span>Reason <strong>{snapshot.execution.reason}</strong></span>}
                          </div>
                        </div>
                        <div className="ai-diag-subsection">
                          <h4>Last decision</h4>
                          <div className="ai-diag-summary-grid">
                            <span>Outcome <strong>{snapshot.lastDecision?.outcome ?? 'none'}</strong></span>
                            <span>Selected <strong>{snapshot.lastDecision?.selected?.label || snapshot.lastDecision?.selected?.actionId || '—'}</strong></span>
                            <span>Reason <strong>{snapshot.lastDecision?.reason ?? '—'}</strong></span>
                            <span>At <strong>{sec(snapshot.lastDecision?.at, snapshot.simTime)}</strong></span>
                            <span>Scheduler state <strong>{snapshot.schedule?.waitingForAdmission ? 'waiting for admission' : snapshot.execution?.status === 'running' || snapshot.execution?.status === 'waiting' ? 'executing' : 'scheduled'}</strong></span>
                            <span>Decision cost <strong>{num(snapshot.schedule?.lastDecisionMs, 2)} ms</strong></span>
                          </div>
                          {snapshot.lastDecision?.outcomes?.length ? (
                            <div className="ai-diag-mini-candidates">
                              {snapshot.lastDecision.outcomes.slice().sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity)).slice(0, 5).map((outcome) => {
                                const max = Math.max(1, ...snapshot.lastDecision!.outcomes!.map((item) => Math.abs(item.score ?? 0)));
                                const width = outcome.score !== undefined ? Math.max(2, Math.min(100, Math.abs(outcome.score) / max * 100)) : 0;
                                return (
                                  <div className="ai-diag-mini-candidate" key={`${outcome.actionId}:${outcome.targetKey}`}>
                                    <span>{outcome.label || outcome.actionId}</span>
                                    {outcome.status === 'eligible' ? (
                                      <>
                                        <div className="ai-diag-bar"><i style={{ width: `${width}%` }} /></div>
                                        <strong>{num(outcome.score, 1)}</strong>
                                      </>
                                    ) : (
                                      <small>{outcome.status}{outcome.reason ? ` · ${outcome.reason}` : ''}</small>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}
                        </div>
                        <div className="ai-diag-subsection">
                          <h4>Emotional state</h4>
                          {snapshot.mind && (
                            <div className="ai-diag-emotions">
                              {(['stress', 'excitement', 'frustration', 'boredom'] as const).map((emotion) => (
                                <div className="ai-diag-emotion" key={emotion}>
                                  <span>{emotion}</span>
                                  <div className="ai-diag-bar"><i style={{ width: `${Math.round(snapshot.mind!.emotion[emotion] * 100)}%` }} /></div>
                                  <strong>{num(snapshot.mind!.emotion[emotion], 2)}</strong>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="ai-diag-subsection">
                          <h4>Recent history</h4>
                          <HistoryList
                            history={history}
                            snapTime={snapshot.simTime}
                            activeHistoryId={historyId}
                            onSelect={(entry) => {
                              setHistoryId(entry.id);
                              if (entry.decision) setTab('decisions');
                              else if (entry.execution) setTab('execution');
                            }}
                          />
                        </div>
                      </div>
                    )}
                    {tab === 'decisions' && (
                      <>
                        <DecisionView
                          decision={decision}
                          snapshot={snapshot}
                          historyEntry={decisionEntry}
                          onBackLive={() => setHistoryId(null)}
                        />
                        <div className="ai-diag-subsection">
                          <h4>Recent history</h4>
                          <HistoryList
                            history={history.filter((entry) => entry.decision)}
                            snapTime={snapshot.simTime}
                            activeHistoryId={historyId}
                            onSelect={(entry) => setHistoryId(entry.id)}
                          />
                        </div>
                      </>
                    )}
                    {tab === 'execution' && (
                      <>
                        <ExecutionView
                          snapshot={snapshot}
                          historyEntry={executionEntry}
                          onBackLive={() => setHistoryId(null)}
                        />
                        <div className="ai-diag-subsection">
                          <h4>Execution history</h4>
                          <HistoryList
                            history={history.filter((entry) => entry.kind !== 'decision')}
                            snapTime={snapshot.simTime}
                            activeHistoryId={historyId}
                            onSelect={(entry) => setHistoryId(entry.id)}
                          />
                        </div>
                      </>
                    )}
                    {tab === 'mind' && <MindView snapshot={snapshot} />}
                    {tab === 'scheduler' && <SchedulerView snapshot={snapshot} />}
                  </>
                )}
              </div>
            </>
          )}
        </aside>
      )}
    </>
  );
}

function selectedProjected(projected: { x: number; y: number; visible: boolean } | undefined): projected is { x: number; y: number; visible: boolean } {
  return Boolean(projected && projected.visible);
}

function HistoryList({
  history,
  snapTime,
  activeHistoryId,
  onSelect,
}: {
  history: AiDiagnosticHistoryEntry[];
  snapTime: number | undefined;
  activeHistoryId: number | null;
  onSelect: (entry: AiDiagnosticHistoryEntry) => void;
}) {
  if (!history.length) return <p className="ai-diag-empty">No diagnostic history captured yet.</p>;
  return (
    <ul className="ai-diag-history-list">
      {history
        .slice()
        .reverse()
        .map((entry) => (
          <li key={entry.id} className={entry.id === activeHistoryId ? 'active' : ''}>
            <button type="button" onClick={() => onSelect(entry)}>
              <span className={`ai-diag-history-kind ${entry.kind}`}>{entry.kind}</span>
              <span>{entry.summary}</span>
              <small>{sec(entry.at, snapTime)}</small>
            </button>
          </li>
        ))}
    </ul>
  );
}
