import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Session } from './engine/session';
import type { EngineViewport } from './engine/viewport';
import { inputArbiter } from './ui/inputArbiter';
import './chat.css';

export function ChatPanel({ s, view }: { s: Session; view: EngineViewport }) {
  useSyncExternalStore(s.subscribe, () => s.version);
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [draft, setDraft] = useState('');
  const [idle, setIdle] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const bubbleRefs = useRef(new Map<string, HTMLDivElement>());

  const messages = s.chatMessages;
  const bubbles = s.chatBubbles;

  // Auto-fade when idle for 8s after last chat activity.
  useEffect(() => {
    setIdle(false);
    const remaining = Math.max(0, 8000 - (Date.now() - (s.lastChatAt || 0)));
    if (!remaining && !messages.length) {
      setIdle(true);
      return;
    }
    const timer = window.setTimeout(() => setIdle(true), remaining || 8000);
    return () => window.clearTimeout(timer);
  }, [s.lastChatAt, messages.length]);

  // Keep scrolled to the newest message.
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  useEffect(() => {
    setDraft('');
    setFocused(false);
    inputRef.current?.blur();
  }, [s.zone.id]);

  useEffect(() => {
    if (!focused) {
      inputArbiter.pop('builtin:chat-input');
      return;
    }
    inputArbiter.push({
      id: 'builtin:chat-input',
      kind: 'keyboard-control',
      dismissible: true,
      onDismiss: () => {
        setDraft('');
        setFocused(false);
        inputRef.current?.blur();
        view.element.focus();
      },
    });
    return () => inputArbiter.pop('builtin:chat-input');
  }, [focused, view]);

  // Enter opens chat; / opens pre-filled with a command prefix.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.repeat || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (inputArbiter.blocksChatShortcut(e.target)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        setFocused(true);
        requestAnimationFrame(() => inputRef.current?.focus());
      } else if (e.key === '/') {
        e.preventDefault();
        setDraft('/');
        setFocused(true);
        requestAnimationFrame(() => {
          const el = inputRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(1, 1);
          }
        });
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Project overhead speech bubbles on every rendered frame.
  useEffect(() => {
    if (!bubbles.length) return;
    const update = () => {
      const now = Date.now();
      const w = view.element.clientWidth || window.innerWidth;
      const h = view.element.clientHeight || window.innerHeight;
      for (const b of bubbles) {
        const el = bubbleRefs.current.get(b.id);
        if (!el) continue;
        if (b.expiresAt <= now) {
          el.style.display = 'none';
          continue;
        }
        const worldPos =
          view.avatarPosition(b.sender) ??
          (b.x !== undefined && b.z !== undefined
            ? { x: b.x, y: (b.y ?? 0) + 2.2, z: b.z }
            : undefined);
        const proj = worldPos ? view.projectWorld(worldPos) : undefined;
        if (proj && proj.visible && proj.x > -60 && proj.x < w + 60 && proj.y > -20 && proj.y < h + 20) {
          el.style.display = 'block';
          el.style.transform = `translate3d(${Math.round(proj.x)}px, ${Math.round(proj.y)}px, 0) translate(-50%, -100%)`;
          el.style.opacity = b.expiresAt - now < 800 ? String(Math.max(0, (b.expiresAt - now) / 800)) : '1';
        } else {
          el.style.display = 'none';
        }
      }
    };
    update();
    return view.addRuntimeFrame(update);
  }, [bubbles, view]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (text) s.sendChat(text);
    setDraft('');
    setFocused(false);
    inputRef.current?.blur();
    view.element.focus();
  }

  const faded = idle && !focused && !hovered;
  const hiddenLog = messages.length === 0 && !focused && !hovered;

  return (
    <>
      <div className="chat-bubbles" aria-hidden="true">
        {bubbles.map((b) => (
          <div
            key={b.id}
            ref={(el) => {
              if (el) bubbleRefs.current.set(b.id, el);
              else bubbleRefs.current.delete(b.id);
            }}
            className="chat-bubble"
            style={{ display: 'none' }}
          >
            {b.text}
          </div>
        ))}
      </div>

      <section
        className={`chat-panel${faded ? ' idle' : ''}${focused ? ' active' : ''}`}
        aria-label="Chat"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {!hiddenLog && (
          <div ref={logRef} className="chat-log" role="log" aria-label="Chat messages" aria-live="polite">
            {messages.slice(-40).map((m) => (
              <div
                key={m.id}
                className={`chat-line ${m.channel}`}
                role="group"
                aria-label={`${m.channel === 'system' ? 'System message' : m.channel === 'emote' ? 'Emote' : m.channel === 'whisper' ? 'Whisper' : 'Chat message'}${m.sender ? ` from ${m.sender}` : ''}`}
              >
                {m.channel === 'zone' && m.sender && (
                  <strong className="chat-sender">{m.sender}: </strong>
                )}
                {m.channel === 'emote' && m.sender && (
                  <span className="chat-emote-sender">{m.sender} </span>
                )}
                <span>{m.text}</span>
              </div>
            ))}
          </div>
        )}
        <form className="chat-form" onSubmit={submit}>
          <input
            ref={inputRef}
            type="text"
            maxLength={300}
            value={draft}
            placeholder={focused ? 'Say something or /help…' : 'Enter to chat · /command'}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setDraft('');
                setFocused(false);
                inputRef.current?.blur();
                view.element.focus();
              }
            }}
          />
        </form>
      </section>
    </>
  );
}
