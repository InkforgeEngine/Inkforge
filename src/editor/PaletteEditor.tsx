import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  Palette,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  canApplyEffect,
  canHostCover,
  canHostResource,
  imageKey,
  maps,
  paletteHasActiveVariant,
  resolvePaletteMaterial,
  surfaceRole,
  type Face,
  type Library,
  type MaterialRole,
  type OpacityMode,
  type PaletteMaterial,
  type Region,
  type Surface,
} from '../engine/materials';
import { exportPaletteYaml, importPaletteYaml, renderPaletteSwatch } from '../render/paletteExport';
import { type GameLibrary } from '../engine/gameplay/library';
import { downloadTextFile, imageData } from '../host';
import { importAtlasAssets } from './Resources';
import { Num, UploadFiles, type Props } from './fields';
import { usePaletteSwatch } from './MaterialSelect';
import { AtlasTileGrid, ChannelMapsEditor, LayerSlotPickerModal } from './AtlasPickerModal';
import { ScopeBar } from './SharedLibraryModal';
import { copyToSharedLibrary, loadSharedLibrary, saveSharedLibrary } from './sharedLibraryClient';
import './palette.css';

function uniqueId(prefix: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  if (!taken.has(prefix)) return prefix;
  let i = 2;
  while (taken.has(`${prefix}_${i}`)) i++;
  return `${prefix}_${i}`;
}

function uniqueSlugId(prefix: string, existing: Iterable<string>): string {
  const clean =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'mat';
  return uniqueId(clean, existing);
}

function PaletteListItem({
  library,
  mat,
  selected,
  onSelect,
}: {
  library: Library;
  mat: PaletteMaterial;
  selected: boolean;
  onSelect: () => void;
}) {
  const swatch = usePaletteSwatch(library, mat, false, 'top', 40);
  const hasActive = useMemo(
    () => paletteHasActiveVariant(mat, library.surfaces),
    [mat, library.surfaces],
  );
  return (
    <button
      type="button"
      className={'pal-list-item ' + (selected ? 'chosen' : '')}
      onClick={onSelect}
    >
      {swatch ? (
        <img src={swatch} alt="" className="pal-thumb" />
      ) : (
        <i className="pal-thumb" style={{ background: mat.tint ?? '#666' }} />
      )}
      <div className="pal-item-meta">
        <strong>{mat.name}</strong>
        <small>
          {mat.id} · {mat.kind}
        </small>
      </div>
      <div className="pal-item-badges">
        {mat.kind === 'composite' && <span className="pal-badge">CMP</span>}
        {hasActive && (
          <span className="pal-badge active" title="Has active state variant">
            ACT
          </span>
        )}
      </div>
    </button>
  );
}

function PreviewTile({
  library,
  mat,
  label,
  face,
  active,
  size,
}: {
  library: Library;
  mat: PaletteMaterial;
  label: string;
  face: 'top' | 'sides' | 'bottom';
  active: boolean;
  size: number;
}) {
  const url = usePaletteSwatch(library, mat, active, face, size);
  return (
    <div className="pal-preview-tile">
      <div className="pal-preview-box" style={{ width: size, height: size }}>
        {url ? (
          <img src={url} alt={label} />
        ) : (
          <i
            style={{
              background: active
                ? (mat.activeTint ?? mat.tint ?? '#666')
                : (mat.tint ?? '#666'),
            }}
          />
        )}
      </div>
      <span>{label}</span>
    </div>
  );
}

function SurfacePreviewThumb({
  library,
  surface,
  active = false,
  className = 'pal-surf-preview',
  size = 64,
}: {
  library: Library;
  surface: Surface;
  active?: boolean;
  className?: string;
  size?: number;
}) {
  const [url, setUrl] = useState<string | undefined>();
  useEffect(() => {
    let alive = true;
    const base =
      surface.role === 'base'
        ? surface
        : { id: '_preview_base', name: 'Preview', role: 'base' as const, faces: {}, tint: '#6f7782' };
    const spec =
      surface.role === 'base'
        ? { base }
        : surface.role === 'resource'
          ? { base, resource: surface }
          : surface.role === 'cover'
            ? { base, cover: surface }
            : { base, effect: surface };
    void renderPaletteSwatch(library, spec, 'top', active, size)
      .then((next) => {
        if (alive) setUrl(next);
      })
      .catch(() => {
        if (alive) setUrl(undefined);
      });
    return () => {
      alive = false;
    };
  }, [library, surface, active, size]);
  return url ? (
    <img src={url} alt={surface.name} className={className} />
  ) : (
    <i className={className} style={{ background: surface.tint ?? '#666' }} />
  );
}

