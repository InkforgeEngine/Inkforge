import { useEffect, useState } from 'react';
import { account, RealmSession, type Gateway } from './client';
import { gatewayList, settingsManager } from '../host';
import { PanelsTopLeft } from 'lucide-react';

export function RealmLogin({
  onLogin,
  manageOnly = false,
}: {
  onLogin: (login: RealmSession, manage: boolean) => Promise<void>;
  manageOnly?: boolean;
}) {
  const [list, set] = useState<Gateway[]>([]);
  const [selected, select] = useState('0');
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  useEffect(() => {
    gatewayList()
      .then((entries) => {
        const preferred = settingsManager.current.online.defaultGateway.trim().toLowerCase();
        const index = entries.findIndex((g) =>
          [g.name, g.url].some((v) => v.toLowerCase() === preferred),
        );
        select(String(Math.max(0, index)));
        set(entries);
      })
      .catch(() => report('Could not load gateways.json. Check the addresses and script hashes.'));
  }, []);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const gateway = list[Number(data.get('gateway'))];
        const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
        if (!gateway || busy) return;
        report('');
        wait(true);
        try {
          const timeout = settingsManager.current.online.requestTimeoutMs;
          const auth = await account(
            gateway.url,
            action === 'register' ? 'register' : 'login',
            String(data.get('name')),
            String(data.get('password')),
            timeout,
          );
          if (!form.isConnected || !form.closest('dialog[open]')) return;
          await onLogin(new RealmSession(gateway, auth, timeout), manageOnly || action === 'manage');
        } catch (e) {
          report(
            e instanceof TypeError
              ? 'Cannot reach ' +
                  gateway.name +
                  ' at ' +
                  gateway.url +
                  '. Check that the gateway is running.'
              : (e as Error).message,
          );
        } finally {
          wait(false);
        }
      }}
    >
      <label>
        Gateway
        <select name="gateway" value={selected} onChange={(e) => select(e.target.value)}>
          {list.map((g, i) => (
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
      {!manageOnly && (
        <small>
          Use 3–32 letters, numbers, underscores or hyphens for your account and at least 10 characters
          for your password.
        </small>
      )}
      <div>
        <button disabled={busy || !list.length} value="login" className="confirm">
          {manageOnly ? 'Sign in to manage zones' : 'Sign in'}
        </button>
        {!manageOnly && (
          <button disabled={busy || !list.length} value="register">
            Create account
          </button>
        )}
      </div>
      {!manageOnly && (
        <button disabled={busy || !list.length} value="manage" title="Sign in without joining gameplay">
          <PanelsTopLeft size={15} /> Manage zones without joining
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
