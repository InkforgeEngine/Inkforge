import { useState } from 'react';
import type { Access, Permissions } from '../../Server/packages/shared/permissions';
import type { Multiplayer } from './client';

function Grants({ rules }: { rules: Permissions }) {
  return (
    <ul className="grant-list">
      {Object.entries(rules)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => (
          <li key={key}>
            <code>{key}</code>
            <span data-allow={value}>{value ? 'Allow' : 'Deny'}</span>
          </li>
        ))}
    </ul>
  );
}

function Rules({
  rules,
  save,
}: {
  rules: Permissions;
  save: (key: string, value: boolean | null) => void;
}) {
  const [name, setName] = useState('');
  const key = name.trim();
  return (
    <>
      {Object.keys(rules).map((k) => (
        <div key={k}>
          <code>{k}</code>
          <select
            aria-label={k}
            value={String(rules[k])}
            onChange={(e) => save(k, e.target.value === 'clear' ? null : e.target.value === 'true')}
          >
            <option value="true">Allow</option>
            <option value="false">Deny</option>
            <option value="clear">Remove</option>
          </select>
        </div>
      ))}
      <div>
        <input
          aria-label="Permission name"
          placeholder="world.build"
          value={name}
          maxLength={160}
          onChange={(e) => setName(e.target.value)}
        />
        {[true, false].map((value) => (
          <button
            type="button"
            key={String(value)}
            disabled={!key || Object.hasOwn(rules, key)}
            onClick={() => {
              save(key, value);
              setName('');
            }}
          >
            {value ? 'Allow' : 'Deny'}
          </button>
        ))}
      </div>
    </>
  );
}

export function AccessPanel({ remote }: { remote: Multiplayer }) {
  const { roles, effective } = remote.capabilities;
  const inspect = remote.can('gm.inspect'),
    kick = remote.can('gm.kick'),
    read = remote.can('admin.roles.read'),
    write = remote.can('admin.access.manage');
  return (
    <>
      <details className="access-panel">
        <summary>My roles · {roles.join(', ')}</summary>
        <Grants rules={effective.permissions} />
      </details>
      {(inspect || kick || read) && (
        <Management remote={remote} inspect={inspect} kick={kick} read={read} write={write} />
      )}
    </>
  );
}

function Management({
  remote,
  inspect,
  kick,
  read,
  write,
}: {
  remote: Multiplayer;
  inspect: boolean;
  kick: boolean;
  read: boolean;
  write: boolean;
}) {
  const [name, setName] = useState('');
  const [user, setUser] = useState<Access>();
  const [role, select] = useState('player');
  const [newRole, setRole] = useState('');
  const [groups, setGroups] = useState<Record<string, Permissions>>();
  const [busy, wait] = useState(false),
    [error, report] = useState(''),
    [notice, notify] = useState('');
  const account = name.trim().toLowerCase();
  async function refresh() {
    if (read) setGroups(await remote.manage({ op: 'roles' }));
    if (inspect && account) setUser(await remote.manage({ op: 'inspect', account }));
  }
  async function run(action: () => Promise<void>) {
    report('');
    notify('');
    wait(true);
    try {
      await action();
    } catch (e) {
      report(String(e));
    } finally {
      wait(false);
    }
  }
  const load = () => void run(refresh);
  return (
    <details
      className="access-panel"
      onToggle={(e) => {
        if (e.currentTarget.open) load();
      }}
    >
      <summary>Realm access</summary>
      <fieldset disabled={busy}>
        {(inspect || kick) && (
          <>
            <h3>Account</h3>
            <div>
              <input
                aria-label="Account name"
                placeholder="Account name"
                maxLength={32}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setUser(undefined);
                  notify('');
                }}
              />
              {inspect && (
                <button type="button" disabled={!account} onClick={load}>
                  Inspect
                </button>
              )}
              {kick && (
                <button
                  type="button"
                  disabled={!account}
                  onClick={() => {
                    if (confirm('Disconnect ' + account + ' and end their sessions?'))
                      void run(async () => {
                        await remote.manage({ op: 'kick', account });
                        notify('Ended sessions for ' + account);
                      });
                  }}
                >
                  Kick
                </button>
              )}
            </div>
            {user && inspect && (
              <>
                <p>{user.roles.join(' → ')}</p>
                <details>
                  <summary>Effective permissions</summary>
                  <Grants rules={user.effective.permissions} />
                </details>
                <h3>Account overrides</h3>
                {write ? (
                  <Rules
                    key={account}
                    rules={user.permissions}
                    save={(key, value) =>
                      void run(async () => {
                        await remote.manage({ op: 'rule', account, key, value });
                        await refresh();
                      })
                    }
                  />
                ) : (
                  <Grants rules={user.permissions} />
                )}
              </>
            )}
          </>
        )}
        {read && groups && (
          <>
            <h3>Roles</h3>
            <div>
              <select aria-label="Role" value={role} onChange={(e) => select(e.target.value)}>
                {Object.keys(groups).map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
              {write && user && inspect && role !== 'player' && (
                <button
                  type="button"
                  onClick={() =>
                    void run(async () => {
                      await remote.manage({
                        op: user.roles.includes(role) ? 'remove' : 'add',
                        role,
                        account,
                      });
                      await refresh();
                    })
                  }
                >
                  {user.roles.includes(role) ? 'Unassign' : 'Assign'}
                </button>
              )}
            </div>
            {Object.hasOwn(groups, role) && (
              <details key={role}>
                <summary>{role} permissions</summary>
                <small>Changes apply immediately to every member.</small>
                {write ? (
                  <Rules
                    rules={groups[role]}
                    save={(key, value) =>
                      void run(async () => {
                        await remote.manage({ op: 'rule', role, key, value });
                        await refresh();
                      })
                    }
                  />
                ) : (
                  <Grants rules={groups[role]} />
                )}
              </details>
            )}
            {write && (
              <div>
                <input
                  aria-label="New role"
                  placeholder="New role"
                  value={newRole}
                  maxLength={64}
                  onChange={(e) => setRole(e.target.value.trim().toLowerCase())}
                />
                <button
                  type="button"
                  disabled={!newRole || Object.hasOwn(groups, newRole)}
                  onClick={() =>
                    void run(async () => {
                      await remote.manage({ op: 'createRole', role: newRole });
                      select(newRole);
                      setRole('');
                      await refresh();
                    })
                  }
                >
                  Create role
                </button>
              </div>
            )}
          </>
        )}
        {notice && <p>{notice}</p>}
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </details>
  );
}
