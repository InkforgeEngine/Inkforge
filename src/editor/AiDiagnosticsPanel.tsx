import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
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
import type {
  AiDiagnosticProvider,
  AiDiagnosticProviderView,
  AiDiagnosticSnapshot,
  AiProcessSchedulerMetrics,
} from '../engine/ai/diagnosticsContract';
import { LocalAiDiagnosticProvider } from '../engine/ai/localDiagnosticsProvider';
import { HostedAiDiagnosticProvider } from '../multiplayer/hostedDiagnosticsProvider';
import type { ScoreBreakdown } from '../engine/ai/evaluation';
import './playtestAi.css';

type DiagTab = 'overview' | 'decisions' | 'execution' | 'mind' | 'scheduler';

export function formatExecutionProgress(execution: AiExecutionDiagnostic | undefined): string {
  if (!execution) return '—';
  const total = execution.stepCount ?? execution.steps.length;
  if (total <= 0) return execution.status === 'completed' ? 'Completed' : '—';
  if (execution.status === 'completed') return `${total}/${total} · Completed`;
  if (execution.stepIndex === undefined) return '—';
  const current = Math.min(Math.max(1, execution.stepIndex + 1), total);
  return `${current}/${total}`;
}

function Kv({
  label,
  value,
  full,
  title,
}: {
  label: string;
  value: ReactNode;
  full?: boolean;
  title?: string;
}) {
  return (
    <span className={full ? 'ai-diag-span-full' : undefined} title={title}>
      <span className="ai-diag-kv-label">{label}</span>
      <strong>{value}</strong>
    </span>
  );
}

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

