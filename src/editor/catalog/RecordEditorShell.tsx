import type { ReactNode } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, Copy, Pencil, Trash2 } from 'lucide-react';

export type RecordEditorShellProps = {
  backLabel: string;
  title: ReactNode;
  id: string;
  onBack: () => void;
  onRenameId: () => void;
  readOnly?: boolean;
  pager?: { index: number; total: number; onPrev: () => void; onNext: () => void };
  onDuplicate: () => void;
  onDelete: () => void;
  preview: ReactNode;
  children: ReactNode;
};

export function RecordEditorShell({
  backLabel,
  title,
  id,
  onBack,
  onRenameId,
  readOnly = false,
  pager,
  onDuplicate,
  onDelete,
  preview,
  children,
}: RecordEditorShellProps) {
  return (
    <div className="rpg-page-body">
      <div className="rpg-detail-header">
        <button type="button" className="rpg-back-btn" onClick={onBack}>
          <ArrowLeft size={15} />
          Back to {backLabel}
        </button>
        <div className="rpg-detail-title">
          <h2>{title}</h2>
          {readOnly ? (
            <span className="rpg-id-chip">
              <code>{id}</code>
            </span>
          ) : (
            <button
              type="button"
              className="rpg-id-chip"
              title="Rename ID (updates all references)"
              onClick={onRenameId}
            >
              <code>{id}</code>
              <Pencil size={12} />
            </button>
          )}
        </div>
        <div className="rpg-detail-actions">
          {pager && (
            <div className="rpg-pager-mini">
              <button type="button" disabled={pager.index <= 0} title="Previous record" onClick={pager.onPrev}>
                <ChevronLeft size={15} />
              </button>
              <span>
                {pager.index + 1} / {pager.total}
              </span>
              <button
                type="button"
                disabled={pager.index >= pager.total - 1}
                title="Next record"
                onClick={pager.onNext}
              >
                <ChevronRight size={15} />
              </button>
            </div>
          )}
          {!readOnly && (
            <>
              <button type="button" onClick={onDuplicate}>
                <Copy size={14} /> Duplicate
              </button>
              <button type="button" className="danger" onClick={onDelete}>
                <Trash2 size={14} /> Delete
              </button>
            </>
          )}
        </div>
      </div>

      <div className="rpg-sheet-layout">
        {/* LEFT (~68%): ONE calm flat property sheet */}
        <div className="rpg-sheet">{children}</div>
        {preview}
      </div>
    </div>
  );
}
