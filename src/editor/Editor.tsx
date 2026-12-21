import {
  Boxes,
  Code2,
  Globe2,
  Layers3,
  LogOut,
  Map,
  Mountain,
  Play,
  Redo2,
  Save,
  Terminal,
  Undo2,
} from 'lucide-react';
import type { Session, Shelf } from '../engine/session';
import type { EngineViewport } from '../engine/viewport';
import { Tree, Inspector } from './Scene';
import { Markers } from './Markers';
import { ZonePanel, Sculpt } from './Terrain';
import { Scripts, Library } from './Resources';
import './editor.css';
import { Settings } from '../Settings';

const tools = { Scene: Layers3, Terrain: Mountain, Library: Boxes, Lua: Code2, Zone: Globe2 };
export function Editor({ s, view }: { s: Session; view: EngineViewport }) {
  const pane = s.shelf,
    z = s.zone;
  const hint = s.placement
    ? 'Click to place   ·   R rotate   ·   Esc finish'
    : pane === 'Terrain'
      ? 'Drag to ' + s.brush.tool.toLowerCase()
      : 'Click to select   ·   Double-click a row or press F to focus';
  return (
    <div className="editor">
      <Markers zone={z} view={view} />
      <header>
        <div className="brand">
          <img src="/mark.svg" alt="" />
          Inkforge
        </div>
        <button
          className="zone-name"
          onClick={() => {
            s.shelf = 'Zone';
            s.notify();
          }}
        >
          <Map />
          {z.name}
          {s.dirty ? ' *' : ''}
        </button>
        <div className="row">
          <button title="Undo (Ctrl Z)" disabled={!s.history.past.length} onClick={() => s.step()}>
            <Undo2 />
          </button>
          <button title="Redo (Ctrl Y)" disabled={!s.history.future.length} onClick={() => s.step(true)}>
            <Redo2 />
          </button>
        </div>
        <button className="primary play" onClick={() => s.modeTo('playtest')}>
          <Play fill="currentColor" />
          Playtest
        </button>
        <button
          className="end"
          disabled={!s.access.can('editor.save')}
          onClick={() => void s.save().catch(s.error)}
        >
          <Save />
          Save
        </button>
        <Settings editor />
        <button onClick={() => s.modeTo('runtime')}>
          <LogOut />
          Exit
        </button>
      </header>
      <nav aria-label="Workspace">
        {(Object.keys(tools) as Shelf[]).map((k) => {
          const Icon = tools[k];
          return (
            <button
              key={k}
              className={pane === k ? 'selected' : ''}
              disabled={
                (k === 'Lua' && !s.access.can('editor.scripts')) ||
                (k === 'Terrain' && !s.access.can('editor.terrain'))
              }
              onClick={() => {
                s.finish();
                s.placement = undefined;
                s.shelf = k;
                s.notify();
              }}
            >
              <Icon />
              {k}
            </button>
          );
        })}
      </nav>
      <aside key={z.id + pane} className={'left ' + (pane === 'Lua' ? 'code' : '')}>
        {pane === 'Scene' ? (
          <Tree s={s} view={view} />
        ) : pane === 'Terrain' ? (
          <Sculpt s={s} />
        ) : pane === 'Zone' ? (
          <ZonePanel s={s} view={view} />
        ) : pane === 'Library' ? (
          <Library s={s} />
        ) : (
          <Scripts s={s} />
        )}
      </aside>
      {(pane === 'Scene' || pane === 'Library' || pane === 'Lua') && (
        <aside className="right">
          <Inspector s={s} focus={view.focus} />
        </aside>
      )}
      <footer>
        <span>{hint}</span>
        <span>WASD pan · Right drag orbit · Wheel zoom</span>
        {s.access.can('developer.console') && (
          <button
            className="end"
            onClick={() => {
              s.consoleOpen = !s.consoleOpen;
              s.notify();
            }}
          >
            <Terminal />
            Console {s.logs.length || ''}
          </button>
        )}
      </footer>
    </div>
  );
}
