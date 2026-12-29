import { Dimensions } from './Dimensions';
import { Box } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Compass,
  Globe2,
  LogOut,
  Map,
  Play,
  PencilRuler,
  Shield,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import type { Session } from '../engine/session';
import type { EngineViewport } from '../engine/viewport';
import { downloads } from '../host';
import { Settings } from '../Settings';
import { enter, type RealmSession } from './client';
import { AdminModal, hasAnyAdminPermission } from './admin/AdminModal';
import { Grants } from './AccessPanel';
import { RealmLogin } from './RealmLogin';
import { ZonePanel, editZone } from './ZonePanel';
import { inputArbiter } from '../ui/inputArbiter';
import './menu.css';

const tabs = { Travel: Compass, Dimensions: Box, Zones: Map, Account: UserRound, Admin: Shield };
type Tab = keyof typeof tabs;
export function MultiplayerMenu({ s, view }: { s: Session; view: EngineViewport }) {
  const pause = useRef<HTMLDialogElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [opened, show] = useState(false);
  const [tab, choose] = useState<Tab>('Travel');
  const [error, report] = useState('');
  const [busy, wait] = useState(false);
  const [hasZones, visible] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const realm = s.realm,
    remote = s.remote;
  const studio = s.access.can('editor.access');
  const admin = realm ? hasAnyAdminPermission(realm) : false;
  const zoneTab = hasZones || realm?.can('world.list') || (!remote && !!realm);
  const allowed = (Object.keys(tabs) as Tab[]).filter((k) =>
    k === 'Admin' ? admin : k === 'Zones' ? zoneTab : k === 'Travel' ? remote : true,
  );
  const current = allowed.includes(tab) ? tab : allowed[0];
  const close = () => dialog.current?.close();
  function open(next: Tab) {
    pause.current?.close();
    report('');
    choose(next);
    show(true);
    dialog.current?.showModal();
  }
  useEffect(() => {
    if (!opened || !realm) return;
    let active = true;
    void realm
      .worlds()
      .then((data) => {
        if (active) visible(data.worlds.length > 0);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [opened, realm, realm?.capabilities]);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.repeat || inputArbiter.hasNativeDialog())
        return;
      if (s.runtimePlacement) return;
      const outcome = inputArbiter.handleEscape();
      if (outcome === 'dismissed') {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      view.releaseInput();
      pause.current?.showModal();
    };
    async function editor() {
      if (!realm || s.loading || busy) return;
      view.releaseInput();
      if (!s.remote && realm.zone) {
        wait(true);
        try {
          const w = (await realm.worlds()).worlds.find((item) => item.id === realm.zone);
          if (s.realm !== realm) return;
          if (w?.state === 'maintenance' && w.permissions.read) {
            await editZone(s, realm, w);
            return;
          }
        } catch (e) {
          s.error(e);
          return;
        } finally {
          wait(false);
        }
      }
      visible(true);
      open('Zones');
    }
    window.addEventListener('keydown', escape);
    s.addEventListener('realmEditor', editor);
    return () => {
      window.removeEventListener('keydown', escape);
      s.removeEventListener('realmEditor', editor);
    };
  }, [s, view, realm, busy]);
  async function join(login: RealmSession, manage = false) {
    wait(true);
    report('');
    try {
      if (!manage) {
        const route = await enter(login.gateway.url, login.token, login.timeout);
        if (!dialog.current?.open) return;
        s.realm = login;
        s.connect(login.gateway, route, downloads, login.token);
        close();
        return;
      }
    } catch (e) {
      if (!(e as Error).message.toLowerCase().includes('maintenance')) throw e;
      report('Your last zone is offline for maintenance. You can manage zones or try joining later.');
    } finally {
      wait(false);
    }
    if (!dialog.current?.open) return;
    s.realm = login;
    s.notify();
    choose('Zones');
  }
  return (
    <>
      <dialog className="cache-dialog game-menu" ref={pause} aria-label="Game menu">
        <div className="menu-brand">
          <img src="/mark.svg" alt="" />
          INKFORGE
        </div>
        <h2>{s.active.name}</h2>
        <p>
          {remote
            ? realm?.gateway.name + ' · Online'
            : realm
              ? 'Signed in · Outside gameplay'
              : 'Local play'}
        </p>
        <button className="confirm" onClick={() => pause.current?.close()}>
          <Play size={16} />
          Resume<kbd>Esc</kbd>
        </button>
        {!s.loading && (!realm || remote) && (
          <button
            aria-label="Character"
            onClick={() => {
              pause.current?.close();
              s.dispatchEvent(new Event('character'));
            }}
          >
            <UserRound size={17} />
            Character <kbd>C</kbd>
          </button>
        )}
        <button className="multiplayer" onClick={() => open(remote ? 'Travel' : 'Zones')}>
          <Users size={17} />
          {realm ? 'Online' : 'Multiplayer'}
        </button>
        {studio && !realm && (
          <button
            disabled={s.loading}
            onClick={() => {
              pause.current?.close();
              s.modeTo('editor');
            }}
          >
            <PencilRuler size={17} />
            Editor <kbd>F2</kbd>
          </button>
        )}
        {admin && (
          <button
            onClick={() => {
              pause.current?.close();
              setAdminOpen(true);
            }}
          >
            <Shield size={17} />
            Realm Administration
          </button>
        )}
        <Settings onOpen={() => pause.current?.close()} />
      </dialog>
      <dialog
        className={'cache-dialog realm' + (realm ? ' connected' : '')}
        ref={dialog}
        aria-label={realm ? 'Online' : 'Multiplayer'}
        onClose={() => {
          if (dialog.current?.open) return;
          show(false);
          visible(false);
          report('');
        }}
      >
        <header>
          <div>
            <h2>{realm ? (remote ? s.active.name : realm.gateway.name) : 'Multiplayer'}</h2>
            {realm && (
              <p>
                <Globe2 size={13} />
                {realm.gateway.name} · {realm.account} · {remote ? 'Playing' : 'Outside gameplay'}
              </p>
            )}
          </div>
          <button aria-label="Close multiplayer" onClick={close}>
            <X size={18} />
          </button>
        </header>
        {opened &&
          (realm ? (
            <>
              <div role="tablist" aria-label="Online sections" className="online-tabs">
                {allowed.map((k) => {
                  const Icon = tabs[k];
                  return (
                    <button
                      key={k}
                      role="tab"
                      aria-selected={current === k}
                      onClick={() => {
                        report('');
                        choose(k);
                      }}
                    >
                      <Icon size={15} />
                      {k}
                    </button>
                  );
                })}
              </div>
              <section className="online-content" role="tabpanel" aria-label={current}>
                {current === 'Travel' && remote && (
                  <>
                    <h3>Destinations</h3>
                    {remote.can('server.travel') && remote.exits.length ? (
                      remote.exits.map((key) => (
                        <button
                          className="destination"
                          key={key}
                          disabled={s.loading}
                          onClick={() => {
                            close();
                            remote.travel(key);
                          }}
                        >
                          <Map size={16} />
                          {key}
                          <ArrowUpRight size={16} />
                        </button>
                      ))
                    ) : (
                      <p>No destinations available here.</p>
                    )}
                  </>
                )}
                {current === 'Dimensions' && <Dimensions s={s} realm={realm} onDone={close} />}
                {current === 'Zones' && <ZonePanel s={s} realm={realm} onDone={close} />}
                {current === 'Account' && (
                  <>
                    <h3>My roles</h3>
                    <div className="role-badges">
                      {realm.capabilities.roles.map((role) => (
                        <span key={role}>{role}</span>
                      ))}
                    </div>
                    <h3>Effective permissions</h3>
                    <Grants rules={realm.capabilities.effective.permissions} />
                  </>
                )}
                {current === 'Admin' && realm && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' }}>
                    <p style={{ margin: 0, color: '#cbd5e1' }}>
                      Manage accounts, realm-wide players, roles &amp; permissions, gateway settings, game server nodes, worlds &amp; dimensions, live console/logs, and audit history.
                    </p>
                    <button
                      type="button"
                      className="confirm"
                      onClick={() => {
                        close();
                        setAdminOpen(true);
                      }}
                    >
                      <Shield size={16} /> Open Realm Administration
                    </button>
                  </div>
                )}
              </section>
              <footer>
                <button
                  onClick={() => {
                    if (s.gatewayContent) s.signOutGatewayContent();
                    else s.leave();
                    close();
                  }}
                  disabled={busy}
                >
                  <LogOut size={15} />
                  {remote ? 'Disconnect' : 'Sign out'}
                </button>
                {!remote && (
                  <button
                    className="confirm"
                    disabled={busy}
                    onClick={() => void join(realm).catch((e) => report(e.message))}
                  >
                    Join game
                  </button>
                )}
              </footer>
            </>
          ) : (
            <RealmLogin onLogin={join} />
          ))}
        {error && <p role="alert">{error}</p>}
      </dialog>
      {realm && (
        <AdminModal
          open={adminOpen}
          onClose={() => setAdminOpen(false)}
          realm={realm}
          s={s}
        />
      )}
    </>
  );
}
