import { useEffect, useState } from 'react';
import { Palette } from 'lucide-react';
import {
  resolvePaletteMaterial,
  surfaceRole,
  type Library,
  type PaletteMaterial,
} from '../engine/materials';
import { renderPaletteSwatch } from '../render/paletteExport';

export function usePaletteSwatch(
  library: Library,
  mat: PaletteMaterial | undefined,
  active = false,
  face: 'top' | 'sides' | 'bottom' = 'top',
  size = 48,
): string | undefined {
  const [url, setUrl] = useState<string | undefined>();
  useEffect(() => {
    if (!mat) {
      setUrl(undefined);
      return;
    }
    let alive = true;
    const spec = resolvePaletteMaterial(mat, library.surfaces, active);
    void renderPaletteSwatch(library, spec, face, active, size)
      .then((next) => {
        if (alive) setUrl(next);
      })
      .catch(() => {
        if (alive) setUrl(undefined);
      });
    return () => {
      alive = false;
    };
  }, [library, mat, active, face, size]);
  return url;
}

export function MaterialSelect({
  library,
  value,
  onChange,
  onEditPalette,
  label = 'Material',
  allowNone = true,
  noneLabel = 'None (flat color)',
  disabled = false,
}: {
  library: Library;
  value?: string;
  onChange: (next: string | undefined) => void;
  onEditPalette?: () => void;
  label?: string;
  allowNone?: boolean;
  noneLabel?: string;
  disabled?: boolean;
}) {
  const palette = library.palette ?? [];
  const bases = library.surfaces.filter((s) => surfaceRole(s) === 'base');
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();

  const matchingPalette = palette.filter(
    (m) => !q || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
  );
  const matchingBases = bases.filter(
    (s) => !q || s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
  );

  const selectedPal = value ? palette.find((m) => m.id === value) : undefined;
  const selectedUrl = usePaletteSwatch(library, selectedPal, false, 'top', 32);

  return (
    <div className="mat-select">
      <div className="mat-select-head">
        <span>{label}</span>
        {onEditPalette && (
          <button
            type="button"
            className="mat-select-edit"
            onClick={onEditPalette}
            title="Open Materials & Palette workspace"
          >
            <Palette size={12} /> Edit Palette…
          </button>
        )}
      </div>
      {(palette.length + bases.length) > 10 && (
        <input
          type="search"
          className="mat-select-search"
          placeholder="Filter materials…"
          disabled={disabled}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      <div className="mat-select-row">
        {selectedUrl ? (
          <img src={selectedUrl} alt="" className="mat-select-swatch" />
        ) : (
          <i
            className="mat-select-swatch"
            style={{
              background:
                selectedPal?.tint ??
                bases.find((b) => b.id === value)?.tint ??
                'transparent',
            }}
          />
        )}
        <select
          aria-label={label}
          disabled={disabled}
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value || undefined)}
        >
          {allowNone && <option value="">{noneLabel}</option>}
          {matchingPalette.length > 0 && (
            <optgroup label="Palette (Registered)">
              {matchingPalette.map((m) => (
                <option key={'pal:' + m.id} value={m.id}>
                  {m.name} ({m.kind === 'composite' ? 'Composite' : 'Plain'})
                </option>
              ))}
            </optgroup>
          )}
          {matchingBases.length > 0 && (
            <optgroup label="Raw Base Surfaces">
              {matchingBases.map((s) => (
                <option key={'surf:' + s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </optgroup>
          )}
          {value &&
            !palette.some((m) => m.id === value) &&
            !bases.some((b) => b.id === value) && (
              <option value={value}>{value} (missing)</option>
            )}
        </select>
      </div>
    </div>
  );
}
