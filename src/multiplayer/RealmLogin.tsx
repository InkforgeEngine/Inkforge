import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { account, RealmSession, type Gateway } from './client';
import { normalizeGateway } from './gateways';
import { gatewayList, saveGatewayList, settingsManager } from '../host';
import { Check, PanelsTopLeft, Pencil, Plus, Trash2, X } from 'lucide-react';

type EditorMode = 'none' | 'add' | 'edit' | 'remove';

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

  const [mode, setMode] = useState<EditorMode>('none');
  const [draftName, setDraftName] = useState('');
  const [draftUrl, setDraftUrl] = useState('');
  const [draftError, setDraftError] = useState('');
  const [savingGw, setSavingGw] = useState(false);
  const accountId = useId();
  const passwordId = useId();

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
      .catch(() => report('Could not load gateways.json. Check that the addresses are valid.'));
  }, []);

  const selectedIndex = Number(selected);
  const currentGateway =
    Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < list.length
      ? list[selectedIndex]
      : undefined;

  function openAdd() {
    setDraftName('');
    setDraftUrl('http://');
    setDraftError('');
    setMode('add');
  }

  function openEdit() {
    if (!currentGateway) return;
    setDraftName(currentGateway.name);
    setDraftUrl(currentGateway.url);
    setDraftError('');
    setMode('edit');
  }

  function openRemove() {
    if (!currentGateway) return;
    setDraftError('');
    setMode('remove');
  }

  function cancelEditor() {
    setDraftError('');
    setMode('none');
  }

  async function saveEditor() {
    if (savingGw) return;
    setDraftError('');
    let normalized: Gateway;
    try {
      normalized = normalizeGateway({ name: draftName, url: draftUrl });
    } catch (e) {
      setDraftError((e as Error).message);
      return;
    }
    const editIdx = mode === 'edit' ? selectedIndex : -1;
    if (list.some((g, i) => i !== editIdx && g.url === normalized.url)) {
      setDraftError('A gateway with that address is already in the list.');
      return;
    }
    const next =
      mode === 'edit' && editIdx >= 0
        ? list.map((g, i) => (i === editIdx ? normalized : g))
        : [...list, normalized];
    const nextIndex = mode === 'edit' && editIdx >= 0 ? editIdx : next.length - 1;
    setSavingGw(true);
    try {
      const saved = await saveGatewayList(next);
      set(saved);
      select(String(nextIndex));
      report('');
      setMode('none');
    } catch (e) {
      setDraftError((e as Error).message || 'Could not save gateways.json.');
    } finally {
      setSavingGw(false);
    }
  }

  async function confirmRemove() {
    if (savingGw || !currentGateway) return;
    setDraftError('');
    const next = list.filter((_, i) => i !== selectedIndex);
    setSavingGw(true);
    try {
      const saved = await saveGatewayList(next);
      set(saved);
      select(String(Math.max(0, Math.min(selectedIndex, saved.length - 1))));
      report('');
      setMode('none');
    } catch (e) {
      setDraftError((e as Error).message || 'Could not save gateways.json.');
    } finally {
      setSavingGw(false);
    }
  }

  function onDraftKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      void saveEditor();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelEditor();
    }
  }

  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        if (mode !== 'none') return;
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
          if (!form.isConnected || (!form.closest('dialog[open]') && !form.closest('.pal-modal'))) return;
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
      <div className="gateway-field">
        <div className="gateway-header">
          <label htmlFor="realm-gateway-select">Gateway</label>
          <div className="gateway-actions">
            <button
              type="button"
              title="Add gateway"
              aria-label="Add gateway"
              disabled={busy || savingGw}
              onClick={openAdd}
            >
              <Plus size={14} />
            </button>
            <button
              type="button"
              title="Edit selected gateway"
              aria-label="Edit selected gateway"
              disabled={busy || savingGw || !currentGateway}
              onClick={openEdit}
            >
              <Pencil size={14} />
            </button>
            <button
              type="button"
              title="Remove selected gateway"
              aria-label="Remove selected gateway"
              disabled={busy || savingGw || !currentGateway}
              onClick={openRemove}
            >
              <Trash2 size={14} />
            </button>
          </div>
        </div>
        <select
          id="realm-gateway-select"
          name="gateway"
          value={list.length ? selected : ''}
          disabled={!list.length || busy || savingGw}
          onChange={(e) => {
            select(e.target.value);
            if (mode !== 'none') cancelEditor();
          }}
        >
          {list.length ? (
            list.map((g, i) => (
              <option key={g.url} value={i} data-url={g.url}>
                {g.name}
              </option>
            ))
          ) : (
            <option value="">No gateways configured</option>
          )}
        </select>
        {currentGateway ? (
          <p className="gateway-url" aria-label="Gateway address">
            {currentGateway.url}
          </p>
        ) : (
          <p className="gateway-url">No gateways configured — click + to add one.</p>
        )}
      </div>

      {(mode === 'add' || mode === 'edit') && (
        <div className="gateway-editor" role="group" aria-label={mode === 'add' ? 'Add gateway' : 'Edit gateway'}>
          <label>
            Name
            <input
              type="text"
              value={draftName}
              placeholder="e.g. Svalbard"
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={onDraftKeyDown}
              autoFocus
            />
          </label>
          <label>
            Address
            <input
              type="text"
              value={draftUrl}
              placeholder="http://host:7310 or https://realm.example.com"
              onChange={(e) => setDraftUrl(e.target.value)}
              onKeyDown={onDraftKeyDown}
            />
          </label>
          {draftError && <p role="alert">{draftError}</p>}
          <div className="gateway-editor-actions">
            <button type="button" className="confirm" disabled={savingGw} onClick={() => void saveEditor()}>
              <Check size={14} /> Save
            </button>
            <button type="button" disabled={savingGw} onClick={cancelEditor}>
              <X size={14} /> Cancel
            </button>
          </div>
        </div>
      )}

      {mode === 'remove' && currentGateway && (
        <div className="gateway-confirm" role="group" aria-label="Remove gateway confirmation">
          <span>
            Remove <strong>{currentGateway.name}</strong>?
          </span>
          {draftError && <p role="alert">{draftError}</p>}
          <div className="gateway-editor-actions">
            <button type="button" className="confirm" disabled={savingGw} onClick={() => void confirmRemove()}>
              Remove
            </button>
            <button type="button" disabled={savingGw} onClick={cancelEditor}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="field">
        <label htmlFor={accountId}>Account</label>
        <input
          id={accountId}
          required
          name="name"
          pattern="[A-Za-z0-9_\-]{3,32}"
          autoComplete="username"
        />
      </div>
      <div className="field">
        <label htmlFor={passwordId}>Password</label>
        <input
          id={passwordId}
          required
          name="password"
          minLength={10}
          maxLength={128}
          type="password"
          autoComplete="current-password"
        />
      </div>
      {!manageOnly && (
        <small>
          Use 3–32 letters, numbers, underscores or hyphens for your account and at least 10 characters
          for your password.
        </small>
      )}
      <div>
        <button disabled={busy || !list.length || mode !== 'none'} value="login" className="confirm">
          {manageOnly ? 'Sign in to manage zones' : 'Sign in'}
        </button>
        {!manageOnly && (
          <button disabled={busy || !list.length || mode !== 'none'} value="register">
            Create account
          </button>
        )}
      </div>
      {!manageOnly && (
        <button
          disabled={busy || !list.length || mode !== 'none'}
          value="manage"
          title="Sign in without joining gameplay"
        >
          <PanelsTopLeft size={15} /> Manage zones without joining
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
