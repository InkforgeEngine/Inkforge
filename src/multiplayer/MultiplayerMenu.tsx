import { AccessPanel } from './AccessPanel';
import { useRef, useState } from 'react';
import { Cloud, Users, X } from 'lucide-react';
import type { Session } from '../engine/session';
import { downloads, gatewayList, settingsManager } from '../host';
import { account, enter, type Gateway } from './client';
import { RemoteDialog } from '../editor/RemoteDialog';

export function MultiplayerMenu({ s }: { s: Session }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [gateways, set] = useState<Gateway[]>([]);
  const [selected, select] = useState('0');
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const remote = s.remote;
  async function open() {
    report('');
    dialog.current?.showModal();
    if (remote) return;
    set([]);
    try {
      const list = await gatewayList();
      set(list);
      const preferred = settingsManager.current.online.defaultGateway.trim().toLowerCase();
      const idx = preferred
        ? list.findIndex(
            (g) => g.name.toLowerCase() === preferred || g.url.toLowerCase() === preferred,
          )
        : 0;
      select(String(idx >= 0 ? idx : 0));
    } catch {
      report(
        'Could not load gateways.json. Check each gateway name, HTTP or HTTPS address and script hash.',
      );
    }
  }
  return (
    <>
      <button className="entry multiplayer" onClick={() => void open()}>
        <Users size={16} />
        {remote ? 'Online' : 'Multiplayer'}
      </button>
      <dialog className="cache-dialog realm" ref={dialog} aria-label="Multiplayer">
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (remote) return;
            const form = event.currentTarget;
            const data = new FormData(form),
              gateway = gateways[Number(data.get('gateway'))];
            const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
            report('');
            wait(true);
            try {
              const auth = await account(
                gateway.url,
                action === 'register' ? 'register' : 'login',
                String(data.get('name')),
                String(data.get('password')),
                settingsManager.current.online.requestTimeoutMs,
              );
              const route = await enter(
                gateway.url,
                auth.session,
                settingsManager.current.online.requestTimeoutMs,
              );
              if (!dialog.current?.open) return;
              s.connect(gateway, route, downloads, auth.session);
              form.reset();
              dialog.current?.close();
            } catch (e) {
              report(
                e instanceof TypeError
                  ? 'Cannot reach ' +
                      gateway.name +
                      ' at ' +
                      gateway.url +
                      '. Check that the gateway is running.'
                  : String(e),
              );
            } finally {
              wait(false);
            }
          }}
        >
          <div>
            <h2>{remote ? s.active.name : 'Multiplayer'}</h2>
            <button type="button" aria-label="Close multiplayer" onClick={() => dialog.current?.close()}>
              <X size={17} />
            </button>
          </div>
          {remote ? (
            <>
              <AccessPanel remote={remote} />
              {remote.can('server.travel') && remote.exits.length > 0 && <h3>Travel</h3>}
              {remote.can('server.travel') &&
                remote.exits.map((key) => (
                  <button
                    type="button"
                    key={key}
                    disabled={s.loading}
                    onClick={() => {
                      dialog.current?.close();
                      remote.travel(key);
                    }}
                  >
                    {key}
                  </button>
                ))}
              <button
                type="button"
                className="confirm"
                onClick={() => {
                  s.leave();
                  dialog.current?.close();
                }}
              >
                Disconnect
              </button>
            </>
          ) : (
            <>
              <label>
                Gateway
                <select name="gateway" value={selected} onChange={(e) => select(e.target.value)}>
                  {gateways.map((g, i) => (
                    <option key={g.url} value={i} data-url={g.url}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Account
                <input required name="name" pattern="[A-Za-z0-9_\-]{3,32}" autoComplete="username" />
              </label>
              <label>
                Password
                <input
                  required
                  name="password"
                  minLength={10}
                  maxLength={128}
                  type="password"
                  autoComplete="current-password"
                />
              </label>
              <small>
                Use 3–32 letters, numbers, underscores or hyphens for your account and at least 10
                characters for your password.
              </small>
              <div>
                <button disabled={busy || !gateways.length} value="login" className="confirm">
                  Sign in
                </button>
                <button disabled={busy || !gateways.length} value="register">
                  Create account
                </button>
              </div>
              {s.access.can('editor.access') && (
                <button
                  type="button"
                  onClick={() => {
                    dialog.current?.close();
                    setRemoteOpen(true);
                  }}
                >
                  <Cloud size={15} /> Open Remote Worlds in Studio
                </button>
              )}
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </form>
      </dialog>
      {s.access.can('editor.access') && (
        <RemoteDialog s={s} open={remoteOpen} onClose={() => setRemoteOpen(false)} />
      )}
    </>
  );
}
