import { MultiplayerMenu } from './multiplayer/MultiplayerMenu';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Compass, MousePointer2, Orbit, PencilRuler, Square, Terminal } from 'lucide-react';
import { UiAnchorSlot } from './components/declarative/UiAnchorSlot';
import { UiModalHost } from './components/declarative/UiModalHost';
import { uiStore } from './ui/declarative/store';
import { presentation } from './project/art';
import { EngineViewport } from './engine/viewport';
import { Session } from './engine/session';
import { startZone, ready, access, storage, resources, loadSettings, settingsManager } from './host';
import { Settings } from './Settings';
import getBridge, { resetBridge } from './scripting/runtime';
import { VFS_FILES } from './scripting/vfs';
import { Editor } from './editor/Editor';

function Interface({ s, view }: { s: Session; view: EngineViewport }) {
  useSyncExternalStore(s.subscribe, () => s.version);
  useSyncExternalStore(settingsManager.subscribe, () => settingsManager.version);
  const editing = s.mode === 'editor';
  const showHints = settingsManager.current.gameplay.showHudHints;
  useEffect(() => {
    function shortcuts(e: KeyboardEvent) {
      if (e.repeat || e.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (e.key === 'F2' && access.can('editor.access')) {
        e.preventDefault();
        s.modeTo(editing ? 'runtime' : 'editor');
        return;
      }
      if (e.key === 'Escape' && s.mode === 'playtest') {
        s.modeTo('editor');
        return;
      }
      if ((e.target as HTMLElement).closest('input,textarea,select,[contenteditable=true]')) return;
      if (
        (editing || s.mode === 'playtest') &&
        e.code === 'Backquote' &&
        access.can('developer.console')
      ) {
        s.consoleOpen = !s.consoleOpen;
        s.notify();
      }
      if (!editing) return;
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
          <Settings />
          {s.mode === 'runtime' && <MultiplayerMenu s={s} />}
          <div className="engine-ui">
            <UiAnchorSlot name="viewport-top" />
            <UiAnchorSlot name="viewport-left" />
            <UiAnchorSlot name="viewport-right" />
            <UiAnchorSlot name="viewport-bottom" />
            <UiModalHost />
          </div>
          {s.active.metadata.project === 'vale' && (
            <div className="hud">
              <div className="location">
                <Compass size={42} strokeWidth={1.25} />
                <div>
                  <small>INKFORGE</small>
                  <h1>{s.active.name}</h1>
                </div>
              </div>
              {s.remote?.notice && (
                <div className={`maintenance-banner ${s.remote.notice.state ?? ''}`} role="status">
                  {s.remote.notice.message}
                </div>
              )}
              {showHints && (
                <div className="hints">
                  <span>
                    <MousePointer2 /> Move
                  </span>
                  <span>
                    <Orbit /> Right drag to orbit
                  </span>
                  <span>
                    <kbd>E</kbd> Signal stone
                  </span>
                </div>
              )}
            </div>
          )}
          {s.mode === 'playtest' ? (
            <button className="entry" onClick={() => s.modeTo('editor')}>
              <Square size={14} />
              Stop playtest <kbd>Esc</kbd>
            </button>
          ) : (
            !s.remote &&
            access.can('editor.access') && (
              <button className="entry" onClick={() => s.modeTo('editor')}>
                <PencilRuler size={16} />
                Editor <kbd>F2</kbd>
              </button>
            )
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
    Promise.all([getBridge(), startZone(), loadSettings()])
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
