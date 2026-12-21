import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { Session } from '../engine/session';
import { ZonePanel } from '../multiplayer/ZonePanel';
import { RealmLogin } from '../multiplayer/RealmLogin';
import type { RealmSession } from '../multiplayer/client';
export { formatCountdown } from '../multiplayer/ZonePanel';

export function RemoteDialog({ s, open, onClose }: { s: Session; open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [login, setLogin] = useState<RealmSession>();
  const realm = s.realm ?? login;
  useEffect(() => {
    if (open) ref.current?.showModal();
    else ref.current?.close();
  }, [open]);
  return createPortal(
    <dialog
      ref={ref}
      className={'cache-dialog realm' + (realm ? ' connected' : '')}
      aria-label="Remote Worlds"
      onCancel={onClose}
    >
      <header>
        <h2>Remote worlds</h2>
        <button aria-label="Close remote worlds" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      {open &&
        (realm ? (
          <ZonePanel s={s} realm={realm} onDone={onClose} />
        ) : (
          <RealmLogin manageOnly onLogin={async (l) => setLogin(l)} />
        ))}
      {realm && !s.remoteAuthor && (
        <footer>
          <button
            onClick={() => {
              s.realm = undefined;
              setLogin(undefined);
              s.notify();
            }}
          >
            Sign out
          </button>
        </footer>
      )}
    </dialog>,
    document.body,
  );
}
