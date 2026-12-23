import { Plus } from 'lucide-react';

export type CatalogScopeBarLabels = {
  scope: string;
  local: string;
  newLibrary: string;
  loading: string;
  usedBy?: (count: number) => string;
};

const DEFAULT_LABELS: CatalogScopeBarLabels = {
  scope: 'Scope:',
  local: 'This Zone (Local)',
  newLibrary: 'New shared library',
  loading: 'Loading…',
};

export function CatalogScopeBar({
  activeScope,
  attachedRefs,
  sharedImpact,
  sharedBusy,
  sharedWarning,
  canCreate,
  newLibraryDefaultId,
  newLibraryPrompt = 'New shared library ID (e.g. game:shared/library):',
  labels,
  onScopeChange,
  onCreateLibrary,
  onCreateRequest,
}: {
  activeScope: string;
  attachedRefs: readonly string[];
  sharedImpact?: readonly { id: string; state: string }[];
  sharedBusy?: boolean;
  sharedWarning?: string;
  canCreate?: boolean;
  newLibraryDefaultId: string;
  newLibraryPrompt?: string;
  labels?: Partial<CatalogScopeBarLabels>;
  onScopeChange: (scope: string) => void;
  onCreateLibrary: (id: string) => void;
  onCreateRequest?: () => void;
}) {
  const text = { ...DEFAULT_LABELS, ...labels };
  return (
    <>
      <div className="rpg-scope-bar">
        <span className="rpg-scope-label">{text.scope}</span>
        <button
          type="button"
          className={activeScope === 'local' ? 'active' : ''}
          onClick={() => onScopeChange('local')}
        >
          {text.local}
        </button>
        {attachedRefs.map((refId) => (
          <button
            type="button"
            key={refId}
            className={activeScope === refId ? 'active' : ''}
            onClick={() => onScopeChange(refId)}
          >
            {refId}
          </button>
        ))}
        <button
          type="button"
          className="rpg-scope-new"
          disabled={!canCreate}
          onClick={() => {
            if (onCreateRequest) {
              onCreateRequest();
              return;
            }
            const raw = prompt(newLibraryPrompt, newLibraryDefaultId);
            const id = raw?.trim();
            if (!id) return;
            onCreateLibrary(id);
          }}
        >
          <Plus size={12} /> {text.newLibrary}
        </button>
        {activeScope !== 'local' && sharedImpact && sharedImpact.length > 0 && (
          <span
            className="rpg-impact-badge"
            title={sharedImpact.map((z) => `${z.id} (${z.state})`).join(', ')}
          >
            {text.usedBy
              ? text.usedBy(sharedImpact.length)
              : `Used by ${sharedImpact.length} zone${sharedImpact.length === 1 ? '' : 's'}`}
          </span>
        )}
        {sharedBusy && <span className="rpg-impact-badge">{text.loading}</span>}
      </div>
      {sharedWarning && (
        <p role="status" className="rpg-warn">
          {sharedWarning}
        </p>
      )}
    </>
  );
}
