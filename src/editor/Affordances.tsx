import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Plus, SlidersHorizontal, X } from 'lucide-react';
import type { Entity } from '../engine/scene';
import type { Session } from '../engine/session';
import {
  availableAffordanceChannels,
  availableAffordanceProfiles,
  humanizeAffordanceId,
  resolveEntityAffordances,
  summarizeAffordanceValues,
} from '../engine/ai/affordances';
import { overrideAt, prefabSourceFor } from '../engine/prefab';
import {
  createChannelInScope,
  createProfileInScope,
  type AiScope,
} from './aiAuthoring';
import { CatalogDialog } from './catalog/CatalogDialogs';
import { ResourcePicker, type PickerItem } from './ResourcePicker';
import './ai.css';

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

export function AffordanceValueControl({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const display = +clamp01(value).toFixed(4);
  return (
    <div className="ai-affordance-value-control">
      <input
        type="range"
        aria-label={`${label} slider`}
        min={0}
        max={1}
        step={0.05}
        value={display}
        onChange={(e) => onChange(clamp01(Number(e.target.value)))}
      />
      <input
        key={display}
        type="number"
        className="ai-affordance-number"
        aria-label={`${label} value`}
        min={0}
        max={1}
        step={0.05}
        defaultValue={display}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        onBlur={(e) => {
          const next = e.target.valueAsNumber;
          if (!Number.isFinite(next) || next < 0 || next > 1) {
            e.target.value = String(display);
          } else if (next !== display) {
            onChange(clamp01(next));
          }
        }}
      />
    </div>
  );
}

function ScopeSelect({
  s,
  value,
  onChange,
  label = 'Resource destination',
}: {
  s: Session;
  value: AiScope;
  onChange: (scope: AiScope) => void;
  label?: string;
}) {
  const refs = s.zone.libraryRefs ?? [];
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="local">This Zone (Local)</option>
        {refs.map((id) => (
          <option key={id} value={id}>
            Shared library · {id}
          </option>
        ))}
      </select>
    </label>
  );
}

function slugId(raw: string): string {
  const id = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return id || 'affordance_profile';
}

