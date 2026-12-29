import { RpgEditor } from './RpgEditor';
import { PaletteEditor } from './PaletteEditor';
import { SharedLibraryModal } from './SharedLibraryModal';
import { GatewayContentModal } from './GatewayContentModal';
import { effectiveZone } from '../engine/gameplay/library';
import { useEffect, useRef, useState } from 'react';
import {
  AiEditor,
  type AiWorkspaceTarget,
} from './AiEditor';
import {
  Bot,
  Boxes,
  Box,
  Swords,
  Cloud,
  Code2,
  Globe,
  Globe2,
  Layers3,
  LogOut,
  Map,
  Maximize2,
  Mountain,
  MousePointer2,
  Move,
  Palette,
  Play,
  Redo2,
  RotateCw,
  Save,
  Scissors,
  Spline,
  Terminal,
  Undo2,
} from 'lucide-react';
import { entity } from '../engine/scene';
import type { Session, Shelf } from '../engine/session';
import type { EngineViewport } from '../engine/viewport';
import { Tree, Inspector, duplicateSelected } from './Scene';
import { Markers } from './Markers';
import { ZonePanel, Sculpt } from './Terrain';
import { Scripts, beginPlacement } from './Resources';
import { ProjectDock, type DockTab } from './ProjectDock';
import { RemoteDialog, formatCountdown } from './RemoteDialog';
import { Num } from './fields';
import { getDrag, readDrag } from './dnd';
import { attachScriptToEntity, baseName } from './vfs';
import './editor.css';
import { Settings } from '../Settings';

const tools: Record<Shelf, typeof Layers3> = {
  Scene: Layers3,
  Terrain: Mountain,
  Library: Boxes,
  Materials: Palette,
  Lua: Code2,
  RPG: Swords,
  Zone: Globe2,
  Dimensions: Box,
  AI: Bot,
};

