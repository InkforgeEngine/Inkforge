import { useEffect, useMemo, useRef, useState } from 'react';
import { Grid3X3, ImagePlus, Square, X } from 'lucide-react';
import {
  canApplyEffect,
  canHostCover,
  canHostResource,
  maps,
  surfaceRole,
  type Library,
  type MaterialRole,
  type Surface,
} from '../engine/materials';
import { renderPaletteSwatch } from '../render/paletteExport';

const GRID_PRESETS: Array<[number, number]> = [
  [1, 1],
  [2, 2],
  [2, 3],
  [2, 4],
  [3, 2],
  [4, 4],
  [8, 8],
  [16, 16],
];

const PIXEL_PRESETS = [16, 32, 64, 128];

function uniqueSurfaceId(prefix: string, existing: readonly Surface[]): string {
  const clean =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'surface';
  const taken = new Set(existing.map((s) => s.id));
  if (!taken.has(clean)) return clean;
  let i = 2;
  while (taken.has(`${clean}_${i}`)) i++;
  return `${clean}_${i}`;
}

export function AtlasTileGrid({
  src,
  cols,
  rows,
  tile,
  activeTile,
  onChangeGrid,
  onChangeTile,
  onChangeActiveTile,
}: {
  src: string;
  cols: number;
  rows: number;
  tile: [number, number];
  activeTile?: [number, number];
  onChangeGrid: (cols: number, rows: number) => void;
  onChangeTile: (tile: [number, number]) => void;
  onChangeActiveTile?: (tile: [number, number] | undefined) => void;
}) {
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [pickMode, setPickMode] = useState<'tile' | 'active'>('tile');

  const safeCols = Math.max(1, Math.min(64, Math.round(cols || 1)));
  const safeRows = Math.max(1, Math.min(64, Math.round(rows || 1)));
  const isStandalone = safeCols === 1 && safeRows === 1;
  const cellCount = safeCols * safeRows;

  const imgW = dims.w || 256;
  const imgH = dims.h || 256;
  const cellW = Math.round((imgW / safeCols) * 10) / 10;
  const cellH = Math.round((imgH / safeRows) * 10) / 10;

  useEffect(() => {
    setPickMode('tile');
  }, [src]);

  const handleCellClick = (c: number, r: number) => {
    if (pickMode === 'active' && onChangeActiveTile) {
      onChangeActiveTile([c, r]);
    } else {
      onChangeTile([c, r]);
    }
  };

  return (
    <div className="atlas-slicer">
      <div className="atlas-controls">
        <div className="atlas-mode-row">
          <button
            type="button"
            className={isStandalone ? 'chosen' : ''}
            onClick={() => {
              onChangeGrid(1, 1);
              onChangeTile([0, 0]);
              onChangeActiveTile?.(undefined);
            }}
          >
            <Square size={12} /> Standalone (1×1)
          </button>
          <button
            type="button"
            className={!isStandalone ? 'chosen' : ''}
            onClick={() => {
              if (isStandalone) onChangeGrid(2, 2);
            }}
          >
            <Grid3X3 size={12} /> Atlas Grid
          </button>
          <span className="atlas-dims">
            {imgW}×{imgH}px
            {!isStandalone && ` · cell ${cellW}×${cellH}px`}
          </span>
        </div>

        <div className="atlas-presets">
          <span className="atlas-preset-label">Grid</span>
          {GRID_PRESETS.map(([pc, pr]) => (
            <button
              key={`${pc}x${pr}`}
              type="button"
              className={safeCols === pc && safeRows === pr ? 'chosen' : ''}
              onClick={() => {
                onChangeGrid(pc, pr);
                onChangeTile([Math.min(tile[0], pc - 1), Math.min(tile[1], pr - 1)]);
                if (activeTile) {
                  onChangeActiveTile?.([
                    Math.min(activeTile[0], pc - 1),
                    Math.min(activeTile[1], pr - 1),
                  ]);
                }
              }}
            >
              {pc}×{pr}
            </button>
          ))}
        </div>

        <div className="atlas-presets">
          <span className="atlas-preset-label">Tile px</span>
          {PIXEL_PRESETS.map((px) => {
            const c = Math.max(1, Math.min(64, Math.floor(imgW / px)));
            const r = Math.max(1, Math.min(64, Math.floor(imgH / px)));
            return (
              <button
                key={px}
                type="button"
                title={`Slice into ${c}×${r} cells of ~${px}px`}
                onClick={() => {
                  onChangeGrid(c, r);
                  onChangeTile([Math.min(tile[0], c - 1), Math.min(tile[1], r - 1)]);
                  if (activeTile) {
                    onChangeActiveTile?.([
                      Math.min(activeTile[0], c - 1),
                      Math.min(activeTile[1], r - 1),
                    ]);
                  }
                }}
              >
                {px}px
              </button>
            );
          })}
          <label className="atlas-num">
            C
            <input
              type="number"
              min={1}
              max={64}
              value={safeCols}
              onChange={(e) => {
                const c = Math.max(1, Math.min(64, Math.round(Number(e.target.value) || 1)));
                onChangeGrid(c, safeRows);
                onChangeTile([Math.min(tile[0], c - 1), Math.min(tile[1], safeRows - 1)]);
              }}
            />
          </label>
          <label className="atlas-num">
            R
            <input
              type="number"
              min={1}
              max={64}
              value={safeRows}
              onChange={(e) => {
                const r = Math.max(1, Math.min(64, Math.round(Number(e.target.value) || 1)));
                onChangeGrid(safeCols, r);
                onChangeTile([Math.min(tile[0], safeCols - 1), Math.min(tile[1], r - 1)]);
              }}
            />
          </label>
        </div>

        {onChangeActiveTile && (
          <div className="atlas-pick-row">
            <button
              type="button"
              className={'atlas-pick-btn tile ' + (pickMode === 'tile' ? 'chosen' : '')}
              onClick={() => setPickMode('tile')}
            >
              Pick Tile ({tile[0]}, {tile[1]})
            </button>
            <button
              type="button"
              className={'atlas-pick-btn active ' + (pickMode === 'active' ? 'chosen' : '')}
              onClick={() => setPickMode('active')}
            >
              Pick Active Tile {activeTile ? `(${activeTile[0]}, ${activeTile[1]})` : '(none)'}
            </button>
            {activeTile && (
              <button type="button" onClick={() => onChangeActiveTile(undefined)}>
                Clear active tile
              </button>
            )}
          </div>
        )}
      </div>

      <div className="atlas-stage">
        <div
          className="atlas-canvas-wrap"
          style={{ aspectRatio: `${imgW} / ${imgH}` }}
        >
          <img
            src={src}
            alt="Texture atlas"
            onLoad={(e) => {
              const el = e.currentTarget;
              setDims({
                w: el.naturalWidth || 256,
                h: el.naturalHeight || 256,
              });
            }}
          />
          {cellCount <= 512 && (
            <div
              className="atlas-grid-overlay"
              style={{
                gridTemplateColumns: `repeat(${safeCols}, 1fr)`,
                gridTemplateRows: `repeat(${safeRows}, 1fr)`,
              }}
            >
              {Array.from({ length: cellCount }, (_, idx) => {
                const c = idx % safeCols;
                const r = Math.floor(idx / safeCols);
                const isTile = tile[0] === c && tile[1] === r;
                const isActive = !!activeTile && activeTile[0] === c && activeTile[1] === r;
                return (
                  <button
                    key={idx}
                    type="button"
                    className={
                      'atlas-cell' +
                      (isTile ? ' is-tile' : '') +
                      (isActive ? ' is-active' : '')
                    }
                    title={`(${c}, ${r})`}
                    onClick={() => handleCellClick(c, r)}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
      {cellCount > 512 && (
        <p className="field-hint">
          Grid has {cellCount} cells — overlay hidden for performance; use C/R or tile presets to adjust.
        </p>
      )}
    </div>
  );
}

function ModalSurfaceThumb({ library, surface }: { library: Library; surface: Surface }) {
  const [url, setUrl] = useState<string | undefined>();
  useEffect(() => {
    let alive = true;
    const base =
      surface.role === 'base'
        ? surface
        : { id: '_pv', name: 'pv', role: 'base' as const, faces: {}, tint: '#6f7782' };
    const spec =
      surface.role === 'base'
        ? { base }
        : surface.role === 'resource'
          ? { base, resource: surface }
          : surface.role === 'cover'
            ? { base, cover: surface }
            : { base, effect: surface };
    void renderPaletteSwatch(library, spec, 'top', false, 48)
      .then((u) => {
        if (alive) setUrl(u);
      })
      .catch(() => {
        if (alive) setUrl(undefined);
      });
    return () => {
      alive = false;
    };
  }, [library, surface]);
  return url ? (
    <img src={url} alt={surface.name} className="pal-modal-thumb" />
  ) : (
    <i className="pal-modal-thumb" style={{ background: surface.tint ?? '#666' }} />
  );
}

export type ChannelMapsPatch = {
  normalTexture?: string;
  emissiveTexture?: string;
  heightTexture?: string;
  parallax?: number;
};

export function ChannelMapsEditor({
  library,
  texture,
  normalTexture,
  emissiveTexture,
  heightTexture,
  parallax,
  onChange,
  onUploadTexture,
}: {
  library: Library;
  texture: string;
  normalTexture?: string;
  emissiveTexture?: string;
  heightTexture?: string;
  parallax?: number;
  onChange: (patch: ChannelMapsPatch) => void;
  onUploadTexture: (files: File[]) => Promise<string | undefined>;
}) {
  const imageKeys = useMemo(() => Object.keys(library.images).sort(), [library.images]);
  const resolved = useMemo(
    () => maps({ texture, normalTexture, emissiveTexture, heightTexture }, library.images),
    [texture, normalTexture, emissiveTexture, heightTexture, library.images],
  );
  const autoResolved = useMemo(
    () => maps({ texture }, library.images),
    [texture, library.images],
  );
  const fileRefs = {
    normalTexture: useRef<HTMLInputElement>(null),
    emissiveTexture: useRef<HTMLInputElement>(null),
    heightTexture: useRef<HTMLInputElement>(null),
  };

  const rows: Array<{
    key: 'normalTexture' | 'emissiveTexture' | 'heightTexture';
    label: string;
    suffix: string;
    value?: string;
    resolvedSrc?: string;
    autoDetected: boolean;
  }> = [
    {
      key: 'normalTexture',
      label: 'Normal map',
      suffix: '_nrm',
      value: normalTexture,
      resolvedSrc: resolved.normal,
      autoDetected: !normalTexture && !!autoResolved.normal,
    },
    {
      key: 'emissiveTexture',
      label: 'Emissive map',
      suffix: '_em',
      value: emissiveTexture,
      resolvedSrc: resolved.emissive,
      autoDetected: !emissiveTexture && !!autoResolved.emissive,
    },
    {
      key: 'heightTexture',
      label: 'Height map',
      suffix: '_height',
      value: heightTexture,
      resolvedSrc: resolved.height,
      autoDetected: !heightTexture && !!autoResolved.height,
    },
  ];

  const handleUpload = async (
    key: 'normalTexture' | 'emissiveTexture' | 'heightTexture',
    files: FileList | null,
  ) => {
    if (!files?.length) return;
    const uploaded = await onUploadTexture(Array.from(files));
    if (uploaded) onChange({ [key]: uploaded });
  };

  return (
    <div className="pal-channels">
      {rows.map((row) => (
        <div className="pal-channel-row" key={row.key}>
          <div className="pal-channel-thumb" title={row.value ? row.value : row.autoDetected ? `Auto (${row.suffix})` : 'None'}>
            {row.resolvedSrc ? <img src={row.resolvedSrc} alt={row.label} /> : <span />}
          </div>
          <label className="pal-channel-field">
            <span>
              {row.label} <small>({row.suffix})</small>
              {row.autoDetected && <em className="pal-auto-tag">auto-detected</em>}
            </span>
            <select
              value={row.value ?? ''}
              onChange={(e) => onChange({ [row.key]: e.target.value || undefined })}
            >
              <option value="">
                Auto (sibling {row.suffix}){row.autoDetected ? ' (detected)' : ''}
              </option>
              {imageKeys.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
              {row.value && !imageKeys.includes(row.value) && (
                <option value={row.value}>{row.value} (unloaded)</option>
              )}
            </select>
          </label>
          <button
            type="button"
            className="pal-channel-btn"
            onClick={() => fileRefs[row.key].current?.click()}
            title={`Upload ${row.label.toLowerCase()}`}
          >
            <ImagePlus size={12} /> Upload
          </button>
          {row.value && (
            <button
              type="button"
              className="pal-channel-btn danger"
              onClick={() => onChange({ [row.key]: undefined })}
              title={`Reset ${row.label.toLowerCase()} to auto`}
              aria-label={`Clear ${row.label}`}
            >
              <X size={12} />
            </button>
          )}
          <input
            ref={fileRefs[row.key]}
            type="file"
            accept="image/png,image/webp,image/jpeg,image/svg+xml"
            hidden
            onChange={(e) => {
              void handleUpload(row.key, e.target.files);
              e.target.value = '';
            }}
          />
        </div>
      ))}

      {resolved.height && (
        <div className="pal-parallax-row">
          <label style={{ flex: 1 }}>
            <span>
              Parallax relief <small>({(parallax ?? 0).toFixed(3)} · typical 0.025)</small>
            </span>
            <input
              type="range"
              min={-0.1}
              max={0.1}
              step={0.005}
              value={parallax ?? 0}
              onChange={(e) => onChange({ parallax: Number(e.target.value) })}
            />
          </label>
          <input
            type="number"
            min={-0.1}
            max={0.1}
            step={0.005}
            aria-label="Parallax amount"
            className="pal-parallax-num"
            value={parallax ?? 0}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v)) onChange({ parallax: Math.max(-0.1, Math.min(0.1, v)) });
            }}
          />
          {parallax !== undefined && parallax !== 0 && (
            <button
              type="button"
              className="pal-channel-btn"
              onClick={() => onChange({ parallax: undefined })}
            >
              Clear
            </button>
          )}
        </div>
      )}

      <p className="field-hint">
        Atlas grid, tile, and activeTile coordinates apply identically to Normal, Emissive, and Height maps.
      </p>
    </div>
  );
}

export function LayerSlotPickerModal({
  open,
  role,
  title,
  library,
  currentSurfaceId,
  baseSurface,
  onUploadTextures,
  onSelectExisting,
  onCreateAndSelect,
  onClose,
}: {
  open: boolean;
  role: MaterialRole;
  title: string;
  library: Library;
  currentSurfaceId?: string;
  baseSurface?: Surface;
  onUploadTextures: (files: File[]) => Promise<string | undefined>;
  onSelectExisting: (surfaceId: string | undefined) => void;
  onCreateAndSelect: (surface: Surface) => void;
  onClose: () => void;
}) {
  const matching = useMemo(
    () => library.surfaces.filter((s) => surfaceRole(s) === role),
    [library.surfaces, role],
  );
  const imageKeys = useMemo(() => Object.keys(library.images).sort(), [library.images]);

  const [tab, setTab] = useState<'existing' | 'texture'>('existing');
  const [search, setSearch] = useState('');
  const [pickedTex, setPickedTex] = useState<string>('');
  const [cols, setCols] = useState(1);
  const [rows, setRows] = useState(1);
  const [tile, setTile] = useState<[number, number]>([0, 0]);
  const [activeTile, setActiveTile] = useState<[number, number] | undefined>();
  const [name, setName] = useState('');
  const [tint, setTint] = useState<string>('');
  const [darkenFactor, setDarkenFactor] = useState(0.75);
  const [channelMaps, setChannelMaps] = useState<ChannelMapsPatch>({});
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setTab(matching.length > 0 ? 'existing' : 'texture');
    setSearch('');
    setPickedTex((prev) => (prev && library.images[prev] ? prev : imageKeys[0] ?? ''));
    setCols(1);
    setRows(1);
    setTile([0, 0]);
    setActiveTile(undefined);
    setName('');
    setTint('');
    setDarkenFactor(0.75);
    setChannelMaps({});
  }, [open, role, matching.length, imageKeys, library.images]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const q = search.trim().toLowerCase();
  const visibleExisting = matching.filter(
    (s) => !q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
  );

  const selectedTexKey = pickedTex && library.images[pickedTex] ? pickedTex : imageKeys[0];
  const selectedTexSrc = selectedTexKey ? library.images[selectedTexKey] : undefined;

  const handleUpload = async (files: FileList | null) => {
    if (!files?.length) return;
    const uploadedKey = await onUploadTextures(Array.from(files));
    if (uploadedKey) {
      setPickedTex(uploadedKey);
      setCols(1);
      setRows(1);
      setTile([0, 0]);
      setActiveTile(undefined);
    }
  };

  const handleCreate = () => {
    const texStem = (selectedTexKey ?? role).replace(/\.[^.]+$/, '');
    const displayName =
      name.trim() ||
      `${texStem}${cols > 1 || rows > 1 ? ` (${tile[0]},${tile[1]})` : ''}`;
    const id = uniqueSurfaceId(`${role}_${displayName}`, library.surfaces);

    const hasFace = !!selectedTexKey;
    const faceObj = hasFace
      ? {
          all: {
            texture: selectedTexKey,
            atlasCols: cols,
            atlasRows: rows,
            tile,
            ...(activeTile ? { activeTile } : {}),
            ...(channelMaps.normalTexture ? { normalTexture: channelMaps.normalTexture } : {}),
            ...(channelMaps.emissiveTexture ? { emissiveTexture: channelMaps.emissiveTexture } : {}),
            ...(channelMaps.heightTexture ? { heightTexture: channelMaps.heightTexture } : {}),
            ...(channelMaps.parallax !== undefined && channelMaps.parallax !== 0
              ? { parallax: channelMaps.parallax }
              : {}),
          },
        }
      : {};

    const created: Surface = {
      id,
      name: displayName,
      role,
      faces: faceObj,
      ...(tint ? { tint } : {}),
      ...(role === 'base' ? { roughness: 0.9, canHostCover: true, canContainResource: true } : {}),
      ...(role === 'resource' ? { opacity: 'cutout' as const } : {}),
      ...(role === 'cover' ? { opacity: 'cutout' as const, feather: 'medium' as const, blend: true } : {}),
      ...(role === 'effect' ? { darkenFactor } : {}),
    };
    onCreateAndSelect(created);
    onClose();
  };

  return (
    <div className="pal-modal-backdrop" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="pal-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="pal-modal-head">
          <div>
            <h3>{title}</h3>
            <small>Choose an existing {role} surface or slice a new one from a texture / atlas</small>
          </div>
          <button type="button" onClick={onClose} aria-label="Close">
            <X size={15} />
          </button>
        </div>

        <div className="pal-modal-tabs">
          <button
            type="button"
            className={tab === 'existing' ? 'chosen' : ''}
            onClick={() => setTab('existing')}
          >
            Existing Surfaces ({matching.length})
          </button>
          <button
            type="button"
            className={tab === 'texture' ? 'chosen' : ''}
            onClick={() => setTab('texture')}
          >
            From Texture / Atlas ({imageKeys.length})
          </button>
        </div>

        <div className="pal-modal-body">
          {tab === 'existing' ? (
            <div className="pal-modal-existing">
              <div className="pal-modal-toolbar">
                <input
                  type="search"
                  placeholder={`Search ${role} surfaces…`}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => {
                    onSelectExisting(undefined);
                    onClose();
                  }}
                >
                  Clear / None
                </button>
              </div>
              {visibleExisting.length > 0 ? (
                <div className="pal-modal-grid">
                  {visibleExisting.map((sf) => {
                    const compat =
                      !baseSurface ||
                      (role === 'resource'
                        ? canHostResource(baseSurface, sf)
                        : role === 'cover'
                          ? canHostCover(baseSurface, sf)
                          : role === 'effect'
                            ? canApplyEffect(baseSurface, sf)
                            : true);
                    return (
                      <button
                        key={sf.id}
                        type="button"
                        className={
                          'pal-modal-card ' +
                          (sf.id === currentSurfaceId ? 'chosen' : '') +
                          (!compat ? ' incompatible' : '')
                        }
                        onClick={() => {
                          onSelectExisting(sf.id);
                          onClose();
                        }}
                      >
                        <ModalSurfaceThumb library={library} surface={sf} />
                        <strong>{sf.name}</strong>
                        <small>{sf.id}</small>
                        {!compat && <span className="pal-compat-warn">Incompatible with base</span>}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="pal-modal-empty">
                  <p>
                    No <strong>{role}</strong> surfaces exist yet.
                  </p>
                  <button type="button" className="primary" onClick={() => setTab('texture')}>
                    <ImagePlus size={13} /> Create from Texture / Atlas
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="pal-modal-texture">
              <div className="pal-modal-tex-sidebar">
                <button
                  type="button"
                  className="primary wide"
                  onClick={() => fileRef.current?.click()}
                >
                  <ImagePlus size={13} /> + Upload Image / Atlas
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/webp,image/jpeg,image/svg+xml"
                  multiple
                  hidden
                  onChange={(e) => {
                    void handleUpload(e.target.files);
                    e.target.value = '';
                  }}
                />
                <div className="pal-modal-tex-list">
                  {imageKeys.map((k) => (
                    <button
                      key={k}
                      type="button"
                      className={'pal-tex-row ' + (k === selectedTexKey ? 'chosen' : '')}
                      onClick={() => {
                        setPickedTex(k);
                        setTile([0, 0]);
                        setActiveTile(undefined);
                      }}
                    >
                      <img src={library.images[k]} alt={k} />
                      <span>{k}</span>
                    </button>
                  ))}
                  {!imageKeys.length && (
                    <p className="pal-empty">Upload a PNG, WebP, or JPEG to slice a texture or atlas.</p>
                  )}
                </div>
              </div>

              <div className="pal-modal-tex-main">
                {selectedTexSrc ? (
                  <AtlasTileGrid
                    src={selectedTexSrc}
                    cols={cols}
                    rows={rows}
                    tile={tile}
                    activeTile={activeTile}
                    onChangeGrid={(c, r) => {
                      setCols(c);
                      setRows(r);
                    }}
                    onChangeTile={setTile}
                    onChangeActiveTile={setActiveTile}
                  />
                ) : (
                  <div className="pal-modal-empty">
                    {role === 'effect' ? (
                      <p>No texture selected — you can create a tint/darken-only effect below, or upload an overlay texture.</p>
                    ) : (
                      <p>Upload or select an image on the left to pick a standalone texture or atlas cell.</p>
                    )}
                  </div>
                )}

                {selectedTexKey && selectedTexSrc && (
                  <details className="pal-modal-channels">
                    <summary>PBR Channel Maps — Normal / Emissive / Height</summary>
                    <ChannelMapsEditor
                      library={library}
                      texture={selectedTexKey}
                      normalTexture={channelMaps.normalTexture}
                      emissiveTexture={channelMaps.emissiveTexture}
                      heightTexture={channelMaps.heightTexture}
                      parallax={channelMaps.parallax}
                      onChange={(patch) => setChannelMaps((prev) => ({ ...prev, ...patch }))}
                      onUploadTexture={onUploadTextures}
                    />
                  </details>
                )}

                <div className="pal-modal-create-form">
                  <label>
                    Surface name
                    <input
                      type="text"
                      placeholder={`e.g. ${role === 'resource' ? 'Iron Vein' : role === 'cover' ? 'Moss' : role === 'effect' ? 'Wetness' : 'Cobblestone'}`}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                  <div className="row">
                    <label style={{ flex: 1 }}>
                      Tint (optional)
                      <input
                        type="color"
                        value={tint || '#ffffff'}
                        onChange={(e) => setTint(e.target.value)}
                      />
                    </label>
                    {tint && (
                      <button type="button" onClick={() => setTint('')}>
                        Clear
                      </button>
                    )}
                  </div>
                  {role === 'effect' && (
                    <label>
                      Darken factor ({darkenFactor.toFixed(2)})
                      <input
                        type="range"
                        min={0.15}
                        max={1}
                        step={0.05}
                        value={darkenFactor}
                        onChange={(e) => setDarkenFactor(Number(e.target.value))}
                      />
                    </label>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="pal-modal-foot">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          {tab === 'texture' && (
            <button
              type="button"
              className="primary"
              disabled={!selectedTexSrc && role !== 'effect'}
              onClick={handleCreate}
            >
              Create &amp; Assign
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
