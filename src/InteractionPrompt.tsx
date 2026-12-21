import { useEffect, useMemo, useRef, useState } from 'react';
import { parseCatalog, sourceFor } from './engine/gameplay/catalog';
import { effectiveZone, librariesFor } from './engine/gameplay/library';
import type { InteractionOption } from './engine/simulation';
import type { Session } from './engine/session';
import type { EngineViewport } from './engine/viewport';
import './hotbar.css';

export function InteractionPrompt({ s, view }: { s: Session; view: EngineViewport }) {
  const libs = librariesFor(s.active);
  const eff = useMemo(() => effectiveZone(s.active), [s.active, libs]);
  const source = sourceFor(eff);
  const catalog = useMemo(() => parseCatalog(source), [source]);

  const [options, setOptions] = useState<InteractionOption[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const optionsRef = useRef<InteractionOption[]>([]);
  const signatureRef = useRef('');

  useEffect(() => {
    optionsRef.current = options;
  }, [options]);

  // Poll nearby interactive entities at ~10Hz; only re-render when options meaningfully change.
  useEffect(() => {
    const poll = () => {
      if (!s.sim) {
        if (signatureRef.current) {
          signatureRef.current = '';
          setOptions([]);
        }
        return;
      }
      const next = s.sim.nearbyInteractions(catalog);
      const sig = next.map((o) => `${o.key}=${o.actionLabel}:${o.entityName}`).join('|');
      if (sig !== signatureRef.current) {
        signatureRef.current = sig;
        setOptions(next);
        setSelectedIdx((prev) => (next.length ? Math.min(prev, next.length - 1) : 0));
      } else if (next.length) {
        // Keep world positions fresh for projection without triggering React state updates.
        optionsRef.current = next;
      }
    };
    poll();
    const timer = setInterval(poll, 100);
    return () => clearInterval(timer);
  }, [s, catalog]);

  // Smoothly project prompt anchor to screen space without triggering React renders each frame.
  useEffect(() => {
    const updatePosition = () => {
      const el = rootRef.current;
      const list = optionsRef.current;
      if (!el || !list.length) return;
      const target = list[0].worldPos;
      const proj = view.projectWorld({ x: target.x, y: target.y + 1.55, z: target.z });
      const w = view.element.clientWidth || window.innerWidth;
      const h = view.element.clientHeight || window.innerHeight;
      if (proj.visible && proj.x > 16 && proj.x < w - 16 && proj.y > 16 && proj.y < h - 120) {
        const clampedX = Math.max(120, Math.min(w - 120, proj.x));
        const clampedY = Math.max(88, Math.min(h - 160, proj.y));
        el.style.left = `${Math.round(clampedX)}px`;
        el.style.top = `${Math.round(clampedY)}px`;
        el.style.bottom = 'auto';
        el.style.transform = 'translate(-50%, -100%)';
      } else {
        el.style.left = '50%';
        el.style.top = 'auto';
        el.style.bottom = '112px';
        el.style.transform = 'translateX(-50%)';
      }
    };
    view.onRuntimeFrame = updatePosition;
    updatePosition();
    return () => {
      if (view.onRuntimeFrame === updatePosition) view.onRuntimeFrame = undefined;
    };
  }, [view, options.length]);

  // Focus a specific entity when clicked in the 3D viewport (for multi-action entities).
  useEffect(() => {
    const onFocus = (e: Event) => {
      const entityId = (e as CustomEvent<string>).detail;
      const idx = optionsRef.current.findIndex((o) => o.entityId === entityId);
      if (idx >= 0) setSelectedIdx(idx);
    };
    s.addEventListener('focusInteraction', onFocus);
    return () => s.removeEventListener('focusInteraction', onFocus);
  }, [s]);

  // E triggers highlighted interaction; Up/Down cycle when 2+ options are visible.
  useEffect(() => {
    if (!options.length) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('dialog[open]')) return;
      if ((e.target as HTMLElement)?.closest('input,select,textarea,[contenteditable=true]')) return;

      if (e.code === 'KeyE') {
        const chosen = options[selectedIdx] ?? options[0];
        if (chosen && s.sim) {
          e.preventDefault();
          s.sim.interact(chosen.entityId, chosen.actionId);
        }
      } else if (options.length > 1 && e.code === 'ArrowDown') {
        e.preventDefault();
        setSelectedIdx((i) => (i + 1) % options.length);
      } else if (options.length > 1 && e.code === 'ArrowUp') {
        e.preventDefault();
        setSelectedIdx((i) => (i + options.length - 1) % options.length);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [options, selectedIdx, s]);

  if (!options.length) return null;

  if (options.length === 1) {
    const opt = options[0];
    return (
      <div ref={rootRef} className="interact-popup single">
        <button
          type="button"
          className="interact-pill"
          onClick={() => s.sim?.interact(opt.entityId, opt.actionId)}
        >
          <kbd>E</kbd>
          <strong>{opt.actionLabel}</strong>
          <span className="interact-target">{opt.entityName}</span>
        </button>
      </div>
    );
  }

  const singleEntity = options.every((o) => o.entityId === options[0].entityId);

  return (
    <div ref={rootRef} className="interact-popup menu" role="menu" aria-label="Interactions">
      <div className="interact-head">{singleEntity ? options[0].entityName : 'Nearby'}</div>
      {options.map((opt, idx) => {
        const active = idx === selectedIdx;
        return (
          <button
            key={opt.key}
            type="button"
            role="menuitem"
            className={'interact-row' + (active ? ' active' : '')}
            onMouseEnter={() => setSelectedIdx(idx)}
            onClick={() => s.sim?.interact(opt.entityId, opt.actionId)}
          >
            <kbd className={active ? '' : 'ghost'}>E</kbd>
            <strong>{opt.actionLabel}</strong>
            {!singleEntity && <span className="interact-target">{opt.entityName}</span>}
          </button>
        );
      })}
      <div className="interact-foot">↑↓ Select · E Confirm</div>
    </div>
  );
}