const clampVal = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export function Editor({ s, view }: { s: Session; view: EngineViewport }) {
  const pane = s.shelf,
    z = s.zone;
  const [open, toggle] = useState<Set<string>>(() => new Set());
  const [query, search] = useState('');
  const [dockTab, setDockTab] = useState<DockTab>('Project');
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [activeScript, setActiveScript] = useState<string>('');
  const [activeMaterialId, setActiveMaterialId] = useState<string | undefined>();
  const [rpgTarget, setRpgTarget] = useState<{ page: string; id: string } | undefined>();
  const [aiTarget, setAiTarget] = useState<AiWorkspaceTarget | undefined>();
  const aiReturnSelection = useRef('');
  const [leftW, setLeftW] = useState(240);
  const [rightW, setRightW] = useState(256);
  const [dockH, setDockH] = useState(185);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [sharedOpen, setSharedOpen] = useState(false);
  const [gatewayOpen, setGatewayOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const dragRef = useRef<{ kind: 'left' | 'right' | 'dock'; start: number; origin: number } | null>(
    null,
  );
  const ra = s.remoteAuthor;

  useEffect(() => {
    if (!ra || ra.state !== 'closing') return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [ra, ra?.state, ra?.endsAt]);

  useEffect(() => {
    toggle(new Set());
    search('');
    setActiveScript('');
  }, [z.id]);

  // Sync `` ` `` console toggle in Editor mode with the docked Console tab.
  useEffect(() => {
    if (s.consoleOpen) {
      if (pane === 'Lua' || pane === 'RPG' || pane === 'Materials' || pane === 'AI') {
        s.shelf = 'Scene';
        s.notify();
      }
      setDockTab('Console');
      setDockCollapsed(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.consoleOpen]);

  // Ctrl+D duplicates selected entity in Editor mode.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if ((e.target as HTMLElement).closest('input,textarea,select,[contenteditable=true]')) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        e.code === 'KeyD' &&
        s.current &&
        s.access.can('editor.entities')
      ) {
        e.preventDefault();
        try {
          duplicateSelected(s);
        } catch (err) {
          s.error(err);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [s]);

  // Resize splitters.
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === 'left') setLeftW(clampVal(d.origin + (e.clientX - d.start), 200, 440));
      else if (d.kind === 'right') setRightW(clampVal(d.origin - (e.clientX - d.start), 220, 440));
      else setDockH(clampVal(d.origin - (e.clientY - d.start), 130, 440));
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  // Drag-and-drop directly onto the 3D viewport canvas.
  useEffect(() => {
    const canvas = view.element;
    const onDragOver = (e: DragEvent) => {
      const drag = getDrag();
      if (!drag || !s.access.can('editor.entities')) return;
      if (
        drag.kind === 'prefab' ||
        drag.kind === 'model' ||
        drag.kind === 'script' ||
        drag.kind === 'catalog'
      ) {
        e.preventDefault();
      }
    };
    const onDrop = async (e: DragEvent) => {
      const drag = readDrag(e);
      if (!drag || !s.access.can('editor.entities')) return;
      if (s.prefabEdit) {
        s.toast('Finish or cancel prefab source editing first.');
        return;
      }
      if (
        drag.kind !== 'prefab' &&
        drag.kind !== 'model' &&
        drag.kind !== 'script' &&
        drag.kind !== 'catalog'
      )
        return;
      e.preventDefault();
      try {
        if (drag.kind === 'script') {
          const hitId = view.pickEntity(e.clientX, e.clientY);
          if (hitId) attachScriptToEntity(s, hitId, drag.id);
          else s.toast('Drop a script onto an entity to attach it.');
          return;
        }
        const p = view.pickTerrain(e.clientX, e.clientY);
        if (!p) return;
        if (drag.kind === 'prefab') {
          const eff = effectiveZone(s.zone);
          const prefab = eff.prefabs[drag.id];
          if (!prefab) return;
          s.placement = { prefab, ref: drag.id };
          s.scale = prefab.nodes[0].transform.scale;
          s.rotation = prefab.nodes[0].transform.yaw;
          s.place(p);
          s.placement = undefined;
          s.notify();
        } else if (drag.kind === 'model') {
          s.add([entity(baseName(drag.id), s.at(p), drag.id)]);
        } else if (drag.kind === 'catalog') {
          const desc = s.resources.list().find((d) => d.id === drag.id);
          if (!desc) return;
          await s.install(desc);
          if (desc.kind === 'prefab') {
            beginPlacement(s, s.zone.prefabs[desc.id], desc.id);
            s.place(p);
            s.placement = undefined;
            s.notify();
          } else if (desc.kind === 'model') {
            s.add([entity(baseName(desc.id), s.at(p), desc.id)]);
          }
          s.toast('Placed ' + baseName(desc.id));
        }
      } catch (err) {
        s.error(err);
      }
    };
    canvas.addEventListener('dragover', onDragOver);
    canvas.addEventListener('drop', onDrop);
    return () => {
      canvas.removeEventListener('dragover', onDragOver);
      canvas.removeEventListener('drop', onDrop);
    };
  }, [s, view]);

  const openScriptInIDE = (key: string) => {
    setActiveScript(key);
    s.finish();
    s.placement = undefined;
    s.shelf = 'Lua';
    s.notify();
  };

  const openRpgRecord = (page: string, id: string) => {
    setRpgTarget({ page, id });
    s.finish();
    s.placement = undefined;
    s.shelf = 'RPG';
    s.notify();
  };

  const openMaterialEditor = (materialId?: string) => {
    setActiveMaterialId(materialId);
    s.finish();
    s.placement = undefined;
    s.shelf = 'Materials';
    s.notify();
  };

  const openAiRecord = (
    kind:
      | 'channel'
      | 'profile'
      | 'behaviours'
      | 'actions'
      | 'considerations'
      | 'personalities'
      | 'situations'
      | 'factProviders',
    id: string,
  ) => {
    aiReturnSelection.current = s.selected;
    setAiTarget({
      section:
        kind === 'profile'
          ? 'profiles'
          : kind === 'channel'
            ? 'channels'
            : kind,
      id,
    });
    s.finish();
    s.placement = undefined;
    s.shelf = 'AI';
    s.notify();
  };

  const openSceneEntityFromAi = (id: string) => {
    if (!s.scene.nodes.has(id)) return;
    s.select(id);
    view.focus();
  };

  const returnToSceneFromAi = () => {
    const id = aiReturnSelection.current || s.selected;
    if (id && s.scene.nodes.has(id)) s.select(id);
    else {
      s.shelf = 'Scene';
      s.notify();
    }
  };

  const showInspector = pane === 'Scene' || pane === 'Lua';
  const showDock = pane !== 'Lua' && pane !== 'RPG' && pane !== 'Materials' && pane !== 'AI';
  const hint = s.placement
    ? 'Click viewport to place   ·   R rotate   ·   Esc finish'
    : pane === 'Terrain'
      ? 'Drag to ' + s.brush.tool.toLowerCase()
      : pane === 'Materials'
        ? 'Palette materials   ·   Export palette.yaml for YamAssetStudio   ·   Ctrl+S save'
        : pane === 'RPG'
          ? 'RPG definitions   ·   Ctrl+S save   ·   Playtest to try the starting loadout'
          : pane === 'Lua'
            ? 'Ctrl+S apply & save   ·   Drag scripts onto entities or folders'
            : pane === 'AI'
              ? 'AI definitions: behaviours, actions, considerations, affordances, personalities, situations and fact providers   ·   Ctrl+S save'
              : 'Click select   ·   Double-click or F focus   ·   Drag assets into viewport';

  return (
    <div
      className="editor"
      style={
        {
          '--left-w': `${leftW}px`,
          '--right-w': `${showInspector ? rightW : 0}px`,
          '--dock-h': `${showDock ? (dockCollapsed ? 34 : dockH) : 0}px`,
        } as React.CSSProperties
      }
    >
      {showDock && <Markers s={s} view={view} />}
      <header>
        <div className="brand">
          <img src="/mark.svg" alt="" />
          Inkforge
        </div>
        <button
          className="zone-name"
          onClick={() => {
            if (s.prefabEdit) {
              s.toast('Finish or cancel prefab source editing first.');
              return;
            }
            s.shelf = z.dimension ? 'Dimensions' : 'Zone';
            s.notify();
          }}
        >
          <Map />
          {z.name}
          {s.dirty ? ' *' : ''}
        </button>
        {!ra?.space?.pocket && (
          <button
            type="button"
            className="shared-header-btn"
            title="Manage shared libraries (models, prefabs, scripts, materials & RPG)"
            onClick={() => setSharedOpen(true)}
          >
            <Globe size={13} />
            Shared{(z.libraryRefs?.length ?? 0) > 0 ? ` (${z.libraryRefs!.length})` : ''}
          </button>
        )}
        <button
          type="button"
          className="shared-header-btn gateway-header-btn"
          title="Connect to a gateway, publish and browse shared content"
          onClick={() => setGatewayOpen(true)}
        >
          <Cloud size={13} />
          Gateway
        </button>
        {ra ? (
          <div className="remote-header-pill" title={`Connected to ${ra.realmName} · ${ra.zoneId}`}>
            <Cloud />
            <span>
              {ra.realmName} · r{ra.revision}
            </span>
            <span className={`state-pill ${ra.state}`}>
              {ra.state === 'closing' ? `Closing ${formatCountdown(ra.endsAt, now)}` : ra.state}
            </span>
            {ra.editors.length > 1 && <span className="rev-badge">{ra.editors.length} editors</span>}
            {ra.syncStatus === 'error' && (
              <span className="rev-badge" title={ra.lastError || 'Remote authoring connection lost'}>
                sync error
              </span>
            )}
            {ra.permissions.read &&
              !ra.permissions.edit &&
              !ra.permissions.resources &&
              !ra.permissions.scripts && <span className="rev-badge">read-only</span>}
            {ra.syncProgress && <span className="rev-badge">{ra.syncProgress}</span>}
            <button type="button" onClick={() => setRemoteOpen(true)}>
              Worlds
            </button>
            <button
              type="button"
              onClick={() => {
                if (
                  (s.dirty || ra.syncStatus === 'syncing' || ra.syncStatus === 'saving') &&
                  !window.confirm(
                    'Disconnect with pending edits? Local drafts will be lost and server edits may still need saving.',
                  )
                )
                  return;
                s.closeRemote();
              }}
            >
              Disconnect
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="remote-open-btn"
            title="Open a server-hosted world for remote authoring"
            onClick={() => setRemoteOpen(true)}
          >
            <Cloud />
            Remote
          </button>
        )}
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
        {ra && (
          <>
            <button
              title="Discard unsaved changes for every connected editor"
              disabled={
                !ra.permissions.edit ||
                ra.state !== 'maintenance' ||
                ra.syncStatus !== 'ready' ||
                !s.dirty
              }
              onClick={() => {
                if (window.confirm('Discard all unsaved changes for every connected editor?'))
                  ra.discard();
              }}
            >
              Discard
            </button>
            <button
              title="Replace the shared draft with the published world for every connected editor"
              disabled={!ra.permissions.edit || ra.state !== 'maintenance' || ra.syncStatus !== 'ready'}
              onClick={() => {
                if (window.confirm('Replace the shared draft with the published world for every connected editor?'))
                  ra.revert();
              }}
            >
              Revert
            </button>
          </>
        )}
        <Settings editor />
        <button onClick={() => s.modeTo('runtime')}>
          <LogOut />
          Exit
        </button>
      </header>

      <nav aria-label="Workspace">
        {(Object.keys(tools) as Shelf[]).map((k) => {
          if (ra?.space?.pocket && ['Zone', 'RPG', 'Lua', 'AI'].includes(k)) return null;
          const Icon = tools[k];
          const hasDrafts = k === 'Lua' && s.drafts.size > 0;
          const isSelected =
            k === 'Library'
              ? showDock && !dockCollapsed && (dockTab === 'Project' || dockTab === 'Catalog')
              : pane === k;
          return (
            <button
              key={k}
              className={isSelected ? 'selected' : ''}
              title={hasDrafts ? `${k} (${s.drafts.size} unapplied)` : k}
              disabled={
                (k === 'RPG' &&
                  (!s.access.can('editor.scripts') ||
                    (!!ra &&
                      (!ra.permissions.edit || !ra.permissions['scripts.server'] || !!ra.space)))) ||
                (k === 'Lua' && !s.access.can('editor.scripts')) ||
                (k === 'AI' &&
                  (!s.access.can('editor.scripts') ||
                    (!!ra &&
                      (!ra.permissions.edit || !ra.permissions['scripts.server'] || !!ra.space)))) ||
                (k === 'Zone' && !!ra?.space) ||
                (k === 'Terrain' &&
                  (z.terrain.grid.empty ||
                    ra?.space?.allowTerrain === false ||
                    !s.access.can('editor.terrain')))
              }
              onClick={() => {
                if (s.prefabEdit && k !== 'Scene') {
                  s.toast('Finish or cancel prefab source editing first.');
                  return;
                }
                if (k === 'Library') {
                  s.finish();
                  s.shelf = 'Scene';
                  setDockTab('Project');
                  setDockCollapsed(false);
                  s.notify();
                  return;
                }
                s.finish();
                s.placement = undefined;
                if (k === 'AI') setAiTarget(undefined);
                s.shelf = k;
                s.notify();
              }}
            >
              <Icon />
              {k}
              {hasDrafts && <i className="dot" aria-label="Unapplied script changes" />}
            </button>
          );
        })}
      </nav>

      {pane === 'Materials' ? (
        <section className="lua-ide-shell" aria-label="Materials and palette workspace">
          <PaletteEditor
            key={z.id}
            s={s}
            initialMaterialId={activeMaterialId}
            onOpenSharedLibs={() => setSharedOpen(true)}
          />
        </section>
      ) : pane === 'RPG' ? (
        <section className="lua-ide-shell" aria-label="RPG workspace">
          <RpgEditor
            key={z.id}
            s={s}
            onOpenScript={openScriptInIDE}
            onOpenAi={(kind, id) => openAiRecord(kind, id)}
            initialTarget={rpgTarget}
            onConsumeTarget={() => setRpgTarget(undefined)}
          />
        </section>
      ) : pane === 'Lua' ? (
        <section className="lua-ide-shell" aria-label="Lua script workspace">
          <Scripts
            s={s}
            activeScript={activeScript}
            onSelectScript={setActiveScript}
            onOpenSharedLibs={() => setSharedOpen(true)}
          />
        </section>
      ) : pane === 'AI' ? (
        <section className="lua-ide-shell" aria-label="AI workspace">
          <AiEditor
            key={z.id}
            s={s}
            initialTarget={aiTarget}
            onConsumeTarget={() => setAiTarget(undefined)}
            onBackToScene={returnToSceneFromAi}
            onOpenSceneEntity={openSceneEntityFromAi}
            onOpenScript={openScriptInIDE}
          />
        </section>
      ) : (
        <aside key={z.id} className="left">
          {s.prefabEdit && (
            <div className="prefab-edit-banner" role="status">
              <strong>Editing prefab source</strong>
              <span>
                {s.prefabEdit.originalPrefab.name} ·{' '}
                {s.prefabEdit.owner === 'local'
                  ? 'This Zone (Local)'
                  : s.prefabEdit.owner === 'resource'
                    ? 'Gateway resource'
                    : `Shared library${s.prefabEdit.libraryId ? ' · ' + s.prefabEdit.libraryId : ''}`}
              </span>
              <small>
                Changes update instances while preserving explicit overrides. Root transform defines
                the prefab local origin; placed instances keep their own transform.
              </small>
              <div className="row">
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    if (s.prefabEdit?.owner === 'resource') {
                      void s.commitGatewayPrefabEdit(false).catch(s.error);
                      return;
                    }
                    try {
                      s.commitPrefabEdit();
                    } catch (err) {
                      s.error(err);
                    }
                  }}
                >
                  {s.prefabEdit?.owner === 'resource' ? 'Save draft revision' : 'Done'}
                </button>
                {s.prefabEdit?.owner === 'resource' &&
                  s.gatewayContent?.canPublish() && (
                    <button
                      type="button"
                      onClick={() => {
                        void s.commitGatewayPrefabEdit(true).catch(s.error);
                      }}
                    >
                      Publish new revision
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() => {
                    if (
                      !s.prefabEditChanged() ||
                      confirm('Discard all prefab source changes?')
                    )
                      s.cancelPrefabEdit();
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          {pane === 'Scene' || pane === 'Library' ? (
            <Tree s={s} view={view} open={open} toggle={toggle} query={query} search={search} />
          ) : pane === 'Terrain' ? (
            <Sculpt s={s} />
          ) : (
            <ZonePanel
              key={s.zone.id}
              s={s}
              view={view}
              onOpenRemote={() => setRemoteOpen(true)}
              onOpenSharedLibs={() => setSharedOpen(true)}
            />
          )}
          <div
            className="splitter-v right-edge"
            title="Drag to resize"
            onPointerDown={(e) => {
              e.preventDefault();
              dragRef.current = { kind: 'left', start: e.clientX, origin: leftW };
            }}
          />
        </aside>
      )}

      {showInspector && (
        <aside className="right">
          <div
            className="splitter-v left-edge"
            title="Drag to resize"
            onPointerDown={(e) => {
              e.preventDefault();
              dragRef.current = { kind: 'right', start: e.clientX, origin: rightW };
            }}
          />
          <Inspector
            s={s}
            focus={view.focus}
            onOpenScript={openScriptInIDE}
            onOpenRpgNpc={(archId) => openRpgRecord('npcs', archId)}
            onOpenAi={openAiRecord}
            onOpenGateway={() => setGatewayOpen(true)}
          />
        </aside>
      )}

      {showDock && (z.dimension === 'dungeon' || z.entities.some((e) => e.dungeon)) && (
        <div className="dungeon-view-bar" role="group" aria-label="Dungeon viewport tools">
          {(
            [
              ['select', 'Select', MousePointer2],
              ['move', 'Move section', Move],
              ['resize', 'Resize section', Maximize2],
              ['rotate', 'Rotate section', RotateCw],
              ['drawTunnel', 'Draw tunnel', Spline],
              ['cutTunnel', 'Cut tunnel', Scissors],
            ] as const
          ).map(([id, title, Icon]) => (
            <button
              key={id}
              type="button"
              className={s.dungeonTool === id ? 'chosen' : ''}
              title={title}
              aria-label={title}
              onClick={() => {
                s.dungeonTool = id;
                if (id !== 'drawTunnel') s.dungeonDrawFrom = undefined;
                s.notify();
              }}
            >
              <Icon size={13} />
            </button>
          ))}
          <span className="dungeon-bar-sep" aria-hidden="true" />
          <button
            type="button"
            className={s.dungeonView === 'interior' ? 'chosen' : ''}
            title="Interior: cull near walls to see inside"
            onClick={() => {
              s.dungeonView = 'interior';
              s.notify();
            }}
          >
            Interior
          </button>
          <button
            type="button"
            className={s.dungeonView === 'skinned' ? 'chosen' : ''}
            title="Skinned: show exterior rock shell"
            onClick={() => {
              s.dungeonView = 'skinned';
              s.notify();
            }}
          >
            Skinned
          </button>
        </div>
      )}

      {showDock && s.placement && (
        <div className="placement-bar" role="region" aria-label="Placement controls">
          <strong>Placing {baseName(s.placement.prefab.name)}</strong>
          <Num
            label="Rot"
            value={s.rotation}
            step={15}
            set={(v) => {
              s.rotation = v;
              s.notify();
            }}
          />
          <Num
            label="Scale"
            value={s.scale}
            min={0.01}
            set={(v) => {
              s.scale = v;
              s.notify();
            }}
          />
          <label>
            <input
              type="checkbox"
              checked={s.snap}
              onChange={() => {
                s.snap = !s.snap;
                s.notify();
              }}
            />
            Snap
          </label>
          <button
            type="button"
            className="primary"
            onClick={() => {
              s.placement = undefined;
              s.notify();
            }}
          >
            End placement
          </button>
        </div>
      )}

      {showDock && (
        <ProjectDock
          s={s}
          tab={dockTab}
          setTab={setDockTab}
          collapsed={dockCollapsed}
          setCollapsed={(next) => {
            setDockCollapsed(next);
            if (next && dockTab === 'Console') s.consoleOpen = false;
          }}
          height={dockH}
          onResizeStart={(e) => {
            e.preventDefault();
            dragRef.current = { kind: 'dock', start: e.clientY, origin: dockH };
          }}
          onOpenScript={openScriptInIDE}
          onOpenMaterial={openMaterialEditor}
          onOpenSharedLibs={() => setSharedOpen(true)}
        />
      )}

      {ra?.conflictReason && (
        <div className="remote-conflict-banner" role="alert">
          <span>Conflict: {ra.conflictReason}</span>
          <button type="button" onClick={() => void ra.downloadWorld().catch(s.error)}>
            Reload latest
          </button>
        </div>
      )}
      <RemoteDialog s={s} open={remoteOpen} onClose={() => setRemoteOpen(false)} />
      <SharedLibraryModal s={s} open={sharedOpen} onClose={() => setSharedOpen(false)} />
      <GatewayContentModal s={s} open={gatewayOpen} onClose={() => setGatewayOpen(false)} />
      <footer>
        <span>{hint}</span>
        {showDock && <span>WASD pan · Right drag orbit · Wheel zoom</span>}
        {s.access.can('developer.console') && (
          <button
            className="end"
            onClick={() => {
              if (pane === 'Lua' || pane === 'RPG' || pane === 'Materials') {
                s.shelf = 'Scene';
                setDockTab('Console');
                setDockCollapsed(false);
                s.consoleOpen = true;
              } else if (!dockCollapsed && dockTab === 'Console') {
                setDockCollapsed(true);
                s.consoleOpen = false;
              } else {
                setDockTab('Console');
                setDockCollapsed(false);
                s.consoleOpen = true;
              }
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
