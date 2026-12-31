import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { BookOpen, Check, Circle, Crosshair, Heart, X } from 'lucide-react';
import type { Session } from './engine/session';
import type { EngineViewport } from './engine/viewport';
import { inputArbiter } from './ui/inputArbiter';
import './playhud.css';

function pickPrimaryPool(pools: Record<string, { current: number; max: number }> | undefined) {
  if (!pools) return undefined;
  return (
    pools.health ??
    pools.hp ??
    Object.values(pools)[0]
  );
}

export function PlayHud({ s, view }: { s: Session; view: EngineViewport }) {
  useSyncExternalStore(s.subscribe, () => s.version);

  const hud = s.hudConfig;
  const distRef = useRef<HTMLSpanElement>(null);
  const markerRef = useRef<HTMLDivElement>(null);
  const lastDistRef = useRef('');
  const localActor = s.sim?.context.localActorId ?? (s.realm ? s.realm.account : 'player:local');
  const playerVitals = s.actorVitals.get(localActor) ?? s.characterSheet?.vitals;
  const playerPoolEntries = useMemo(() => Object.entries(playerVitals ?? {}), [playerVitals]);

  const targetEntity = s.targetId ? s.graph.nodes.get(s.targetId) : undefined;
  const targetHostile = Boolean(
    targetEntity && s.sim?.isFactionHostile('player', targetEntity.faction),
  );
  const targetPool = useMemo(() => {
    if (!targetEntity) return undefined;
    return pickPrimaryPool(
      s.actorVitals.get('npc:' + targetEntity.id) ?? s.actorVitals.get(targetEntity.id),
    );
  }, [targetEntity, s.actorVitals, s.version]);

  const targetDistance = useMemo(() => {
    if (!targetEntity || !s.sim) return undefined;
    const pos = s.graph.position(targetEntity.id);
    const p = s.sim.player;
    return Math.hypot(pos.x - p.x, pos.y - p.y, pos.z - p.z);
  }, [targetEntity, s.sim, s.graph, s.version]);

  // Keep target distance and world-space target nameplate synced every rendered frame.
  useEffect(() => {
    lastDistRef.current = '';
    if (!targetEntity) return;
    const targetId = targetEntity.id;
    const update = () => {
      if (!s.sim || !s.graph.nodes.has(targetId) || !s.graph.enabled.has(targetId)) {
        if (markerRef.current) markerRef.current.style.display = 'none';
        return;
      }
      if (distRef.current) {
        const pos = s.graph.position(targetId);
        const p = s.sim.player;
        const text = `${Math.round(Math.hypot(pos.x - p.x, pos.y - p.y, pos.z - p.z))}m`;
        if (text !== lastDistRef.current) {
          lastDistRef.current = text;
          distRef.current.textContent = text;
        }
      }
      const marker = markerRef.current;
      if (marker) {
        const top = view.entityTopPosition(targetId);
        const proj = top ? view.projectWorld(top) : undefined;
        const w = view.element.clientWidth || window.innerWidth;
        const h = view.element.clientHeight || window.innerHeight;
        if (proj && proj.visible && proj.x > -40 && proj.x < w + 40 && proj.y > -20 && proj.y < h + 20) {
          marker.style.display = 'flex';
          marker.style.transform = `translate3d(${Math.round(proj.x)}px, ${Math.round(proj.y)}px, 0) translate(-50%, -100%)`;
        } else {
          marker.style.display = 'none';
        }
      }
    };
    update();
    return view.addRuntimeFrame(update);
  }, [s, view, targetEntity?.id]);

  useEffect(() => {
    if (!s.dialogue) {
      inputArbiter.pop('builtin:dialogue');
      return;
    }
    inputArbiter.push({
      id: 'builtin:dialogue',
      kind: 'modal',
      dismissible: true,
      restoreFocus: true,
      onDismiss: () => s.closeDialogue(),
    });
    return () => inputArbiter.pop('builtin:dialogue');
  }, [s, Boolean(s.dialogue)]);

  useEffect(() => {
    if (!s.journalOpen) {
      inputArbiter.pop('builtin:journal');
      return;
    }
    inputArbiter.push({
      id: 'builtin:journal',
      kind: 'non-modal-panel',
      dismissible: true,
      onDismiss: () => {
        if (s.journalOpen) s.toggleJournal();
      },
    });
    return () => inputArbiter.pop('builtin:journal');
  }, [s, s.journalOpen]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.repeat || e.defaultPrevented) return;
      if (inputArbiter.hasNativeDialog() || inputArbiter.isTypingTarget(e.target)) return;

      if (s.dialogue && hud.dialogue !== false && /^[0-9]$|^[-=]$/.test(e.key)) {
        const idx = /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : -1;
        const choice = idx >= 0 ? s.dialogue.choices[idx] : undefined;
        e.preventDefault();
        if (choice?.enabled) s.chooseDialogue(choice.id);
        return;
      }

      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        e.code === 'KeyJ' &&
        hud.journal !== false &&
        !inputArbiter.blocksGameplayHotkeys(e.target)
      ) {
        e.preventDefault();
        s.toggleJournal();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [s, hud.dialogue, hud.journal]);

  const activeEntries = s.journal.filter((e) => e.state === 'active');
  const completeEntries = s.journal.filter((e) => e.state === 'complete');

  return (
    <div className="playhud" aria-live="polite">
      {/* Floating combat & status feedback */}
      {hud.feedback !== false && s.feedback.length > 0 && (
        <div className="ph-feedback-layer" aria-hidden="true">
          {s.feedback.map((f) => {
            let left = '50%';
            let top = '38%';
            if (f.x !== undefined && f.z !== undefined && s.projectWorld) {
              const pt = s.projectWorld(f.x, f.y ?? 0, f.z);
              if (!pt || !pt.visible) return null;
              left = `${pt.x}px`;
              top = `${pt.y}px`;
            }
            return (
              <span
                key={f.id}
                className={'ph-float ' + (f.kind ?? 'info')}
                style={{ left, top }}
              >
                {f.text}
              </span>
            );
          })}
        </div>
      )}

      {/* Player vitals */}
      {hud.vitals !== false && playerPoolEntries.length > 0 && (
        <div className="ph-vitals" role="region" aria-label="Player vitals">
          {playerPoolEntries.map(([poolId, v]) => {
            const pct = v.max > 0 ? Math.max(0, Math.min(100, (v.current / v.max) * 100)) : 0;
            const isHp = poolId === 'health' || poolId === 'hp';
            return (
              <div key={poolId} className={'ph-pool ' + (isHp ? 'hp' : 'res')}>
                <div className="ph-pool-label">
                  {isHp && <Heart size={11} />}
                  <span>{poolId}</span>
                  <strong>
                    {Math.round(v.current)} / {Math.round(v.max)}
                  </strong>
                </div>
                <div className="ph-bar">
                  <div className="ph-bar-fill" style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Target frame */}
      {hud.target !== false && targetEntity && (
        <>
          <div
            ref={markerRef}
            className={'ph-target-world ' + (targetHostile ? 'hostile' : 'friendly')}
            aria-hidden="true"
          >
            <span className="ph-target-world-name">{targetEntity.name || targetEntity.id}</span>
            {targetPool && (
              <div className="ph-target-world-bar">
                <div
                  className={'ph-target-world-fill ' + (targetHostile ? 'hostile' : 'friendly')}
                  style={{
                    width: `${
                      targetPool.max > 0
                        ? Math.max(0, Math.min(100, (targetPool.current / targetPool.max) * 100))
                        : 0
                    }%`,
                  }}
                />
              </div>
            )}
            <span className="ph-target-world-arrow" />
          </div>
          <div
            className={'ph-target ' + (targetHostile ? 'hostile' : 'friendly')}
            role="region"
            aria-label={`Target ${targetEntity.name}`}
          >
            <div className="ph-target-head">
              <Crosshair size={13} className="ph-target-icon" />
              <span className="ph-target-name">{targetEntity.name || targetEntity.id}</span>
              {targetEntity.faction && (
                <span className={'ph-faction ' + (targetHostile ? 'hostile' : '')}>
                  {targetEntity.faction}
                </span>
              )}
              <span ref={distRef} className="ph-dist">
                {targetDistance !== undefined ? `${Math.round(targetDistance)}m` : ''}
              </span>
              <button
                type="button"
                className="ph-icon-btn"
                aria-label="Clear target"
                onClick={() => s.setTarget('')}
              >
                <X size={12} />
              </button>
            </div>
            {targetPool && (
              <div className="ph-bar">
                <div
                  className="ph-bar-fill target"
                  style={{
                    width: `${
                      targetPool.max > 0
                        ? Math.max(0, Math.min(100, (targetPool.current / targetPool.max) * 100))
                        : 0
                    }%`,
                  }}
                />
                <span className="ph-bar-text">
                  {Math.round(targetPool.current)} / {Math.round(targetPool.max)}
                </span>
              </div>
            )}
          </div>
        </>
      )}

      {/* Conversation dialog */}
      {hud.dialogue !== false && s.dialogue && (
        <section className="ph-dialogue" role="dialog" aria-label={s.dialogue.speaker || 'Conversation'}>
          <header className="ph-dialogue-head">
            <span>{s.dialogue.speaker || 'Conversation'}</span>
            <button
              type="button"
              className="ph-icon-btn"
              aria-label="Close conversation"
              onClick={() => s.closeDialogue()}
            >
              <X size={14} />
            </button>
          </header>
          <p className="ph-dialogue-line">{s.dialogue.line}</p>
          {s.dialogue.choices.length > 0 && (
            <div className="ph-dialogue-choices">
              {s.dialogue.choices.map((c, idx) => (
                <button
                  key={c.id}
                  type="button"
                  disabled={!c.enabled}
                  className="ph-choice"
                  onClick={() => s.chooseDialogue(c.id)}
                >
                  <kbd>{idx + 1}</kbd>
                  <span>{c.text}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Narrative journal drawer */}
      {hud.journal !== false && s.journalOpen && (
        <aside className="ph-journal" role="region" aria-label="Journal">
          <header className="ph-journal-head">
            <BookOpen size={15} />
            <span>Journal</span>
            <button
              type="button"
              className="ph-icon-btn"
              aria-label="Close journal"
              onClick={() => s.toggleJournal()}
            >
              <X size={14} />
            </button>
          </header>
          <div className="ph-journal-body">
            {s.journal.length === 0 ? (
              <p className="ph-empty">No active entries yet.</p>
            ) : (
              <>
                {activeEntries.map((entry) => (
                  <article key={entry.id} className="ph-entry">
                    <h4>{entry.title}</h4>
                    {entry.description && <p className="ph-entry-desc">{entry.description}</p>}
                    <ul>
                      {entry.objectives.map((obj) => (
                        <li key={obj.id} className={obj.done ? 'done' : ''}>
                          {obj.done ? <Check size={12} /> : <Circle size={9} />}
                          <span>{obj.text}</span>
                        </li>
                      ))}
                    </ul>
                  </article>
                ))}
                {completeEntries.length > 0 && (
                  <div className="ph-complete-group">
                    <small>Completed</small>
                    {completeEntries.map((entry) => (
                      <article key={entry.id} className="ph-entry complete">
                        <h4>
                          <Check size={12} /> {entry.title}
                        </h4>
                      </article>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
      )}

      {s.isLocalPlayerDead && (
        <div className="ph-death-overlay" role="dialog" aria-modal="true" aria-label="You died">
          <div className="ph-death-card">
            <h2>You Died</h2>
            {s.localDeathInfo?.source && (
              <p>Defeated by {s.localDeathInfo.source}</p>
            )}
            <button type="button" className="ph-respawn-btn" onClick={() => s.requestRespawn()}>
              Respawn
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