function LayerSlotCard({
  label,
  library,
  surface,
  emptyHint,
  warning,
  onClick,
  onClear,
}: {
  label: string;
  library: Library;
  surface?: Surface;
  emptyHint: string;
  warning?: string;
  onClick: () => void;
  onClear?: () => void;
}) {
  return (
    <div className="pal-slot-wrap">
      <span className="pal-slot-label">{label}</span>
      <div className={'pal-slot-card ' + (surface ? 'filled' : 'empty') + (warning ? ' warn' : '')}>
        <button type="button" className="pal-slot-main" onClick={onClick}>
          <div className="pal-slot-thumb">
            {surface ? (
              <SurfacePreviewThumb library={library} surface={surface} size={40} />
            ) : (
              <ImagePlus size={16} />
            )}
          </div>
          <div className="pal-slot-info">
            {surface ? (
              <>
                <strong>{surface.name}</strong>
                <small>
                  {surface.id}
                  {warning ? ` · ${warning}` : ''}
                </small>
              </>
            ) : (
              <span className="pal-slot-placeholder">{emptyHint}</span>
            )}
          </div>
          <span className="pal-slot-cta">{surface ? 'Change' : 'Pick / Slice'}</span>
        </button>
        {surface && onClear && (
          <button
            type="button"
            className="pal-slot-clear"
            title={`Clear ${label}`}
            aria-label={`Clear ${label}`}
            onClick={(e) => {
              e.stopPropagation();
              onClear();
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>
    </div>
  );
}

type SlotTarget = 'base' | 'resource' | 'cover' | 'effect' | 'activeSurface';

export function PaletteEditor({
  s,
  initialMaterialId,
  onOpenSharedLibs,
}: Props & { initialMaterialId?: string; onOpenSharedLibs?: () => void }) {
  const z = s.zone;
  const attachedRefs = z.libraryRefs ?? [];
  const [scope, setScope] = useState<'local' | string>('local');
  const [sharedLib, setSharedLib] = useState<GameLibrary | null>(null);
  const [sharedWarning, setSharedWarning] = useState('');
  const [sharedError, setSharedError] = useState('');
  const activeScope = scope === 'local' || attachedRefs.includes(scope) ? scope : 'local';
  const isShared = activeScope !== 'local';

  useEffect(() => {
    if (!isShared) {
      setSharedLib(null);
      setSharedWarning('');
      setSharedError('');
      return;
    }
    let alive = true;
    setSharedError('');
    void loadSharedLibrary(s, activeScope)
      .then((loaded) => {
        if (alive) setSharedLib(loaded);
      })
      .catch((err) => {
        if (alive) setSharedError((err as Error).message);
      });
    return () => {
      alive = false;
    };
  }, [s, activeScope, isShared]);

  const lib: Library = isShared
    ? {
        surfaces: sharedLib?.materials?.surfaces ?? [],
        palette: sharedLib?.materials?.palette ?? [],
        images: sharedLib?.materials?.images ?? {},
      }
    : z.library;
  const palette = lib.palette ?? [];
  const surfaces = lib.surfaces;
  const imageKeys = useMemo(() => Object.keys(lib.images).sort(), [lib.images]);
  const canEdit = isShared ? s.access.can('editor.scripts') && !!sharedLib : s.access.can('editor.entities');

  const [tab, setTab] = useState<'palette' | 'surfaces' | 'textures'>('palette');
  const [filter, setFilter] = useState('');
  const [selectedId, setSelectedId] = useState<string>(
    () => initialMaterialId ?? palette[0]?.id ?? '',
  );
  const [selectedSurfIdx, setSelectedSurfIdx] = useState<number>(0);
  const [surfFace, setSurfFace] = useState<Face>('all');
  const [selectedTexKey, setSelectedTexKey] = useState<string>(() => imageKeys[0] ?? '');
  const [texCols, setTexCols] = useState(1);
  const [texRows, setTexRows] = useState(1);
  const [texTile, setTexTile] = useState<[number, number]>([0, 0]);
  const [texActiveTile, setTexActiveTile] = useState<[number, number] | undefined>();
  const [quickName, setQuickName] = useState('');
  const [quickRole, setQuickRole] = useState<MaterialRole>('base');
  const [slotModal, setSlotModal] = useState<SlotTarget | null>(null);
  const [includeSurfaces, setIncludeSurfaces] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const surfFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialMaterialId) {
      setTab('palette');
      setSelectedId(initialMaterialId);
    }
  }, [initialMaterialId]);

  const activeMat = palette.find((m) => m.id === selectedId) ?? palette[0];

  useEffect(() => {
    if (activeMat && activeMat.id !== selectedId) setSelectedId(activeMat.id);
  }, [activeMat, selectedId]);

  useEffect(() => {
    if (imageKeys.length && !lib.images[selectedTexKey]) {
      setSelectedTexKey(imageKeys[0]);
    }
  }, [imageKeys, lib.images, selectedTexKey]);

  const commitLibrary = (next: Library) => {
    if (isShared && sharedLib) {
      const updatedLib: GameLibrary = {
        ...sharedLib,
        materials: {
          surfaces: next.surfaces,
          palette: next.palette ?? [],
          images: next.images,
        },
      };
      setSharedLib(updatedLib);
      setSharedError('');
      void saveSharedLibrary(s, activeScope, updatedLib)
        .then((outcome) => {
          setSharedWarning(outcome.warning ?? '');
        })
        .catch((err) => setSharedError((err as Error).message));
      return;
    }
    s.change('library', next, 'editor.entities');
  };

  const commitPalette = (nextPalette: PaletteMaterial[]) => {
    commitLibrary({ ...lib, palette: nextPalette });
  };

  const updateMat = (id: string, patch: Partial<PaletteMaterial>) => {
    const next = palette.map((m) => (m.id === id ? { ...m, ...patch } : m));
    commitPalette(next);
    if (patch.id && patch.id !== id) setSelectedId(patch.id);
  };

  const addMaterial = (kind: 'plain' | 'composite') => {
    const base = surfaces.find((sf) => surfaceRole(sf) === 'base');
    const id = uniqueId(
      kind === 'composite' ? 'composite_mat' : 'material',
      palette.map((m) => m.id),
    );
    const created: PaletteMaterial = {
      id,
      name: kind === 'composite' ? 'New Composite Material' : 'New Material',
      kind,
      ...(base ? { base: base.id } : { tint: '#a89f91' }),
    };
    commitPalette([...palette, created]);
    setSelectedId(id);
    setTab('palette');
  };

  const registerBaseSurfaces = () => {
    const existing = new Set(palette.map((m) => m.id));
    const added: PaletteMaterial[] = [];
    for (const sf of surfaces) {
      if (surfaceRole(sf) !== 'base' || existing.has(sf.id)) continue;
      existing.add(sf.id);
      added.push({
        id: sf.id,
        name: sf.name,
        kind: 'plain',
        base: sf.id,
        ...(sf.roughness !== undefined ? { roughness: sf.roughness } : {}),
        ...(sf.opacity !== undefined ? { opacity: sf.opacity } : {}),
      });
    }
    if (!added.length) {
      s.toast('All base surfaces are already registered in the palette');
      return;
    }
    commitPalette([...palette, ...added]);
    setSelectedId(added[0].id);
    s.toast(`Registered ${added.length} base surface${added.length === 1 ? '' : 's'}`);
  };

  const duplicateMat = (mat: PaletteMaterial) => {
    const id = uniqueId(mat.id + '_copy', palette.map((m) => m.id));
    const copy: PaletteMaterial = { ...structuredClone(mat), id, name: mat.name + ' Copy' };
    commitPalette([...palette, copy]);
    setSelectedId(id);
  };

  const deleteMat = (id: string) => {
    if (!confirm(`Remove "${id}" from the material palette?`)) return;
    const next = palette.filter((m) => m.id !== id);
    commitPalette(next);
    if (selectedId === id) setSelectedId(next[0]?.id ?? '');
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const yaml = await exportPaletteYaml(lib, {
        zoneName: z.name,
        includeSurfaces,
        size: 128,
      });
      const slug = (z.name || 'inkforge').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
      downloadTextFile(`${slug}-palette.yaml`, yaml, 'text/yaml');
      s.toast('Exported palette YAML for YamAssetStudio');
    } catch (err) {
      s.error(err);
    } finally {
      setExporting(false);
    }
  };

  const handleImportPalette = async (files: File[]) => {
    const yamlFile = files.find((f) => /\.ya?ml$/i.test(f.name));
    if (!yamlFile) throw Error('Select a palette.yaml file (optionally together with its textures)');
    const nextImages = { ...lib.images };
    for (const f of files) {
      if (f.type.startsWith('image/') || /\.svg$/i.test(f.name)) {
        nextImages[imageKey(f.name)] = await imageData(f);
      }
    }
    const res = importPaletteYaml(await yamlFile.text(), { ...lib, images: nextImages });
    commitLibrary(res.library);
    if (res.firstMaterialId) setSelectedId(res.firstMaterialId);
    setTab('palette');
    const total = res.addedMaterials + res.updatedMaterials;
    const baseMsg = `Imported ${total} palette material${total === 1 ? '' : 's'} (${res.addedMaterials} new, ${res.updatedMaterials} updated)`;
    if (res.missingTextures.length > 0) {
      s.toast(`${baseMsg} · Missing textures: ${res.missingTextures.join(', ')} — upload them in Textures tab`);
    } else {
      s.toast(baseMsg);
    }
  };

  const bases = useMemo(() => surfaces.filter((sf) => surfaceRole(sf) === 'base'), [surfaces]);

  const q = filter.trim().toLowerCase();
  const visiblePalette = palette.filter(
    (m) => !q || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
  );
  const visibleSurfaces = surfaces
    .map((sf, index) => ({ sf, index }))
    .filter(({ sf }) => !q || sf.name.toLowerCase().includes(q) || sf.id.toLowerCase().includes(q));
  const visibleTextures = imageKeys.filter((k) => !q || k.toLowerCase().includes(q));

  const activeSurfaceObj = surfaces[selectedSurfIdx] ?? surfaces[0];
  const activeRegion: Region | undefined = activeSurfaceObj?.faces[surfFace];

  const updateSurface = (idx: number, next: Surface) => {
    const arr = surfaces.slice();
    arr[idx] = next;
    commitLibrary({ ...lib, surfaces: arr });
  };

  const updateSurfaceRegion = (idx: number, face: Face, patch: Partial<Region> | null) => {
    const sf = surfaces[idx];
    if (!sf) return;
    const faces = { ...sf.faces };
    if (patch === null) {
      delete faces[face];
    } else {
      const prev = faces[face] ?? { texture: imageKeys[0] ?? '' };
      faces[face] = { ...prev, ...patch };
    }
    updateSurface(idx, { ...sf, faces });
  };

  const addSurface = () => {
    const id = uniqueId('surface', surfaces.map((sf) => sf.id));
    const tex = imageKeys[0];
    const created: Surface = {
      id,
      name: 'New Surface',
      role: 'base',
      tint: '#cccccc',
      roughness: 0.9,
      faces: tex ? { all: { texture: tex } } : {},
    };
    const next = [...surfaces, created];
    commitLibrary({ ...lib, surfaces: next });
    setSelectedSurfIdx(next.length - 1);
    setTab('surfaces');
  };

  const deleteSurface = (idx: number) => {
    const sf = surfaces[idx];
    if (!sf) return;
    if (surfaceRole(sf) === 'base' && bases.length <= 1) {
      s.toast('Keep at least one base surface in the zone.');
      return;
    }
    if (!confirm(`Delete surface "${sf.name}" (${sf.id})?`)) return;
    const next = surfaces.filter((_, i) => i !== idx);
    commitLibrary({ ...lib, surfaces: next });
    setSelectedSurfIdx(Math.max(0, Math.min(selectedSurfIdx, next.length - 1)));
  };

  const uploadTextures = async (files: File[]): Promise<string | undefined> => {
    const nextImages = { ...lib.images };
    let count = 0;
    let lastKey: string | undefined;
    for (const f of files) {
      if (!f.type.startsWith('image/') && !/\.svg$/i.test(f.name)) continue;
      const key = imageKey(f.name);
      nextImages[key] = await imageData(f);
      lastKey = key;
      count++;
    }
    if (!count) return undefined;
    commitLibrary({ ...lib, images: nextImages });
    if (lastKey) setSelectedTexKey(lastKey);
    s.toast(`Uploaded ${count} texture${count === 1 ? '' : 's'}`);
    return lastKey;
  };

  const referencingSurfaces = useMemo(() => {
    if (!selectedTexKey) return [];
    const target = imageKey(selectedTexKey);
    return surfaces
      .map((sf, index) => ({ sf, index }))
      .filter(({ sf }) =>
        Object.values(sf.faces).some((r) => r && imageKey(r.texture) === target) ||
        (sf.variants ?? []).some((v) => imageKey(v.texture) === target),
      );
  }, [selectedTexKey, surfaces]);

  const deleteTexture = (key: string) => {
    if (referencingSurfaces.length > 0) {
      s.toast('Remove references from surfaces before deleting this texture.');
      return;
    }
    if (!confirm(`Delete texture "${key}" from this zone?`)) return;
    const nextImages = { ...lib.images };
    delete nextImages[key];
    commitLibrary({ ...lib, images: nextImages });
    const nextKeys = Object.keys(nextImages).sort();
    setSelectedTexKey(nextKeys[0] ?? '');
  };

  const createFromSelectedTextureTile = () => {
    if (!selectedTexKey || !lib.images[selectedTexKey]) return;
    const stem = selectedTexKey.replace(/\.[^.]+$/, '');
    const displayName =
      quickName.trim() ||
      `${stem}${texCols > 1 || texRows > 1 ? ` (${texTile[0]},${texTile[1]})` : ''}`;
    const sfId = uniqueSlugId(`${quickRole}_${displayName}`, surfaces.map((sf) => sf.id));
    const newSurface: Surface = {
      id: sfId,
      name: displayName,
      role: quickRole,
      faces: {
        all: {
          texture: selectedTexKey,
          atlasCols: texCols,
          atlasRows: texRows,
          tile: texTile,
          ...(texActiveTile ? { activeTile: texActiveTile } : {}),
        },
      },
      ...(quickRole === 'base'
        ? { roughness: 0.9, canHostCover: true, canContainResource: true }
        : quickRole === 'resource'
          ? { opacity: 'cutout' as const }
          : quickRole === 'cover'
            ? { opacity: 'cutout' as const, feather: 'medium' as const, blend: true }
            : { darkenFactor: 0.8 }),
    };
    const nextSurfaces = [...surfaces, newSurface];

    if (quickRole === 'base') {
      const palId = uniqueSlugId(displayName, palette.map((m) => m.id));
      const newPal: PaletteMaterial = {
        id: palId,
        name: displayName,
        kind: 'plain',
        base: sfId,
      };
      commitLibrary({ ...lib, surfaces: nextSurfaces, palette: [...palette, newPal] });
      setSelectedId(palId);
      setTab('palette');
      s.toast(`Created base surface & registered palette material "${displayName}"`);
    } else {
      commitLibrary({ ...lib, surfaces: nextSurfaces });
      setSelectedSurfIdx(nextSurfaces.length - 1);
      setTab('surfaces');
      s.toast(`Created ${quickRole} surface "${displayName}" — ready to use in composite materials`);
    }
    setQuickName('');
  };

  const findSurf = (id?: string) => (id ? surfaces.find((sf) => sf.id === id) : undefined);
  const resolvedBaseForCompat = activeMat?.base ? findSurf(activeMat.base) : undefined;
  const resolvedRes = findSurf(activeMat?.resource);
  const resolvedCov = findSurf(activeMat?.cover);
  const resolvedEff = findSurf(activeMat?.effect);
  const resolvedAct = findSurf(activeMat?.activeSurface);

  const slotMeta: Record<SlotTarget, { role: MaterialRole; title: string; current?: string }> = {
    base: { role: 'base', title: 'Select or Slice Base Surface', current: activeMat?.base },
    resource: { role: 'resource', title: 'Select or Slice Resource Overlay', current: activeMat?.resource },
    cover: { role: 'cover', title: 'Select or Slice Cover Overlay', current: activeMat?.cover },
    effect: { role: 'effect', title: 'Select or Slice Effect Overlay', current: activeMat?.effect },
    activeSurface: { role: 'base', title: 'Select or Slice Active Surface Override', current: activeMat?.activeSurface },
  };

  return (
    <fieldset className="pal-workspace" disabled={!canEdit}>
      <div className="pal-topbar">
        <div className="pal-title">
          <Palette size={16} />
          <h2>Materials &amp; Palette</h2>
        </div>
        <div className="pal-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'palette'}
            className={tab === 'palette' ? 'chosen' : ''}
            onClick={() => setTab('palette')}
          >
            <Palette size={13} /> Palette ({palette.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'surfaces'}
            className={tab === 'surfaces' ? 'chosen' : ''}
            onClick={() => setTab('surfaces')}
          >
            <Layers size={13} /> Surfaces ({surfaces.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'textures'}
            className={tab === 'textures' ? 'chosen' : ''}
            onClick={() => setTab('textures')}
          >
            <ImageIcon size={13} /> Textures ({imageKeys.length})
          </button>
        </div>
        <div className="pal-actions">
          {tab === 'palette' ? (
            <>
              <button type="button" onClick={() => addMaterial('plain')}>
                <Plus size={13} /> Plain Material
              </button>
              <button type="button" onClick={() => addMaterial('composite')}>
                <Sparkles size={13} /> Composite Material
              </button>
              <button type="button" onClick={registerBaseSurfaces}>
                Register Base Surfaces
              </button>
              <label
                className="pal-export-opt"
                title="Also export base surfaces that are not explicitly registered in the palette"
              >
                <input
                  type="checkbox"
                  checked={includeSurfaces}
                  onChange={(e) => setIncludeSurfaces(e.target.checked)}
                />
                Include bases
              </label>
              <UploadFiles
                label="Import palette.yaml"
                s={s}
                multiple
                accept=".yml,.yaml,image/png,image/webp,image/jpeg,image/svg+xml"
                read={handleImportPalette}
              />
              <button
                type="button"
                className="primary"
                disabled={exporting || (!palette.length && !bases.length)}
                onClick={() => void handleExport()}
              >
                <Download size={13} /> {exporting ? 'Exporting…' : 'Export palette.yaml'}
              </button>
            </>
          ) : tab === 'surfaces' ? (
            <>
              <button type="button" onClick={addSurface}>
                <Plus size={13} /> New Surface
              </button>
              <UploadFiles
                label="Import YAML + Images"
                s={s}
                multiple
                accept=".yml,.yaml,image/png,image/webp,image/jpeg,image/svg+xml"
                read={(files) => importAtlasAssets(s, files)}
              />
              <UploadFiles
                label="+ Upload Textures"
                s={s}
                multiple
                accept="image/png,image/webp,image/jpeg,image/svg+xml"
                read={async (files) => {
                  await uploadTextures(files);
                }}
              />
            </>
          ) : (
            <UploadFiles
              label="+ Upload Textures"
              s={s}
              multiple
              accept="image/png,image/webp,image/jpeg,image/svg+xml"
              read={async (files) => {
                await uploadTextures(files);
              }}
            />
          )}
        </div>
      </div>

      {onOpenSharedLibs && (
        <ScopeBar s={s} scope={activeScope} onChange={setScope} onManage={onOpenSharedLibs} />
      )}
      {sharedError && (
        <div className="remote-error" style={{ margin: '6px 14px 0' }}>
          <strong>{sharedError}</strong>
        </div>
      )}
      {sharedWarning && (
        <div className="pal-shared-warn" style={{ margin: '6px 14px 0' }}>
          {sharedWarning}
        </div>
      )}

      <div className="pal-body">
        <div className="pal-sidebar">
          <input
            type="search"
            placeholder={
              tab === 'palette'
                ? 'Filter palette…'
                : tab === 'surfaces'
                  ? 'Filter surfaces…'
                  : 'Filter textures…'
            }
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="pal-list">
            {tab === 'palette' ? (
              visiblePalette.length ? (
                visiblePalette.map((m) => (
                  <PaletteListItem
                    key={m.id}
                    library={lib}
                    mat={m}
                    selected={activeMat?.id === m.id}
                    onSelect={() => setSelectedId(m.id)}
                  />
                ))
              ) : (
                <p className="pal-empty">
                  No registered palette materials yet. Click <strong>Register Base Surfaces</strong> or{' '}
                  <strong>+ Plain / Composite Material</strong>.
                </p>
              )
            ) : tab === 'surfaces' ? (
              visibleSurfaces.map(({ sf, index }) => (
                <button
                  type="button"
                  key={sf.id + ':' + index}
                  className={'pal-list-item ' + (index === selectedSurfIdx ? 'chosen' : '')}
                  onClick={() => setSelectedSurfIdx(index)}
                >
                  <SurfacePreviewThumb library={lib} surface={sf} className="pal-thumb" size={32} />
                  <div className="pal-item-meta">
                    <strong>{sf.name}</strong>
                    <small>{sf.id}</small>
                  </div>
                  <span className="pal-badge">{surfaceRole(sf)}</span>
                </button>
              ))
            ) : visibleTextures.length ? (
              visibleTextures.map((k) => {
                const count = surfaces.filter(
                  (sf) =>
                    Object.values(sf.faces).some((r) => r && imageKey(r.texture) === imageKey(k)) ||
                    (sf.variants ?? []).some((v) => imageKey(v.texture) === imageKey(k)),
                ).length;
                return (
                  <button
                    type="button"
                    key={k}
                    className={'pal-list-item ' + (k === selectedTexKey ? 'chosen' : '')}
                    onClick={() => {
                      setSelectedTexKey(k);
                      setTexTile([0, 0]);
                      setTexActiveTile(undefined);
                    }}
                  >
                    <img src={lib.images[k]} alt={k} className="pal-thumb" />
                    <div className="pal-item-meta">
                      <strong>{k}</strong>
                      <small>{count} surface{count === 1 ? '' : 's'}</small>
                    </div>
                  </button>
                );
              })
            ) : (
              <p className="pal-empty">No textures loaded yet. Click <strong>+ Upload Textures</strong>.</p>
            )}
          </div>
        </div>

        <div className="pal-detail">
          {tab === 'palette' ? (
            activeMat ? (
              <div className="pal-detail-grid">
                <div className="pal-form">
                  <div className="pal-form-head">
                    <h3>Material Definition</h3>
                    <div className="row">
                      {!isShared && attachedRefs.length > 0 && (
                        <button
                          type="button"
                          title={`Copy "${activeMat.name}" (plus its surfaces & textures) into ${attachedRefs[0]}`}
                          onClick={() =>
                            void copyToSharedLibrary(s, attachedRefs[0], {
                              kind: 'palette',
                              id: activeMat.id,
                            })
                              .then((out) =>
                                s.toast(
                                  `Copied "${activeMat.name}" to ${attachedRefs[0]}` +
                                    (out.warning ? ` · ${out.warning}` : ''),
                                ),
                              )
                              .catch(s.error)
                          }
                        >
                          <Plus size={12} /> Copy to Shared
                        </button>
                      )}
                      <button type="button" onClick={() => duplicateMat(activeMat)} title="Duplicate">
                        <Copy size={13} /> Duplicate
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => deleteMat(activeMat.id)}
                        title="Delete"
                      >
                        <Trash2 size={13} /> Delete
                      </button>
                    </div>
                  </div>
                  <label>
                    ID (Yam brush name)
                    <input
                      type="text"
                      value={activeMat.id}
                      onChange={(e) => {
                        const val = e.target.value.trim();
                        if (!val || (val !== activeMat.id && palette.some((m) => m.id === val))) return;
                        updateMat(activeMat.id, { id: val });
                      }}
                    />
                  </label>
                  <label>
                    Display name
                    <input
                      type="text"
                      value={activeMat.name}
                      onChange={(e) => updateMat(activeMat.id, { name: e.target.value })}
                    />
                  </label>
                  <label>
                    Kind
                    <select
                      value={activeMat.kind}
                      onChange={(e) =>
                        updateMat(activeMat.id, { kind: e.target.value as 'plain' | 'composite' })
                      }
                    >
                      <option value="plain">Plain (single surface or solid color)</option>
                      <option value="composite">Composite (base + resource / cover / effect)</option>
                    </select>
                  </label>

                  <LayerSlotCard
                    label="Base surface"
                    library={lib}
                    surface={resolvedBaseForCompat}
                    emptyHint="Solid color only — click to pick or slice a base texture/atlas…"
                    onClick={() => setSlotModal('base')}
                    onClear={() => updateMat(activeMat.id, { base: undefined })}
                  />

                  {activeMat.kind === 'composite' && (
                    <div className="pal-section">
                      <h4>Composite Layers</h4>
                      <LayerSlotCard
                        label="Resource overlay (ore / vein)"
                        library={lib}
                        surface={resolvedRes}
                        emptyHint="Click to pick or slice a resource overlay from a texture/atlas…"
                        warning={
                          resolvedBaseForCompat && resolvedRes && !canHostResource(resolvedBaseForCompat, resolvedRes)
                            ? 'Incompatible with base'
                            : undefined
                        }
                        onClick={() => setSlotModal('resource')}
                        onClear={() => updateMat(activeMat.id, { resource: undefined })}
                      />
                      <LayerSlotCard
                        label="Cover overlay (grass / moss / snow)"
                        library={lib}
                        surface={resolvedCov}
                        emptyHint="Click to pick or slice a cover overlay from a texture/atlas…"
                        warning={
                          resolvedBaseForCompat && resolvedCov && !canHostCover(resolvedBaseForCompat, resolvedCov)
                            ? 'Incompatible with base'
                            : undefined
                        }
                        onClick={() => setSlotModal('cover')}
                        onClear={() => updateMat(activeMat.id, { cover: undefined })}
                      />
                      <LayerSlotCard
                        label="Effect overlay (wet / crack / tint)"
                        library={lib}
                        surface={resolvedEff}
                        emptyHint="Click to pick or create an effect overlay…"
                        warning={
                          resolvedBaseForCompat && resolvedEff && !canApplyEffect(resolvedBaseForCompat, resolvedEff)
                            ? 'Incompatible'
                            : undefined
                        }
                        onClick={() => setSlotModal('effect')}
                        onClear={() => updateMat(activeMat.id, { effect: undefined })}
                      />
                    </div>
                  )}

                  <div className="pal-section">
                    <h4>Appearance</h4>
                    <div className="row">
                      <label style={{ flex: 1 }}>
                        Tint
                        <input
                          type="color"
                          value={activeMat.tint ?? '#ffffff'}
                          onChange={(e) => updateMat(activeMat.id, { tint: e.target.value })}
                        />
                      </label>
                      {activeMat.tint && (
                        <button
                          type="button"
                          onClick={() => updateMat(activeMat.id, { tint: undefined })}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <Num
                      label="Roughness"
                      min={0}
                      max={1}
                      step={0.05}
                      value={
                        activeMat.roughness ??
                        resolvePaletteMaterial(activeMat, surfaces, false).base.roughness ??
                        0.9
                      }
                      set={(v) => updateMat(activeMat.id, { roughness: v })}
                    />
                    <label>
                      Opacity
                      <select
                        value={activeMat.opacity ?? ''}
                        onChange={(e) =>
                          updateMat(activeMat.id, {
                            opacity: (e.target.value || undefined) as OpacityMode | undefined,
                          })
                        }
                      >
                        <option value="">Inherit from base</option>
                        <option value="opaque">Opaque</option>
                        <option value="cutout">Cutout (alpha test)</option>
                        <option value="translucent">Translucent</option>
                      </select>
                    </label>
                  </div>

                  <div className="pal-section">
                    <h4>Active Variant (for switches / signals)</h4>
                    <LayerSlotCard
                      label="Active surface override"
                      library={lib}
                      surface={resolvedAct}
                      emptyHint="Same as base (uses activeTile if set) — click to pick override…"
                      onClick={() => setSlotModal('activeSurface')}
                      onClear={() => updateMat(activeMat.id, { activeSurface: undefined })}
                    />
                    <div className="row">
                      <label style={{ flex: 1 }}>
                        Active tint override
                        <input
                          type="color"
                          value={activeMat.activeTint ?? activeMat.tint ?? '#ffffff'}
                          onChange={(e) => updateMat(activeMat.id, { activeTint: e.target.value })}
                        />
                      </label>
                      {activeMat.activeTint && (
                        <button
                          type="button"
                          onClick={() => updateMat(activeMat.id, { activeTint: undefined })}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="pal-preview-pane">
                  <h3>Live Preview</h3>
                  <div className="pal-preview-row">
                    <PreviewTile
                      library={lib}
                      mat={activeMat}
                      label="Inactive"
                      face="top"
                      active={false}
                      size={112}
                    />
                    <PreviewTile
                      library={lib}
                      mat={activeMat}
                      label="Active"
                      face="top"
                      active={true}
                      size={112}
                    />
                  </div>
                  <h4>Faces (Inactive)</h4>
                  <div className="pal-preview-row small">
                    <PreviewTile library={lib} mat={activeMat} label="Top" face="top" active={false} size={64} />
                    <PreviewTile library={lib} mat={activeMat} label="Sides" face="sides" active={false} size={64} />
                    <PreviewTile library={lib} mat={activeMat} label="Bottom" face="bottom" active={false} size={64} />
                  </div>
                  <div className="pal-brush-box">
                    <small>YamAssetStudio Brush ID</small>
                    <div className="row">
                      <code>{activeMat.id}</code>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(activeMat.id);
                          setCopiedId(true);
                          setTimeout(() => setCopiedId(false), 1200);
                        }}
                      >
                        {copiedId ? <Check size={12} /> : <Copy size={12} />}
                        {copiedId ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="field-hint">
                      {paletteHasActiveVariant(activeMat, surfaces)
                        ? 'Exports distinct inactive and active variants to palette.yaml.'
                        : 'No active override set — active variant reuses the inactive image.'}
                    </p>
                    {resolvedBaseForCompat && (
                      <button
                        type="button"
                        className="wide"
                        onClick={() => {
                          const idx = surfaces.findIndex((sf) => sf.id === resolvedBaseForCompat.id);
                          if (idx >= 0) {
                            setSelectedSurfIdx(idx);
                            setTab('surfaces');
                          }
                        }}
                      >
                        <Layers size={12} /> Edit Surface Maps…
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="pal-placeholder">
                <Palette size={32} />
                <h3>No Material Selected</h3>
                <p>Register existing base surfaces or create a plain or composite material to build your palette.</p>
                <div className="row">
                  <button type="button" onClick={registerBaseSurfaces}>
                    Register Base Surfaces
                  </button>
                  <button type="button" className="primary" onClick={() => addMaterial('composite')}>
                    <Plus size={13} /> Composite Material
                  </button>
                </div>
              </div>
            )
          ) : tab === 'surfaces' ? (
            activeSurfaceObj ? (
              <div className="pal-detail-grid wide-preview">
                <div className="pal-form">
                  <div className="pal-form-head">
                    <h3>Surface Definition</h3>
                    <button
                      type="button"
                      className="danger"
                      onClick={() => deleteSurface(selectedSurfIdx)}
                    >
                      <Trash2 size={13} /> Delete
                    </button>
                  </div>
                  <label>
                    ID
                    <input
                      type="text"
                      value={activeSurfaceObj.id}
                      onChange={(e) => {
                        const val = e.target.value.trim();
                        if (!val) return;
                        updateSurface(selectedSurfIdx, { ...activeSurfaceObj, id: val });
                      }}
                    />
                  </label>
                  <label>
                    Name
                    <input
                      type="text"
                      value={activeSurfaceObj.name}
                      onChange={(e) =>
                        updateSurface(selectedSurfIdx, { ...activeSurfaceObj, name: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    Role
                    <select
                      value={activeSurfaceObj.role}
                      onChange={(e) =>
                        updateSurface(selectedSurfIdx, {
                          ...activeSurfaceObj,
                          role: e.target.value as MaterialRole,
                        })
                      }
                    >
                      <option value="base">base</option>
                      <option value="resource">resource</option>
                      <option value="cover">cover</option>
                      <option value="effect">effect</option>
                    </select>
                  </label>
                  <div className="row">
                    <label style={{ flex: 1 }}>
                      Tint
                      <input
                        type="color"
                        value={activeSurfaceObj.tint ?? '#ffffff'}
                        onChange={(e) =>
                          updateSurface(selectedSurfIdx, { ...activeSurfaceObj, tint: e.target.value })
                        }
                      />
                    </label>
                    {activeSurfaceObj.tint && (
                      <button
                        type="button"
                        onClick={() =>
                          updateSurface(selectedSurfIdx, { ...activeSurfaceObj, tint: undefined })
                        }
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <Num
                    label="Roughness"
                    min={0}
                    max={1}
                    step={0.05}
                    value={activeSurfaceObj.roughness ?? 0.9}
                    set={(v) => updateSurface(selectedSurfIdx, { ...activeSurfaceObj, roughness: v })}
                  />
                  <label>
                    Opacity
                    <select
                      value={activeSurfaceObj.opacity ?? 'opaque'}
                      onChange={(e) =>
                        updateSurface(selectedSurfIdx, {
                          ...activeSurfaceObj,
                          opacity: e.target.value as OpacityMode,
                        })
                      }
                    >
                      <option value="opaque">opaque</option>
                      <option value="cutout">cutout</option>
                      <option value="translucent">translucent</option>
                    </select>
                  </label>
                  {activeSurfaceObj.role === 'effect' && (
                    <Num
                      label="Darken factor"
                      min={0.15}
                      max={1}
                      step={0.05}
                      value={activeSurfaceObj.darkenFactor ?? 1}
                      set={(v) =>
                        updateSurface(selectedSurfIdx, { ...activeSurfaceObj, darkenFactor: v })
                      }
                    />
                  )}
                  {(activeSurfaceObj.role === 'resource' || activeSurfaceObj.role === 'cover') && (
                    <label>
                      Allowed base blocks (comma-separated)
                      <input
                        type="text"
                        value={(activeSurfaceObj.allowedBlocks ?? []).join(', ')}
                        onChange={(e) => {
                          const list = e.target.value
                            .split(',')
                            .map((x) => x.trim())
                            .filter(Boolean);
                          updateSurface(selectedSurfIdx, {
                            ...activeSurfaceObj,
                            allowedBlocks: list.length ? list : undefined,
                          });
                        }}
                      />
                    </label>
                  )}

                  <div className="pal-section">
                    <h4>Face Atlas Region</h4>
                    <div className="pal-face-tabs">
                      {(['all', 'top', 'sides', 'bottom'] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          className={surfFace === f ? 'chosen' : ''}
                          onClick={() => setSurfFace(f)}
                        >
                          {f}
                          {activeSurfaceObj.faces[f] ? ' •' : ''}
                        </button>
                      ))}
                    </div>
                    {activeRegion ? (
                      <>
                        <div className="row">
                          <label style={{ flex: 1 }}>
                            Texture
                            <select
                              value={activeRegion.texture}
                              onChange={(e) =>
                                updateSurfaceRegion(selectedSurfIdx, surfFace, { texture: e.target.value })
                              }
                            >
                              {imageKeys.map((k) => (
                                <option key={k} value={k}>
                                  {k}
                                </option>
                              ))}
                              {!imageKeys.includes(activeRegion.texture) && (
                                <option value={activeRegion.texture}>
                                  {activeRegion.texture} (unloaded)
                                </option>
                              )}
                            </select>
                          </label>
                          <button
                            type="button"
                            style={{ alignSelf: 'flex-end' }}
                            onClick={() => surfFileRef.current?.click()}
                          >
                            <ImagePlus size={12} /> + Upload
                          </button>
                          <input
                            ref={surfFileRef}
                            type="file"
                            accept="image/png,image/webp,image/jpeg,image/svg+xml"
                            hidden
                            onChange={(e) => {
                              const f = e.target.files;
                              e.target.value = '';
                              if (f?.length) {
                                void uploadTextures(Array.from(f)).then((key) => {
                                  if (key) {
                                    updateSurfaceRegion(selectedSurfIdx, surfFace, {
                                      texture: key,
                                      atlasCols: 1,
                                      atlasRows: 1,
                                      tile: [0, 0],
                                      activeTile: undefined,
                                    });
                                  }
                                });
                              }
                            }}
                          />
                        </div>
                        {lib.images[activeRegion.texture] && (
                          <AtlasTileGrid
                            src={lib.images[activeRegion.texture]}
                            cols={activeRegion.atlasCols ?? 1}
                            rows={activeRegion.atlasRows ?? 1}
                            tile={activeRegion.tile ?? [0, 0]}
                            activeTile={activeRegion.activeTile}
                            onChangeGrid={(atlasCols, atlasRows) =>
                              updateSurfaceRegion(selectedSurfIdx, surfFace, { atlasCols, atlasRows })
                            }
                            onChangeTile={(tile) =>
                              updateSurfaceRegion(selectedSurfIdx, surfFace, { tile })
                            }
                            onChangeActiveTile={(activeTile) =>
                              updateSurfaceRegion(selectedSurfIdx, surfFace, { activeTile })
                            }
                          />
                        )}
                        <div className="pal-channel-block">
                          <h5>PBR Channel Maps (Normal / Emissive / Height)</h5>
                          <ChannelMapsEditor
                            library={lib}
                            texture={activeRegion.texture}
                            normalTexture={activeRegion.normalTexture}
                            emissiveTexture={activeRegion.emissiveTexture}
                            heightTexture={activeRegion.heightTexture}
                            parallax={activeRegion.parallax}
                            onChange={(patch) => updateSurfaceRegion(selectedSurfIdx, surfFace, patch)}
                            onUploadTexture={uploadTextures}
                          />
                        </div>
                        <button
                          type="button"
                          className="danger"
                          onClick={() => updateSurfaceRegion(selectedSurfIdx, surfFace, null)}
                        >
                          Clear {surfFace} override
                        </button>
                      </>
                    ) : (
                      <div className="row">
                        <button
                          type="button"
                          disabled={!imageKeys.length}
                          onClick={() =>
                            updateSurfaceRegion(selectedSurfIdx, surfFace, {
                              texture: imageKeys[0],
                              atlasCols: 1,
                              atlasRows: 1,
                              tile: [0, 0],
                            })
                          }
                        >
                          <Plus size={12} /> Assign texture to {surfFace}
                        </button>
                        <button type="button" onClick={() => surfFileRef.current?.click()}>
                          <ImagePlus size={12} /> + Upload Image
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="pal-preview-pane">
                  <h3>Surface Preview</h3>
                  <div className="pal-preview-row">
                    <div className="pal-preview-tile">
                      <div className="pal-preview-box" style={{ width: 112, height: 112 }}>
                        <SurfacePreviewThumb library={lib} surface={activeSurfaceObj} active={false} size={112} />
                      </div>
                      <span>Default</span>
                    </div>
                    <div className="pal-preview-tile">
                      <div className="pal-preview-box" style={{ width: 112, height: 112 }}>
                        <SurfacePreviewThumb library={lib} surface={activeSurfaceObj} active={true} size={112} />
                      </div>
                      <span>Active</span>
                    </div>
                  </div>
                  {(() => {
                    const chRegion =
                      activeRegion ??
                      activeSurfaceObj.faces.all ??
                      activeSurfaceObj.faces.top ??
                      activeSurfaceObj.faces.sides ??
                      activeSurfaceObj.faces.bottom;
                    if (!chRegion) return null;
                    const resolved = maps(chRegion, lib.images);
                    if (!resolved.normal && !resolved.emissive && !resolved.height) return null;
                    return (
                      <div className="pal-channel-previews">
                        <h4>Channel Maps ({surfFace})</h4>
                        <div className="pal-preview-row small">
                          {resolved.normal && (
                            <div className="pal-preview-tile">
                              <div className="pal-preview-box" style={{ width: 64, height: 64 }}>
                                <img src={resolved.normal} alt="Normal map" />
                              </div>
                              <span>Normal</span>
                            </div>
                          )}
                          {resolved.emissive && (
                            <div className="pal-preview-tile">
                              <div className="pal-preview-box" style={{ width: 64, height: 64 }}>
                                <img src={resolved.emissive} alt="Emissive map" />
                              </div>
                              <span>Emissive</span>
                            </div>
                          )}
                          {resolved.height && (
                            <div className="pal-preview-tile">
                              <div className="pal-preview-box" style={{ width: 64, height: 64 }}>
                                <img src={resolved.height} alt="Height map" />
                              </div>
                              <span>
                                Height
                                {chRegion.parallax ? ` (${chRegion.parallax})` : ''}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>
            ) : (
              <div className="pal-placeholder">
                <Layers size={32} />
                <h3>No Surface Selected</h3>
              </div>
            )
          ) : selectedTexKey && lib.images[selectedTexKey] ? (
            <div className="pal-textures-detail">
              <div className="pal-form-head">
                <div>
                  <h3>{selectedTexKey}</h3>
                  <small className="field-hint">
                    Click any tile on the atlas to inspect or create a material directly
                  </small>
                </div>
                <button
                  type="button"
                  className="danger"
                  disabled={referencingSurfaces.length > 0}
                  title={
                    referencingSurfaces.length > 0
                      ? 'Referenced by existing surfaces — remove references before deleting'
                      : 'Delete texture'
                  }
                  onClick={() => deleteTexture(selectedTexKey)}
                >
                  <Trash2 size={13} /> Delete texture
                </button>
              </div>

              <AtlasTileGrid
                src={lib.images[selectedTexKey]}
                cols={texCols}
                rows={texRows}
                tile={texTile}
                activeTile={texActiveTile}
                onChangeGrid={(c, r) => {
                  setTexCols(c);
                  setTexRows(r);
                }}
                onChangeTile={setTexTile}
                onChangeActiveTile={setTexActiveTile}
              />

              <div className="pal-section">
                <h4>Create Material from Selected Tile</h4>
                <div className="pal-quick-create">
                  <label style={{ flex: 2 }}>
                    Name
                    <input
                      type="text"
                      placeholder="e.g. Cobblestone, Iron Ore, Moss..."
                      value={quickName}
                      onChange={(e) => setQuickName(e.target.value)}
                    />
                  </label>
                  <label style={{ flex: 1 }}>
                    Role
                    <select
                      value={quickRole}
                      onChange={(e) => setQuickRole(e.target.value as MaterialRole)}
                    >
                      <option value="base">base (+ register palette)</option>
                      <option value="resource">resource overlay</option>
                      <option value="cover">cover overlay</option>
                      <option value="effect">effect overlay</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="primary"
                    style={{ alignSelf: 'flex-end' }}
                    onClick={createFromSelectedTextureTile}
                  >
                    <Plus size={13} /> Create Material
                  </button>
                </div>
              </div>

              <div className="pal-section">
                <h4>Referenced By ({referencingSurfaces.length} surface{referencingSurfaces.length === 1 ? '' : 's'})</h4>
                {referencingSurfaces.length > 0 ? (
                  <div className="pal-ref-chips">
                    {referencingSurfaces.map(({ sf, index }) => (
                      <button
                        key={sf.id + ':' + index}
                        type="button"
                        className="pal-ref-chip"
                        onClick={() => {
                          setSelectedSurfIdx(index);
                          setTab('surfaces');
                        }}
                      >
                        <SurfacePreviewThumb library={lib} surface={sf} className="pal-ref-thumb" size={24} />
                        <span>{sf.name}</span>
                        <small>{surfaceRole(sf)}</small>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="pal-empty">Not used by any surface yet.</p>
                )}
              </div>
            </div>
          ) : (
            <div className="pal-placeholder">
              <ImageIcon size={32} />
              <h3>No Texture Selected</h3>
              <p>Upload PNG, WebP, or JPEG textures and atlases to slice them into surfaces and palette materials.</p>
            </div>
          )}
        </div>
      </div>

      {activeMat && slotModal && (
        <LayerSlotPickerModal
          open
          role={slotMeta[slotModal].role}
          title={slotMeta[slotModal].title}
          library={lib}
          currentSurfaceId={slotMeta[slotModal].current}
          baseSurface={slotModal === 'base' || slotModal === 'activeSurface' ? undefined : resolvedBaseForCompat}
          onUploadTextures={uploadTextures}
          onSelectExisting={(surfaceId) => updateMat(activeMat.id, { [slotModal]: surfaceId })}
          onCreateAndSelect={(surface) => {
            const nextSurfaces = [...surfaces, surface];
            const nextPalette = palette.map((m) =>
              m.id === activeMat.id ? { ...m, [slotModal]: surface.id } : m,
            );
            commitLibrary({ ...lib, surfaces: nextSurfaces, palette: nextPalette });
          }}
          onClose={() => setSlotModal(null)}
        />
      )}
    </fieldset>
  );
}
