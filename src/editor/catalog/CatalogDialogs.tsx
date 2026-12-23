import type { ReactNode, RefObject } from 'react';

export type CatalogDialogProps = {
  dialogRef: RefObject<HTMLDialogElement | null>;
  title: ReactNode;
  children: ReactNode;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
  confirmLabel: ReactNode;
  confirmClassName?: string;
  cancelLabel?: string;
  hideCancel?: boolean;
  className?: string;
  onClose?: () => void;
};

export function CatalogDialog({
  dialogRef,
  title,
  children,
  error,
  onConfirm,
  onCancel,
  confirmLabel,
  confirmClassName = 'confirm',
  cancelLabel = 'Cancel',
  hideCancel = false,
  className = 'cache-dialog rpg-modal',
  onClose,
}: CatalogDialogProps) {
  return (
    <dialog className={className} ref={dialogRef} onClose={onClose}>
      <h2>{title}</h2>
      {children}
      {error && <p role="alert">{error}</p>}
      <div className="rpg-modal-footer">
        <button type="button" className={confirmClassName} onClick={onConfirm}>
          {confirmLabel}
        </button>
        {!hideCancel && (
          <button type="button" onClick={onCancel}>
            {cancelLabel}
          </button>
        )}
      </div>
    </dialog>
  );
}

export type RenameIdDialogProps = {
  dialogRef: RefObject<HTMLDialogElement | null>;
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  error?: string;
  description?: ReactNode;
};

export function RenameIdDialog({
  dialogRef,
  value,
  onChange,
  onSubmit,
  onCancel,
  error,
  description,
}: RenameIdDialogProps) {
  return (
    <CatalogDialog
      dialogRef={dialogRef}
      title="Rename ID"
      error={error}
      onConfirm={onSubmit}
      onCancel={onCancel}
      confirmLabel="Rename"
    >
      {description !== undefined && <p>{description}</p>}
      <div className="rpg-modal-body">
        <label>
          New ID
          <input
            autoFocus
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onSubmit();
            }}
          />
        </label>
      </div>
    </CatalogDialog>
  );
}

export type DeleteReferencesDialogProps = {
  dialogRef: RefObject<HTMLDialogElement | null>;
  deleteIds: readonly string[];
  references: readonly string[];
  onConfirm: () => void;
  onCancel: () => void;
};

export function DeleteReferencesDialog({
  dialogRef,
  deleteIds,
  references,
  onConfirm,
  onCancel,
}: DeleteReferencesDialogProps) {
  return (
    <CatalogDialog
      dialogRef={dialogRef}
      title={`Delete ${deleteIds.length === 1 ? deleteIds[0] : `${deleteIds.length} records`}?`}
      onConfirm={onConfirm}
      onCancel={onCancel}
      confirmLabel={references.length > 0 ? 'Delete & clean references' : 'Delete'}
      confirmClassName="danger"
    >
      {references.length > 0 ? (
        <>
          <p>The following references will be cleaned up:</p>
          <ul className="rpg-ref-list">
            {references.slice(0, 12).map((r) => (
              <li key={r}>{r}</li>
            ))}
            {references.length > 12 && <li>…and {references.length - 12} more</li>}
          </ul>
        </>
      ) : (
        <p>Nothing else in this zone references {deleteIds.length === 1 ? 'this record' : 'these records'}.</p>
      )}
    </CatalogDialog>
  );
}
