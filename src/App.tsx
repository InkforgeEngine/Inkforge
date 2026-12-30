import { CharacterPanel } from './CharacterPanel';
import { ChatPanel } from './ChatPanel';
import { Hotbar } from './Hotbar';
import { InteractionPrompt } from './InteractionPrompt';
import { PlayHud } from './PlayHud';
import { MultiplayerMenu } from './multiplayer/MultiplayerMenu';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Compass, Square, Terminal } from 'lucide-react';
import { UiAnchorSlot } from './components/declarative/UiAnchorSlot';
import { UiModalHost } from './components/declarative/UiModalHost';
import { uiStore } from './ui/declarative/store';
import { inputArbiter } from './ui/inputArbiter';
import { presentation } from './project/art';
import { EngineViewport } from './engine/viewport';
import { Session } from './engine/session';
import { startZone, ready, access, storage, resources, downloads, loadSettings, loadHotbars, loadPlayerData, settingsManager } from './host';
import getBridge, { resetBridge } from './scripting/runtime';
import { VFS_FILES } from './scripting/vfs';
import { Editor } from './editor/Editor';
import { AiDiagnosticsPanel } from './editor/AiDiagnosticsPanel';
import { NetworkDiagnosticsPanel } from './editor/NetworkDiagnosticsPanel';
import { saveSharedLibrary } from './editor/sharedLibraryClient';

const LOADING_CURTAIN_HOLD_MS = 2500;
const LOADING_CURTAIN_FADE_MS = 350;