export function AffordancesSection({
  s,
  e,
  onOpenAi,
}: {
  s: Session;
  e: Entity;
  onOpenAi?: (kind: 'channel' | 'profile', id: string) => void;
}) {
  const zone = s.zone;
  const channels = useMemo(
    () => availableAffordanceChannels(zone),
    // version invalidates after local/shared AI definition mutations.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [zone, zone.ai, zone.libraryRefs, s.version],
  );
  const profiles = useMemo(
    () => availableAffordanceProfiles(zone),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [zone, zone.ai, zone.libraryRefs, s.version],
  );
  const resolved = useMemo(
    () => resolveEntityAffordances(zone, e),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [zone, e, zone.ai, zone.libraryRefs, s.version],
  );
  const channelMap = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const profile = resolved.profile;
  const profileAssignment = e.affordanceProfile ?? '';
  const directValues = e.affordances ?? {};
  const profileValues = profile?.values ?? {};
  const represented = new Set([...Object.keys(profileValues), ...Object.keys(directValues)]);
  const availableToAdd = channels.filter((channel) => !represented.has(channel.id));

  const prefabSource = e.prefab ? prefabSourceFor(zone, e.prefab, e.prefabRef) : undefined;
  const sourceNode =
    prefabSource && e.template
      ? prefabSource.prefab.nodes.find((node) => node.id === e.template)
      : undefined;

  const profileItems = useMemo<PickerItem[]>(
    () =>
      profiles.map((item) => ({
        id: item.id,
        name: item.name,
        subtitle: `${item.id} · ${item.source} · ${summarizeAffordanceValues(item.values, channels)}`,
        group: item.libraryId ? `Shared · ${item.source}` : 'This Zone',
        badge: item.libraryId ? 'shared' : 'local',
        searchText: [
          item.id,
          item.name,
          item.description ?? '',
          item.source,
          ...Object.keys(item.values),
        ].join(' '),
      })),
    [profiles, channels],
  );

  const channelItems = useMemo<PickerItem[]>(
    () =>
      availableToAdd.map((item) => ({
        id: item.id,
        name: item.name,
        subtitle: `${item.id}${item.description ? ' · ' + item.description : ''}`,
        group: item.builtin ? 'Built-in channels' : item.libraryId ? `Shared · ${item.source}` : 'This Zone',
        badge: item.builtin ? 'built-in' : item.libraryId ? 'shared' : 'custom',
        searchText: [item.id, item.name, item.description ?? '', item.source].join(' '),
      })),
    [availableToAdd],
  );

  const profileChoiceRef = useRef<HTMLDialogElement>(null);
  const [pendingProfile, setPendingProfile] = useState<string>('');
  const newChannelRef = useRef<HTMLDialogElement>(null);
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [channelId, setChannelId] = useState('');
  const [channelName, setChannelName] = useState('');
  const [channelDescription, setChannelDescription] = useState('');
  const [channelScope, setChannelScope] = useState<AiScope>('local');
  const [channelError, setChannelError] = useState('');
  const [channelBusy, setChannelBusy] = useState(false);

  const saveProfileRef = useRef<HTMLDialogElement>(null);
  const [saveProfileOpen, setSaveProfileOpen] = useState(false);
  const [profileId, setProfileId] = useState('');
  const [profileDisplayName, setProfileDisplayName] = useState('');
  const [profileDescription, setProfileDescription] = useState('');
  const [profileScope, setProfileScope] = useState<AiScope>('local');
  const [profileError, setProfileError] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);

  useEffect(() => {
    if (pendingProfile) profileChoiceRef.current?.showModal();
  }, [pendingProfile]);

  useEffect(() => {
    if (newChannelOpen) newChannelRef.current?.showModal();
  }, [newChannelOpen]);

  useEffect(() => {
    if (saveProfileOpen) saveProfileRef.current?.showModal();
  }, [saveProfileOpen]);

  const editEntity = (patch: Partial<Entity>) => {
    try {
      s.editId(e.id, patch);
    } catch (err) {
      s.error(err);
    }
  };

  const setChannelValue = (channelId: string, value: number) => {
    editEntity({ affordances: { ...directValues, [channelId]: clamp01(value) } });
  };

  const removeDirectOrReset = (channelId: string) => {
    const override = e.prefab ? overrideAt(e, ['affordances', channelId]) : undefined;
    if (override) {
      try {
        s.resetOverride(['affordances', channelId]);
      } catch (err) {
        s.error(err);
      }
      return;
    }
    const next = { ...directValues };
    delete next[channelId];
    editEntity({ affordances: Object.keys(next).length ? next : undefined });
  };

  const assignProfile = (nextProfile: string, mode: 'keep' | 'replace') => {
    editEntity({
      affordanceProfile: nextProfile || undefined,
      ...(mode === 'replace' ? { affordances: undefined } : {}),
    });
  };

  const chooseProfile = (nextId: string | undefined) => {
    if (!nextId || nextId === e.affordanceProfile) return;
    const directCount = Object.keys(directValues).length;
    if (directCount > 0) {
      setPendingProfile(nextId);
      return;
    }
    assignProfile(nextId, 'keep');
  };

  const closeProfileChoice = () => {
    profileChoiceRef.current?.close();
    setPendingProfile('');
  };

  const confirmProfileChoice = (mode: 'keep' | 'replace') => {
    const next = pendingProfile;
    closeProfileChoice();
    if (next) assignProfile(next, mode);
  };

  const removeProfile = () => {
    const hadDirect = Object.keys(directValues).length > 0;
    editEntity({ affordanceProfile: undefined });
    if (hadDirect) s.toast('Profile removed · direct affordance values kept');
  };

  const clearAffordances = () => {
    if (
      !confirm(
        'Clear all direct affordance values and the profile assignment from this entity?',
      )
    )
      return;
    editEntity({ affordances: undefined, affordanceProfile: undefined });
  };

  const openNewChannel = () => {
    setChannelId('');
    setChannelName('');
    setChannelDescription('');
    setChannelScope('local');
    setChannelError('');
    setNewChannelOpen(true);
  };

  const submitNewChannel = async () => {
    const id = channelId.trim();
    const name = channelName.trim();
    setChannelBusy(true);
    setChannelError('');
    try {
      await createChannelInScope(s, channelScope, id, {
        ...(name ? { name } : {}),
        ...(channelDescription.trim() ? { description: channelDescription.trim() } : {}),
      });
      editEntity({ affordances: { ...directValues, [id]: 0.5 } });
      newChannelRef.current?.close();
      setNewChannelOpen(false);
      s.toast(`Created channel ${id}`);
    } catch (err) {
      setChannelError((err as Error).message);
    } finally {
      setChannelBusy(false);
    }
  };

  const openSaveProfile = () => {
    setProfileId(slugId(e.name));
    setProfileDisplayName(`${e.name} affordances`);
    setProfileDescription('');
    setProfileScope('local');
    setProfileError('');
    setSaveProfileOpen(true);
  };

  const submitSaveProfile = async () => {
    const id = profileId.trim();
    setProfileBusy(true);
    setProfileError('');
    try {
      await createProfileInScope(s, profileScope, id, {
        name: profileDisplayName.trim() || id,
        ...(profileDescription.trim() ? { description: profileDescription.trim() } : {}),
        values: { ...resolved.values },
      });
      editEntity({ affordanceProfile: id, affordances: undefined });
      saveProfileRef.current?.close();
      setSaveProfileOpen(false);
      s.toast(`Saved profile ${id} · assigned to ${e.name}`);
    } catch (err) {
      setProfileError((err as Error).message);
    } finally {
      setProfileBusy(false);
    }
  };

  if (e.affordances === undefined && e.affordanceProfile === undefined) {
    return (
      <div className="row">
        <button
          type="button"
          onClick={() => editEntity({ affordances: {} })}
          title="Add sparse affordance values or a reusable profile"
        >
          <Plus />
          Affordances
        </button>
      </div>
    );
  }

  const rowIds = [...new Set([...Object.keys(profileValues), ...Object.keys(directValues)])].sort(
    (a, b) => {
      const an = channelMap.get(a)?.name ?? humanizeAffordanceId(a);
      const bn = channelMap.get(b)?.name ?? humanizeAffordanceId(b);
      return an.localeCompare(bn) || a.localeCompare(b);
    },
  );

  return (
    <div className="component-box ai-affordance-box">
      <div className="row">
        <SlidersHorizontal />
        <span>Affordances</span>
        <button
          type="button"
          className="end ai-clear-affordances"
          title="Clear direct values and profile assignment"
          aria-label="Clear affordances"
          onClick={clearAffordances}
        >
          <X />
        </button>
      </div>
      {resolved.errors.length > 0 && (
        <small className="ai-affordance-warning" role="status">
          {resolved.errors[0]}
        </small>
      )}
      <ResourcePicker
        compact
        label="Affordance profile"
        value={e.affordanceProfile ?? undefined}
        placeholder="No profile (direct values only)"
        clearable={false}
        items={profileItems}
        emptyText="No reusable affordance profiles in the effective AI definitions."
        onChange={(next) => chooseProfile(next)}
      />
      {e.affordanceProfile && (
        <div className="row ai-assigned-profile-row">
          <button
            type="button"
            className="ai-link"
            title="Open this profile in the AI workspace"
            onClick={() => onOpenAi?.('profile', e.affordanceProfile!)}
          >
            <Bot /> {profile?.name?.trim() || e.affordanceProfile}
          </button>
          <button
            type="button"
            className="end ai-profile-remove"
            title="Remove profile assignment but keep direct value overrides"
            onClick={removeProfile}
          >
            Remove profile (keep direct)
          </button>
        </div>
      )}
      {rowIds.length > 0 ? (
        <div className="ai-affordance-list">
          {rowIds.map((id) => {
            const channel = channelMap.get(id);
            const direct = Object.hasOwn(directValues, id);
            const fromProfile = Object.hasOwn(profileValues, id);
            const value = direct ? directValues[id] : profileValues[id] ?? resolved.values[id] ?? 0;
            const override = e.prefab ? overrideAt(e, ['affordances', id]) : undefined;
            const sourceDirect = !!sourceNode?.affordances && Object.hasOwn(sourceNode.affordances, id);
            let source = 'Direct';
            let reset: (() => void) | undefined = () => removeDirectOrReset(id);
            if (direct) {
              if (e.prefab && override && !override.remove) {
                source = 'Instance override';
              } else if (e.prefab && sourceDirect) {
                source = 'Prefab source';
                reset = undefined;
              } else if (fromProfile) {
                source = 'Direct override';
              } else if (e.prefab) {
                source = 'Instance value';
              }
            } else if (fromProfile) {
              const sourceProfileInherited =
                !!e.prefab &&
                !!sourceNode &&
                sourceNode.affordanceProfile === e.affordanceProfile &&
                !overrideAt(e, ['affordanceProfile']);
              source = sourceProfileInherited ? 'Prefab profile' : 'Profile';
              reset = undefined;
            }
            return (
              <div className="ai-affordance-row" key={id}>
                <div className="ai-affordance-meta">
                  <div className="ai-affordance-title">
                    <strong>{channel?.name ?? humanizeAffordanceId(id)}</strong>
                    <button
                      type="button"
                      className="ai-link ai-channel-link"
                      title="Open channel in the AI workspace"
                      onClick={() => onOpenAi?.('channel', id)}
                    >
                      {id}
                    </button>
                  </div>
                  <small className={`ai-source-label ai-source-${source.toLowerCase().replace(/\s+/g, '-')}`}>
                    {source}
                    {!channel ? ' · missing channel definition' : ''}
                  </small>
                </div>
                <AffordanceValueControl
                  label={channel?.name ?? id}
                  value={value}
                  onChange={(next) => setChannelValue(id, next)}
                />
                {reset && (
                  <button
                    type="button"
                    className="ai-icon-action"
                    title={e.prefab && override ? `Reset ${id} to inherited` : `Remove direct value for ${id}`}
                    aria-label={`Reset ${id}`}
                    onClick={reset}
                  >
                    <X />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="field-hint">No affordance channels configured yet.</p>
      )}
      <div className="row ai-affordance-actions">
        <ResourcePicker
          compact
          label="Add channel"
          value={undefined}
          placeholder="Choose channel…"
          clearable={false}
          items={channelItems}
          disabled={!availableToAdd.length}
          emptyText="No unconfigured channels available."
          onChange={(id) => {
            if (id) editEntity({ affordances: { ...directValues, [id]: 0.5 } });
          }}
        />
        <button
          type="button"
          className="ai-small-btn"
          title="Create a semantic affordance channel without leaving Scene"
          onClick={openNewChannel}
        >
          <Plus /> New channel
        </button>
        <button
          type="button"
          className="ai-small-btn"
          title="Save the resolved affordance values as a reusable profile"
          disabled={!Object.keys(resolved.values).length}
          onClick={openSaveProfile}
        >
          <Plus /> Save as profile
        </button>
      </div>

      <dialog
        ref={profileChoiceRef}
        className="cache-dialog rpg-modal ai-modal"
        onClose={() => setPendingProfile('')}
      >
        <h2>Assign affordance profile</h2>
        <p>
          This entity already has direct affordance values. How should{' '}
          <strong>{pendingProfile ? profiles.find((p) => p.id === pendingProfile)?.name ?? pendingProfile : 'the profile'}</strong>{' '}
          combine with them?
        </p>
        <p className="field-hint">
          {profiles.find((p) => p.id === pendingProfile)?.description ||
            'Choose whether existing direct values remain as explicit overrides or are replaced by the profile values.'}
        </p>
        <div className="rpg-modal-footer">
          <button type="button" className="primary" onClick={() => confirmProfileChoice('keep')}>
            Retain as overrides
          </button>
          <button type="button" onClick={() => confirmProfileChoice('replace')}>
            Replace with profile values
          </button>
          <button type="button" onClick={closeProfileChoice}>
            Cancel
          </button>
        </div>
      </dialog>

      <CatalogDialog
        dialogRef={newChannelRef}
        title="Create affordance channel"
        error={channelError}
        confirmLabel={channelBusy ? 'Creating…' : 'Create channel'}
        onConfirm={() => void submitNewChannel()}
        onClose={() => {
          setNewChannelOpen(false);
          setChannelError('');
        }}
        onCancel={() => {
          setChannelError('');
          setNewChannelOpen(false);
          newChannelRef.current?.close();
        }}
      >
        <div className="rpg-modal-body">
          <label>
            Identifier
            <input
              autoFocus
              type="text"
              placeholder="warmth"
              value={channelId}
              onChange={(e) => setChannelId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submitNewChannel();
              }}
            />
          </label>
          <label>
            Display name
            <input
              type="text"
              placeholder="Warmth"
              value={channelName}
              onChange={(e) => setChannelName(e.target.value)}
            />
          </label>
          <label>
            Description <small>(optional)</small>
            <input
              type="text"
              placeholder="Warmth radiated by a fire or heater"
              value={channelDescription}
              onChange={(e) => setChannelDescription(e.target.value)}
            />
          </label>
          <ScopeSelect s={s} value={channelScope} onChange={setChannelScope} />
        </div>
      </CatalogDialog>

      <CatalogDialog
        dialogRef={saveProfileRef}
        title="Save as affordance profile"
        error={profileError}
        confirmLabel={profileBusy ? 'Saving…' : 'Create profile & assign'}
        onConfirm={() => void submitSaveProfile()}
        onClose={() => {
          setSaveProfileOpen(false);
          setProfileError('');
        }}
        onCancel={() => {
          setProfileError('');
          setSaveProfileOpen(false);
          saveProfileRef.current?.close();
        }}
      >
        <div className="rpg-modal-body">
          <p className="field-hint">
            Captures {Object.keys(resolved.values).length} resolved channel value
            {Object.keys(resolved.values).length === 1 ? '' : 's'} from {e.name} into a reusable
            profile, assigns it to this entity, and clears direct values for the new profile.
          </p>
          <label>
            Identifier
            <input
              autoFocus
              type="text"
              placeholder="campfire_fire"
              value={profileId}
              onChange={(e) => setProfileId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submitSaveProfile();
              }}
            />
          </label>
          <label>
            Display name
            <input
              type="text"
              placeholder="Campfire"
              value={profileDisplayName}
              onChange={(e) => setProfileDisplayName(e.target.value)}
            />
          </label>
          <label>
            Description <small>(optional)</small>
            <input
              type="text"
              placeholder="Warmth, light and social comfort"
              value={profileDescription}
              onChange={(e) => setProfileDescription(e.target.value)}
            />
          </label>
          <ScopeSelect s={s} value={profileScope} onChange={setProfileScope} />
        </div>
      </CatalogDialog>
    </div>
  );
}
