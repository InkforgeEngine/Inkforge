import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FileClock,
  Globe2,
  Map,
  Server,
  Shield,
  Terminal,
  UserCog,
  Users,
  X,
} from 'lucide-react';
import type { Session } from '../../engine/session';
import type { RealmSession } from '../client';
import { AdminClient } from './client';
import { OverviewTab } from './OverviewTab';
import { AccountsTab } from './AccountsTab';
import { PlayersTab } from './PlayersTab';
import { RolesTab } from './RolesTab';
import { GatewayTab } from './GatewayTab';
import { ServersTab } from './ServersTab';
import { WorldsTab } from './WorldsTab';
import { ConsoleTab } from './ConsoleTab';
import { AuditTab } from './AuditTab';
import './admin.css';

type AdminTab =
  | 'Overview'
  | 'Accounts'
  | 'Players'
  | 'Roles'
  | 'Gateway'
  | 'Servers'
  | 'Worlds'
  | 'Console'
  | 'Audit';

const NAV: { id: AdminTab; label: string; icon: typeof Activity; perms: string[] }[] = [
  {
    id: 'Overview',
    label: 'Overview',
    icon: Activity,
    perms: [
      'admin.gateway.read',
      'admin.servers.read',
      'admin.accounts.read',
      'gm.inspect',
      'admin.roles.read',
      'admin.console.read',
      'admin.audit.read',
      'world.list',
    ],
  },
  { id: 'Accounts', label: 'Accounts', icon: UserCog, perms: ['admin.accounts.read'] },
  { id: 'Players', label: 'Players', icon: Users, perms: ['gm.inspect'] },
  { id: 'Roles', label: 'Roles & Perms', icon: Shield, perms: ['admin.roles.read'] },
  { id: 'Gateway', label: 'Gateway', icon: Globe2, perms: ['admin.gateway.read'] },
  { id: 'Servers', label: 'Servers', icon: Server, perms: ['admin.servers.read'] },
  { id: 'Worlds', label: 'Worlds & Dims', icon: Map, perms: ['world.list', 'admin.pockets.read'] },
  { id: 'Console', label: 'Console & Logs', icon: Terminal, perms: ['admin.console.read'] },
  { id: 'Audit', label: 'Audit', icon: FileClock, perms: ['admin.audit.read'] },
];

export function hasAnyAdminPermission(realm: RealmSession): boolean {
  return NAV.some((item) => item.perms.some((p) => realm.can(p)));
}

export function AdminModal({
  open,
  onClose,
  realm,
  s,
}: {
  open: boolean;
  onClose: () => void;
  realm: RealmSession;
  s: Session;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const api = useMemo(() => new AdminClient(realm), [realm]);
  const allowed = useMemo(
    () => NAV.filter((item) => item.perms.some((p) => realm.can(p))),
    [realm, realm.capabilities],
  );
  const [tab, setTab] = useState<AdminTab>('Overview');
  const [consoleTarget, setConsoleTarget] = useState('gateway');
  const current = allowed.some((a) => a.id === tab) ? tab : allowed[0]?.id;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="admin-dialog"
      aria-label="Realm Administration"
      onClose={event => { if (event.target === event.currentTarget) onClose(); }}
    >
      {open && current && (
        <div className="admin-shell">
          <header className="admin-topbar">
            <div className="admin-brand">
              <Shield size={18} style={{ color: '#ffc676' }} />
              <div>
                <h2>Realm Administration — {realm.gateway.name}</h2>
                <p>
                  Signed in as <strong>{realm.account}</strong> · {s.remote ? 'In game' : 'Outside gameplay'}
                </p>
              </div>
            </div>
            <button type="button" className="adm-btn" aria-label="Close administration" onClick={onClose}>
              <X size={15} /> Close
            </button>
          </header>

          <div className="admin-body">
            <nav className="admin-nav" role="tablist" aria-label="Administration sections">
              {allowed.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={current === item.id}
                    onClick={() => setTab(item.id)}
                  >
                    <Icon size={15} />
                    {item.label}
                  </button>
                );
              })}
            </nav>

            <main className="admin-content" role="tabpanel" aria-label={current}>
              {current === 'Overview' && (
                <OverviewTab api={api} onJump={(t) => setTab(t as AdminTab)} />
              )}
              {current === 'Accounts' && <AccountsTab api={api} content={s.gatewayContent} />}
              {current === 'Players' && <PlayersTab api={api} />}
              {current === 'Roles' && <RolesTab api={api} />}
              {current === 'Gateway' && <GatewayTab api={api} />}
              {current === 'Servers' && (
                <ServersTab
                  api={api}
                  onOpenConsole={(t) => {
                    setConsoleTarget(t);
                    setTab('Console');
                  }}
                />
              )}
              {current === 'Worlds' && <WorldsTab api={api} s={s} onCloseAll={onClose} />}
              {current === 'Console' && <ConsoleTab api={api} initialTarget={consoleTarget} />}
              {current === 'Audit' && <AuditTab api={api} />}
            </main>
          </div>
        </div>
      )}
    </dialog>
  );
}