function Interface({ s, view }: { s: Session; view: EngineViewport }) {
  useSyncExternalStore(s.subscribe, () => s.version);
  useSyncExternalStore(settingsManager.subscribe, () => settingsManager.version);
  const editing = s.mode === 'editor';
  const playActive = !editing && !s.loading && (!s.realm || !!s.remote || s.mode === 'playtest');
  const showSessionBadge = s.mode === 'playtest' || (s.mode === 'runtime' && !!s.realm);
  const worldKey = `${s.active.id}:${s.remote ? 'remote' : 'local'}`;
  const [curtain, setCurtain] = useState<'visible' | 'fading' | 'hidden'>(
    editing ? 'hidden' : 'visible',
  );
  useEffect(() => {
    if (editing) {
      setCurtain('hidden');
      return;
    }
    setCurtain('visible');
    if (s.loading) return;
    let fadeTimer: number | undefined;
    const holdTimer = window.setTimeout(() => {
      setCurtain('fading');
      fadeTimer = window.setTimeout(() => setCurtain('hidden'), LOADING_CURTAIN_FADE_MS);
    }, LOADING_CURTAIN_HOLD_MS);
    return () => {
      window.clearTimeout(holdTimer);
      if (fadeTimer !== undefined) window.clearTimeout(fadeTimer);
    };
  }, [editing, s.loading, worldKey]);
  useEffect(() => {
    if (!editing && curtain === 'visible') {
      inputArbiter.push({ id: 'loading-curtain', kind: 'system-overlay', restoreFocus: false });
    } else {
      inputArbiter.pop('loading-curtain');
    }
    return () => {
      inputArbiter.pop('loading-curtain');
    };
  }, [editing, curtain]);
  useEffect(() => {
    function shortcuts(e: KeyboardEvent) {
      if (e.repeat || e.defaultPrevented || inputArbiter.hasNativeDialog()) return;
      if (e.key === 'F2' && access.can('editor.access')) {
        if (inputArbiter.isTypingTarget(e.target)) return;
        e.preventDefault();
        if (s.mode === 'runtime' && s.realm) s.dispatchEvent(new Event('realmEditor'));
        else s.modeTo(editing ? 'runtime' : 'editor');
        return;
      }
      if (e.key === 'Escape' && s.mode === 'playtest') {
        if (s.runtimePlacement || document.querySelector('.ai-diag-panel, .net-diag-panel')) return;
        if (inputArbiter.isTypingTarget(e.target)) {
          const outcome = inputArbiter.handleEscape();
          if (outcome === 'dismissed') e.preventDefault();
          return;
        }
        const outcome = inputArbiter.handleEscape();
        if (outcome === 'dismissed') {
          e.preventDefault();
          return;
        }
        s.modeTo('editor');
        return;
      }
      if (inputArbiter.isTypingTarget(e.target)) return;
      if (
        (editing || s.mode === 'playtest') &&
        e.code === 'Backquote' &&
        access.can('developer.console')
      ) {
        s.consoleOpen = !s.consoleOpen;
        s.notify();
      }
      if (!editing) {
        if (
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          ['KeyC', 'KeyI'].includes(e.code) &&
          !inputArbiter.blocksGameplayHotkeys(e.target)
        )
          s.dispatchEvent(new Event('character'));
        return;
      }
      if ((e.ctrlKey || e.metaKey) && ['KeyZ', 'KeyY', 'KeyS'].includes(e.code)) {
        e.preventDefault();
        if (e.code === 'KeyS') void s.save().catch(s.error);
        else s.step(e.shiftKey || e.code === 'KeyY');
      }
    }
    function leave(e: BeforeUnloadEvent) {
      if (s.dirty) {
        e.preventDefault();
        e.returnValue = true;
      }
    }
    window.addEventListener('keydown', shortcuts);
    window.addEventListener('beforeunload', leave);
    return () => {
      window.removeEventListener('keydown', shortcuts);
      window.removeEventListener('beforeunload', leave);
    };
  }, [s, editing]);
  return (
    <>
      {editing ? (
        <Editor s={s} view={view} />
      ) : (
        <>
          {s.mode === 'runtime' && <MultiplayerMenu s={s} view={view} />}
          {playActive && (
            <>
              <PlayHud s={s} view={view} />
              <ChatPanel s={s} view={view} />
              <CharacterPanel s={s} view={view} />
              <InteractionPrompt s={s} view={view} />
              <Hotbar s={s} />
              <div className={s.mode === 'playtest' ? 'diagnostic-tools playtest' : 'diagnostic-tools'}>
                <AiDiagnosticsPanel s={s} view={view} />
                {s.access.can('editor.access') && <NetworkDiagnosticsPanel s={s} />}
              </div>
            </>
          )}
          <div className="engine-ui">
            <UiAnchorSlot name="viewport-top" />
            <UiAnchorSlot name="viewport-left" />
            <UiAnchorSlot name="viewport-right" />
            <UiAnchorSlot name="viewport-bottom" />
            <UiModalHost />
          </div>
          {s.remote?.notice && (
            <div className={'maintenance-banner ' + s.remote.notice.state} role="status">
              {s.remote.notice.message}
            </div>
          )}
          {s.active.metadata.project === 'vale' && (
            <div className="hud">
              <div className="location">
                <Compass size={42} strokeWidth={1.25} />
                <div>
                  <small>INKFORGE</small>
                  <h1>{s.active.name}</h1>
                </div>
              </div>
            </div>
          )}
          {s.mode === 'playtest' ? (
            <button className="entry" onClick={() => s.modeTo('editor')}>
              <Square size={14} />
              Stop playtest <kbd>Esc</kbd>
            </button>
          ) : null}
          {showSessionBadge && (
            <div className="session-badge" role="status">
              <span>{s.mode === 'playtest' ? 'Playtest' : 'Hosted'}</span>
              <span className="session-badge-detail">
                {s.mode === 'runtime' && s.realm?.gateway.name
                  ? `${s.realm.gateway.name} · ${s.zone.name}`
                  : s.zone.name}
              </span>
            </div>
          )}
        </>
      )}
      {s.consoleOpen && s.mode === 'playtest' && access.can('developer.console') && (
        <aside className="console">
          <button
            onClick={() => {
              s.consoleOpen = false;
              s.notify();
            }}
          >
            <Terminal size={15} /> Console · Close
          </button>
          {access.can('developer.debug') && <p>{s.diagnostics()}</p>}
          <pre>{s.logs.slice(-40).join('\n') || 'No messages'}</pre>
        </aside>
      )}
      {!editing && curtain !== 'hidden' && (
        <div
          className="loading-curtain"
          aria-hidden="true"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 90,
            background: '#0c1017',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            color: '#e6edf7',
            transition: `opacity ${LOADING_CURTAIN_FADE_MS}ms ease`,
            opacity: curtain === 'fading' ? 0 : 1,
            pointerEvents: curtain === 'visible' ? 'all' : 'none',
          }}
        >
          <Compass size={32} strokeWidth={1.25} />
          <div style={{ fontSize: 18, fontWeight: 600 }}>
            {s.active.name || 'Loading world'}
          </div>
          <small style={{ opacity: 0.72 }}>
            {s.loading ? 'Loading zone…' : 'Preparing world…'}
          </small>
        </div>
      )}
      {(s.message || s.loading) && (
        <div role="status" className="toast">
          {s.loading ? 'Loading zone…' : s.message}
        </div>
      )}
    </>
  );
}
export default function App() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [live, setLive] = useState<{ s: Session; view: EngineViewport }>();
  const [error, setError] = useState('');
  useEffect(() => {
    let stopped = false,
      s: Session | undefined,
      view: EngineViewport | undefined,
      unsubscribeSettings: (() => void) | undefined;
    Promise.all([getBridge(), startZone(), loadSettings(), loadHotbars(), loadPlayerData()])
      .then(([bridge, zone, initialSettings]) => {
        if (stopped) return;
        s = new Session(
          zone,
          access,
          bridge,
          VFS_FILES['engine/scene.lua'],
          storage,
          () => uiStore.reset(),
          resources,
          {
            undoLimit: () => settingsManager.current.gameplay.editorUndoLimit,
            defaultSnap: initialSettings.gameplay.editorDefaultSnap,
            networkTimeouts: () => ({
              connectTimeoutMs: settingsManager.current.online.connectTimeoutMs,
              requestTimeoutMs: settingsManager.current.online.requestTimeoutMs,
              downloadTimeoutMs: settingsManager.current.online.downloadTimeoutMs,
            }),
            downloadCache: downloads,
            persistSharedLibrary: (session, id, library) =>
              saveSharedLibrary(session, id, library),
          },
        );
        view = new EngineViewport(canvas.current!, s, presentation(), initialSettings);
        unsubscribeSettings = settingsManager.subscribe(() => {
          view?.applySettings(settingsManager.current);
        });
        setLive({ s, view });
        void ready(s).catch(s.error);
      })
      .catch((err) => {
        console.error(err);
        setError(String(err));
      });
    return () => {
      stopped = true;
      unsubscribeSettings?.();
      view?.dispose();
      s?.dispose();
      resetBridge();
    };
  }, []);
  return (
    <main className="inkforge">
      <canvas ref={canvas} tabIndex={0} aria-label="World viewport" />
      {live ? (
        <Interface {...live} />
      ) : (
        <div className="boot">
          <Compass size={42} />
          {error || 'Opening Inkforge…'}
        </div>
      )}
    </main>
  );
}