function decisionForSnapshot(
  snapshot: AiAgentDiagnostics | undefined,
  pinnedHistory: AiDiagnosticHistoryEntry | null,
): {
  decision?: AiDecisionDiagnostic;
  entry?: AiDiagnosticHistoryEntry;
} {
  if (pinnedHistory?.decision) return { decision: pinnedHistory.decision, entry: pinnedHistory };
  if (!snapshot) return {};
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
        {decision.reason && <Kv label="Reason" value={decision.reason} />}
        <Kv label="Selection" value={decision.selectionPolicy ?? '—'} />
        {decision.selectionTemperature !== undefined && <Kv label="Temperature" value={decision.selectionTemperature} />}
        <Kv label="Targets considered" value={decision.targetsConsidered} />
        <Kv label="Actions evaluated" value={decision.actionsEvaluated} />
        <Kv label="Lua facts" value={decision.luaFactCalls} />
        <Kv label="Targets truncated" value={decision.targetsTruncated ? 'yes' : 'no'} />
        <Kv label="Workload deferred" value={decision.budgetExhausted ? 'yes' : 'no'} />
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
        <Kv label="Status" value={execution.status} />
        {execution.reason && <Kv label="Reason" value={execution.reason} />}
        <Kv label="Target" value={execution.targetEntityId || execution.targetKey || '—'} full />
        {execution.targetPoint && <Kv label="Point" value={pointText(execution.targetPoint)} />}
        <Kv label="Step" value={formatExecutionProgress(execution)} />
        <Kv label="Elapsed" value={`${num(execution.elapsedSec, 2)}s`} />
        {execution.deadlineAt !== undefined && (
          <Kv label="Timeout at" value={execution.deadlineAt.toFixed(2)} />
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
            <Kv label="Status" value={navigation.status} />
            <Kv label="Owner" value={navigation.owner} />
            {navigation.token && <Kv label="Token" value={navigation.token} full />}
            <Kv label="Profile" value={navigation.profileName} />
            <Kv label="Waypoint" value={`${navigation.waypoint}/${navigation.path.length}`} />
            <Kv label="Stop distance" value={num(navigation.stopDistance, 2)} />
            <Kv label="Requests" value={navigation.requests} />
            <Kv label="Replans" value={navigation.replans} />
            {navigation.lastSpeed !== undefined && <Kv label="Speed" value={num(navigation.lastSpeed, 2)} />}
            {navigation.destination && <Kv label="Destination" value={pointText(navigation.destination)} full />}
            {navigation.targetEntityId && <Kv label="Target entity" value={navigation.targetEntityId} full />}
            {navigation.failureReason && <Kv label="Failure" value={navigation.failureReason} full />}
            {navigation.pendingForSec !== undefined && (
              <Kv label="Pending for" value={`${num(navigation.pendingForSec, 2)}s`} />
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
  const traitEntries = Object.entries(mind.traits);
  return (
    <div className="ai-diag-section">
      <div className="ai-diag-summary-grid">
        <span className="ai-diag-span-full">
          <span className="ai-diag-kv-label">Traits</span>
          <span className="ai-diag-trait-chips">
            {traitEntries.length
              ? traitEntries.map(([k, v]) => (
                  <span className="ai-diag-trait-chip" key={k}>
                    {k} <strong>{num(v, 2)}</strong>
                  </span>
                ))
              : '—'}
          </span>
        </span>
        <Kv label="HP" value={`${num(mind.hpRatio * 100, 0)}%`} />
        <Kv label="Stress" value={num(mind.emotion.stress, 2)} />
        <Kv label="Excitement" value={num(mind.emotion.excitement, 2)} />
        <Kv label="Frustration" value={num(mind.emotion.frustration, 2)} />
        <Kv label="Boredom" value={num(mind.emotion.boredom, 2)} />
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

function SchedulerView({
  snapshot,
  processScheduler,
}: {
  snapshot: AiAgentDiagnostics;
  processScheduler?: AiProcessSchedulerMetrics;
}) {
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
        <Kv label="Current state" value={stateLabel} full />
        <Kv label="Sim time" value={`${num(simTime, 2)}s`} />
        <Kv label="Next decision due" value={sec(schedule?.decisionDueAt, simTime)} />
        <Kv label="Waiting admission" value={schedule?.waitingForAdmission ? 'yes' : 'no'} />
      </div>
      <div className="ai-diag-subsection">
        <h4>Per-agent scheduler metrics</h4>
        <div className="ai-diag-summary-grid">
          <Kv
            label="Decisions due"
            value={schedule?.due ?? 0}
            title="Distinct times this agent entered the scheduler waiting queue"
          />
          <Kv
            label="Admitted"
            value={schedule?.admitted ?? 0}
            title="Times the scheduler granted a decision evaluation slot"
          />
          <Kv
            label="Completed evaluations"
            value={schedule?.completed ?? 0}
            title="Admitted decision evaluations that finished (excludes workload-deferred runs)"
          />
          <Kv
            label="Skipped (action locked)"
            value={schedule?.skippedActiveLocked ?? 0}
            title="Independent counter: due checks skipped while a non-interruptible action owned this agent"
          />
          <Kv
            label="Deferred (admission)"
            value={schedule?.deferredAdmissions ?? 0}
            title="Due checks delayed because per-tick, per-update, or shared decision budget was full"
          />
          <Kv
            label="Deferred (workload)"
            value={schedule?.deferredEvaluations ?? 0}
            title="Evaluations aborted mid-flight when candidate, consideration-term, or Lua budget ran out"
          />
          <Kv label="Last decision cost" value={`${num(schedule?.lastDecisionMs, 2)} ms`} />
          <Kv label="Last wait" value={`${num(schedule?.lastWaitMs, 2)} ms`} />
          <Kv label="Max wait" value={`${num(schedule?.maxWaitMs, 2)} ms`} />
          <Kv label="Last lateness" value={`${num(schedule?.lastLatenessMs, 2)} ms`} />
          <Kv label="Since last decision" value={sec(schedule?.lastDecisionAt, simTime)} />
        </div>
      </div>
      {scheduler && (
        <div className="ai-diag-subsection">
          <h4>Zone decisions</h4>
          <div className="ai-diag-summary-grid">
            <Kv label="Due" value={scheduler.decisions.due} />
            <Kv label="Admitted" value={scheduler.decisions.admitted} />
            <Kv label="Completed" value={scheduler.decisions.completed} />
            <Kv
              label="Skipped (locked)"
              value={scheduler.decisions.skippedActiveLocked}
              title="Due checks skipped while a non-interruptible action was running"
            />
            <Kv label="Deferred (admission)" value={scheduler.decisions.deferredAdmissions} />
            <Kv label="Deferred (workload)" value={scheduler.decisions.deferredEvaluations} />
            <Kv label="Pending Lua callbacks" value={scheduler.pendingLuaCallbacks} />
            <Kv label="Update admissions" value={scheduler.updateAdmissions} />
          </div>
        </div>
      )}
      {processScheduler && (
        <div className="ai-diag-subsection">
          <h4>Server / process totals</h4>
          <div className="ai-diag-summary-grid">
            <Kv label="Zones" value={processScheduler.zones} />
            <Kv label="Active agents" value={processScheduler.activeAgents} />
            <Kv label="Completed" value={processScheduler.decisionsCompleted} />
            <Kv label="Skipped (locked)" value={processScheduler.skippedActiveLocked} />
            <Kv label="Deferred (admission)" value={processScheduler.deferredAdmissions} />
            <Kv label="Deferred (workload)" value={processScheduler.deferredEvaluations} />
            {processScheduler.lastTickDurationMs !== undefined && (
              <Kv label="Last tick cost" value={`${num(processScheduler.lastTickDurationMs, 2)} ms`} />
            )}
          </div>
        </div>
      )}
      {scheduler && (
        <div className="ai-diag-subsection">
          <h4>Process-wide shared scheduler</h4>
          <div className="ai-diag-summary-grid">
            <Kv label="Shared window" value={`${num(scheduler.shared.windowMs, 1)} ms`} />
            <Kv label="Decision tokens" value={`${num(scheduler.shared.countTokens, 1)} / ${scheduler.shared.max}`} />
            <Kv label="Work tokens" value={`${num(scheduler.shared.workTokens, 2)} / ${num(scheduler.shared.workBudgetMs, 1)} ms`} />
            <Kv label="Measured work" value={`${num(scheduler.shared.workMs, 2)} ms`} />
            <Kv label="Shared admitted" value={scheduler.shared.admitted} />
            <Kv label="Shared completed" value={scheduler.shared.completed} />
          </div>
          <div className="ai-diag-summary-grid">
            <Kv label="Max candidates/agent" value={scheduler.limits.maxCandidatesPerAgent} />
            <Kv label="Max targets/action" value={scheduler.limits.maxTargetsPerAction} />
            <Kv label="Max fact calls/decision" value={scheduler.limits.maxFactProviderCalls} />
            <Kv label="Max terms/decision" value={scheduler.limits.maxConsiderationTermsPerDecision} />
            <Kv label="Max decisions/tick" value={scheduler.limits.maxDecisionEvaluationsPerTick} />
            <Kv label="Max decisions/update" value={scheduler.limits.maxDecisionEvaluationsPerUpdate} />
            <Kv label="Max step transitions/tick" value={scheduler.limits.maxStepTransitionsPerTick} />
            <Kv label="Max Lua callbacks" value={scheduler.limits.maxConcurrentLuaCallbacks} />
          </div>
        </div>
      )}
    </div>
  );
}

export function AiDiagnosticsPanel({ s, view }: { s: Session; view: EngineViewport }) {
  useSyncExternalStore(s.subscribe, () => s.version);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<DiagTab>('overview');
  const [pinnedHistory, setPinnedHistory] = useState<AiDiagnosticHistoryEntry | null>(null);
  const [providerView, setProviderView] = useState<AiDiagnosticProviderView | undefined>();
  const providerRef = useRef<AiDiagnosticProvider | undefined>(undefined);
  const lastTargetRef = useRef(s.targetId);

  const sim = s.sim;
  const remote = s.remote;
  const canLocal = Boolean(
    sim?.isAuthoritative && (s.access.can('developer.ai.inspect') || s.access.can('developer.debug')),
  );
  const canHosted = Boolean(remote && remote.canInspectAi());
  const sourceKind: 'local' | 'hosted' | undefined = canLocal
    ? 'local'
    : remote
      ? 'hosted'
      : undefined;
  const available = canLocal || canHosted || (open && Boolean(remote));

  // Create/dispose the unified diagnostic provider when the panel opens or authoritative source changes.
  useEffect(() => {
    if (!open) {
      providerRef.current?.dispose();
      providerRef.current = undefined;
      setProviderView(undefined);
      setPinnedHistory(null);
      view.setDiagnosticNavOverlay(undefined);
      return;
    }

    let provider: AiDiagnosticProvider | undefined;
    if (canLocal && sim) {
      provider = new LocalAiDiagnosticProvider({
        sim,
        zoneId: s.active?.id || s.zone?.id || 'local',
        canInspect: true,
        addFrame: (fn) => view.addRuntimeFrame(() => fn(0)),
      });
    } else if (remote) {
      provider = new HostedAiDiagnosticProvider(remote);
    }

    if (!provider) {
      setProviderView(undefined);
      return;
    }

    providerRef.current = provider;
    const stop = provider.subscribe((next) => {
      setProviderView(next);
    });
    if (s.targetId) {
      provider.selectAgent(s.targetId);
    }

    return () => {
      stop();
      provider?.dispose();
      if (providerRef.current === provider) providerRef.current = undefined;
      view.setDiagnosticNavOverlay(undefined);
    };
  }, [open, canLocal, sim, remote, s.active?.id, s.zone?.id, view]);

  // Follow explicit viewport targeting changes while the panel is open.
  useEffect(() => {
    if (!open) {
      lastTargetRef.current = s.targetId;
      return;
    }
    const provider = providerRef.current;
    if (!provider) return;
    if (s.targetId !== lastTargetRef.current) {
      lastTargetRef.current = s.targetId;
      if (s.targetId) {
        provider.selectAgent(s.targetId);
        setPinnedHistory(null);
      }
    }
  }, [open, s.targetId, s.version]);

  // Keep the viewport navigation overlay synchronized with the inspected agent & hosted nav data.
  useEffect(() => {
    if (!open || !s.navDebug || !providerView?.selectedId) {
      view.setDiagnosticNavOverlay(undefined);
      return;
    }
    view.setDiagnosticNavOverlay({
      entityId: providerView.selectedId,
      navigation: providerView.snapshot?.agent.execution?.navigation ?? providerView.snapshot?.agent.navigation,
      hosted: providerView.source.kind === 'hosted',
    });
  }, [open, s.navDebug, providerView?.selectedId, providerView?.snapshot, providerView?.source.kind, view]);

  // Close diagnostics on Escape without exiting playtest.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        setPinnedHistory(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (!available) return null;

  const agents = providerView?.agents ?? [];
  const selectedId = providerView?.selectedId ?? '';
  const diagSnapshot: AiDiagnosticSnapshot | undefined = providerView?.snapshot;
  const snapshot = diagSnapshot?.agent;
  const selectedAgent = agents.find((agent) => agent.entityId === selectedId);
  const selectedEntity = selectedId && sim ? sim.scene.nodes.get(selectedId) : undefined;
  const selectedName = selectedAgent?.name || selectedEntity?.name || selectedId;
  const history = snapshot?.history ?? [];
  const { decision, entry: decisionEntry } = decisionForSnapshot(snapshot, pinnedHistory);
  const executionEntry = pinnedHistory?.execution ? pinnedHistory : undefined;
  const historyContext =
    pinnedHistory &&
    ((tab === 'decisions' && pinnedHistory.decision) ||
      (tab === 'execution' && pinnedHistory.execution))
      ? pinnedHistory
      : undefined;
  const activeExecutionForOverlay = snapshot?.execution;
  const agentPos = selectedId
    ? view.entityTopPosition(selectedId) ??
      (sim?.scene.nodes.has(selectedId) ? sim.scene.position(selectedId) : selectedAgent?.position)
    : undefined;
  const agentProjected = agentPos ? view.projectWorld(agentPos) : undefined;
  const targetId = activeExecutionForOverlay?.targetEntityId;
  const targetEntity = targetId && sim ? sim.scene.nodes.get(targetId) : undefined;
  const targetPos =
    activeExecutionForOverlay?.targetPoint ??
    (targetId
      ? view.entityTopPosition(targetId) ?? (sim?.scene.nodes.has(targetId) ? sim.scene.position(targetId) : undefined)
      : undefined);
  const targetProjected = targetPos ? view.projectWorld(targetPos) : undefined;

  const activeSource = providerView?.source ?? {
    kind: sourceKind ?? 'local',
    zoneId: remote?.zoneId || s.active?.id || s.zone?.id || '',
  };
  const statusKind = providerView?.state ?? 'idle';
  const statusLabel =
    statusKind === 'active'
      ? 'Live'
      : statusKind === 'connecting'
        ? 'Connecting'
        : statusKind === 'denied'
          ? 'Permission denied'
          : statusKind === 'disconnected'
            ? 'Disconnected'
            : statusKind === 'unavailable'
              ? 'Unavailable'
              : 'Idle';

  const toggleOpen = () => {
    setOpen((prev) => {
      if (prev) setPinnedHistory(null);
      return !prev;
    });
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
        AI Diagnostics
        {sourceKind === 'hosted' && <span className="ai-diag-toggle-tag">Hosted</span>}
        {open ? ' Close' : ' Open'}
      </button>
      {open && (
        <aside
          className="ai-diag-panel"
          role="region"
          aria-label="AI diagnostics"
          onPointerDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
        >
          <header className="ai-diag-head">
            <div>
              <strong>AI diagnostics</strong>
              <div className="ai-diag-source-row">
                <span className={`ai-diag-source-badge ${activeSource.kind}`}>
                  {activeSource.kind === 'hosted' ? 'HOSTED SERVER' : 'LOCAL PLAYTEST'}
                  {activeSource.zoneId ? ` · ${activeSource.zoneId}` : ''}
                </span>
                <span className={`ai-diag-status-pill ${statusKind}`}>{statusLabel}</span>
              </div>
              <small>Selected-agent capture · ~5 Hz updates{diagSnapshot?.truncated ? ' · bounded/truncated' : ''}</small>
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
              <button
                type="button"
                className="ai-diag-icon-btn"
                aria-label="Refresh agent list"
                onClick={() => providerRef.current?.refreshAgents()}
                title="Refresh AI agents"
              >
                ↻
              </button>
              <button type="button" className="ai-diag-icon-btn" aria-label="Close diagnostics" onClick={toggleOpen}>
                <X size={14} />
              </button>
            </div>
          </header>
          {providerView?.statusMessage && (
            <div className={`ai-diag-status-banner ${statusKind}`} role="status">
              {providerView.statusMessage}
            </div>
          )}
          <div className="ai-diag-controls">
            <label>
              Inspector agent
              <select
                aria-label="Diagnostic inspector agent"
                value={selectedId}
                disabled={statusKind === 'denied' || statusKind === 'disconnected'}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setPinnedHistory(null);
                  providerRef.current?.selectAgent(nextId || undefined);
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
            {s.targetId && agents.some((a) => a.entityId === s.targetId) && s.targetId !== selectedId && (
              <button
                type="button"
                className="ai-diag-small-btn"
                onClick={() => {
                  setPinnedHistory(null);
                  providerRef.current?.selectAgent(s.targetId);
                }}
              >
                Inspect selected target
              </button>
            )}
          </div>
          {!selectedId ? (
            <div className="ai-diag-body">
              <p className="ai-diag-empty">
                {statusKind === 'denied'
                  ? 'You do not have permission to inspect hosted AI diagnostics.'
                  : statusKind === 'disconnected'
                    ? 'Disconnected from the authoritative server.'
                    : 'Select an AI-enabled entity from the list or target one in the viewport. Detailed capture is disabled until an agent is selected.'}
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
                  Viewing history (pinned) · {historyContext.summary}
                  <button type="button" className="ai-diag-small-btn" onClick={() => setPinnedHistory(null)}>
                    Follow live
                  </button>
                </div>
              )}
              <div className="ai-diag-body">
                {!snapshot ? (
                  <p className="ai-diag-empty">
                    {statusKind === 'denied'
                      ? 'Permission revoked; diagnostic data cleared.'
                      : statusKind === 'unavailable'
                        ? providerView?.statusMessage || 'Diagnostic data unavailable.'
                        : statusKind === 'disconnected'
                          ? 'Disconnected from authoritative server.'
                          : 'Waiting for authoritative diagnostic snapshot…'}
                  </p>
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
                          <Kv label="AI enabled" value={snapshot.config?.enabled ? 'yes' : 'no'} />
                          <Kv label="Behaviour" value={snapshot.config?.behaviour ?? 'engine default'} />
                          <Kv label="Personality" value={snapshot.config?.personality ?? 'default'} />
                          <Kv label="Role" value={snapshot.config?.role ?? '—'} />
                          <Kv label="Dialogue role" value={snapshot.config?.dialogueRole ?? '—'} />
                          <Kv label="Social ID" value={snapshot.config?.socialId ?? '—'} full />
                          <Kv label="Sight / hearing" value={`${num(snapshot.config?.sightRadius, 1)} / ${num(snapshot.config?.hearingRadius, 1)}`} />
                          <Kv label="Move speed" value={num(snapshot.config?.moveSpeed, 2)} />
                          <Kv label="Movement profile" value={snapshot.config?.movementProfile ?? '—'} />
                          <Kv label="Decision cooldown" value={`${num(snapshot.config?.decisionCooldown, 2)}s`} />
                          <Kv label="Softmax temp" value={num(snapshot.config?.softmaxTemperature, 2)} />
                          <Kv label="Trait variation" value={num(snapshot.config?.variation, 2)} />
                          <Kv label="Built-in locomotion" value={snapshot.config?.useBuiltInLocomotion === false ? 'no' : 'yes'} />
                          <Kv label="Conspicuous" value={snapshot.config?.conspicuous ? 'yes' : 'no'} />
                        </div>
                        <div className="ai-diag-subsection">
                          <h4>Current action</h4>
                          <div className="ai-diag-summary-grid">
                            <Kv label="Action" value={snapshot.execution?.label || snapshot.execution?.actionId || 'none'} />
                            <Kv label="Step" value={formatExecutionProgress(snapshot.execution)} />
                            <Kv label="Status" value={snapshot.execution?.status ?? 'idle'} />
                            <Kv label="Execution" value={snapshot.execution?.executionId ?? '—'} />
                            {snapshot.execution?.reason && <Kv label="Reason" value={snapshot.execution.reason} full />}
                          </div>
                        </div>
                        <div className="ai-diag-subsection">
                          <h4>Last decision</h4>
                          <div className="ai-diag-summary-grid">
                            <Kv label="Outcome" value={snapshot.lastDecision?.outcome ?? 'none'} />
                            <Kv label="Selected" value={snapshot.lastDecision?.selected?.label || snapshot.lastDecision?.selected?.actionId || '—'} />
                            <Kv label="Reason" value={snapshot.lastDecision?.reason ?? '—'} />
                            <Kv label="At" value={sec(snapshot.lastDecision?.at, snapshot.simTime)} />
                            <Kv label="Scheduler state" value={snapshot.schedule?.waitingForAdmission ? 'waiting for admission' : snapshot.execution?.status === 'running' || snapshot.execution?.status === 'waiting' ? 'executing' : 'scheduled'} />
                            <Kv label="Decision cost" value={`${num(snapshot.schedule?.lastDecisionMs, 2)} ms`} />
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
                            activeHistoryId={pinnedHistory?.id ?? null}
                            onSelect={(entry) => {
                              setPinnedHistory(structuredClone(entry));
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
                          onBackLive={() => setPinnedHistory(null)}
                        />
                        <div className="ai-diag-subsection">
                          <h4>Recent history</h4>
                          <HistoryList
                            history={history.filter((entry) => entry.decision)}
                            snapTime={snapshot.simTime}
                            activeHistoryId={pinnedHistory?.id ?? null}
                            onSelect={(entry) => setPinnedHistory(structuredClone(entry))}
                          />
                        </div>
                      </>
                    )}
                    {tab === 'execution' && (
                      <>
                        <ExecutionView
                          snapshot={snapshot}
                          historyEntry={executionEntry}
                          onBackLive={() => setPinnedHistory(null)}
                        />
                        <div className="ai-diag-subsection">
                          <h4>Execution history</h4>
                          <HistoryList
                            history={history.filter((entry) => entry.kind !== 'decision')}
                            snapTime={snapshot.simTime}
                            activeHistoryId={pinnedHistory?.id ?? null}
                            onSelect={(entry) => setPinnedHistory(structuredClone(entry))}
                          />
                        </div>
                      </>
                    )}
                    {tab === 'mind' && <MindView snapshot={snapshot} />}
                    {tab === 'scheduler' && (
                      <SchedulerView
                        snapshot={snapshot}
                        processScheduler={diagSnapshot?.processScheduler}
                      />
                    )}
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
