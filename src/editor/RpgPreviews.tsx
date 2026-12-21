import { useMemo } from 'react';
import {
  ArrowUpRight,
  Bot,
  Clock,
  FileCode2,
  Package,
  Plus,
  Sparkles,
  Swords,
  X,
} from 'lucide-react';
import {
  computeEffectiveProfile,
  findTypedReferences,
  type Catalog,
  type Definition,
  type Group,
} from '../engine/gameplay/catalog';
import { resolveIconUrl } from '../resources/icons';
import { ResourcePicker, type PickerItem } from './ResourcePicker';
import { formatSlot } from './RpgTable';

type Page = Group | 'player';

const GROUP_SHORT_LABEL: Record<Page, string> = {
  items: 'Item',
  powers: 'Power',
  effects: 'Effect',
  rarities: 'Rarity',
  classes: 'Class',
  npcs: 'NPC',
  player: 'Loadout',
};

function formatStatEntries(stats?: Record<string, number>) {
  return Object.entries(stats ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

function formatEffectSummary(d: Definition): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(d.stats ?? {})) parts.push(`${v >= 0 ? '+' : ''}${v} ${k}`);
  for (const [k, [a, b]] of Object.entries(d.ranges ?? {})) parts.push(`${k} ${a}–${b}`);
  return parts.join(', ');
}

/**
 * Compact chip-list editor for assigned references (powers, rarities, effects).
 * Shows ONLY what is currently assigned, with a "+ Add" button opening the searchable ResourcePicker.
 */
export function AssignedList({
  label,
  addLabel,
  assignedIds,
  items,
  pickerTitle,
  emptyText = 'None assigned',
  onChange,
  onJump,
}: {
  label: string;
  addLabel: string;
  assignedIds: string[];
  items: readonly PickerItem[];
  pickerTitle: string;
  emptyText?: string;
  onChange: (ids: string[]) => void;
  onJump?: (id: string) => void;
}) {
  const itemMap = useMemo(() => {
    const map = new Map<string, PickerItem>();
    for (const it of items) map.set(it.id, it);
    return map;
  }, [items]);

  const available = useMemo(() => {
    const chosen = new Set(assignedIds);
    return items.filter((it) => !chosen.has(it.id));
  }, [items, assignedIds]);

  return (
    <div className="rpg-assigned">
      <div className="rpg-assigned-head">
        <span className="rpg-assigned-label">
          {label}
          <span className="rpg-tab-count">{assignedIds.length}</span>
        </span>
        <ResourcePicker
          compact
          clearable={false}
          items={available}
          title={pickerTitle}
          emptyText={
            items.length > 0 && available.length === 0
              ? 'All available entries are already assigned.'
              : 'No entries available.'
          }
          onChange={(id) => {
            if (id && !assignedIds.includes(id)) onChange([...assignedIds, id]);
          }}
          renderTrigger={({ open }) => (
            <button
              type="button"
              className="rpg-assigned-add"
              aria-label={addLabel}
              onClick={open}
            >
              <Plus size={13} />
              Add
            </button>
          )}
        />
      </div>

      {assignedIds.length > 0 ? (
        <div className="rpg-assigned-chips">
          {assignedIds.map((id) => {
            const meta = itemMap.get(id);
            const title = meta?.name ?? id;
            const subtitle = meta?.subtitle;
            return (
              <span key={id} className="rpg-assigned-chip" title={subtitle ? `${title} — ${subtitle}` : id}>
                {meta?.color && (
                  <span className="rpg-chip-dot" style={{ background: meta.color }} />
                )}
                {onJump ? (
                  <button
                    type="button"
                    className="rpg-chip-link"
                    onClick={() => onJump(id)}
                    title={`Open ${title}`}
                  >
                    {title}
                  </button>
                ) : (
                  <span className="rpg-chip-text">{title}</span>
                )}
                {meta?.badge && <small className="rpg-chip-badge">{meta.badge}</small>}
                <button
                  type="button"
                  className="rpg-chip-x"
                  aria-label={`Remove ${title}`}
                  title={`Remove ${title}`}
                  onClick={() => onChange(assignedIds.filter((x) => x !== id))}
                >
                  <X size={12} />
                </button>
              </span>
            );
          })}
        </div>
      ) : (
        <p className="rpg-assigned-empty">{emptyText}</p>
      )}
    </div>
  );
}

/**
 * Sticky right-hand live WYSIWYG preview pane. Read-only: zero form inputs live here.
 */
export function RecordPreviewPane({
  group,
  editingId,
  def,
  catalog,
  zoneImages,
  sceneEntities,
  onJump,
}: {
  group: Group;
  editingId: string;
  def: Definition;
  catalog: Catalog;
  zoneImages: Record<string, string>;
  sceneEntities: readonly { id: string; name: string; npc?: string }[];
  onJump: (page: Page, id: string) => void;
}) {
  const title = def.name || editingId;

  if (group === 'items') {
    const iconUrl = resolveIconUrl(def.icon, zoneImages);
    const isEquipment = !!def.equipSlot;
    const isConsumable = !isEquipment && !!(def.consume || def.teaches || def.effect);
    const rarityDefs = (def.rarities ?? [])
      .map((id) => ({ id, def: catalog.rarities[id] }))
      .filter((r) => !!r.def)
      .sort((a, b) => (b.def.weight ?? 1) - (a.def.weight ?? 1));
    const accentRarity = rarityDefs[rarityDefs.length - 1]?.def ?? rarityDefs[0]?.def;
    const subtitle = isEquipment
      ? `Equipment · ${formatSlot(def.equipSlot)}`
      : isConsumable
        ? `Consumable · Max stack ${def.maxStack ?? 10}`
        : `Material · Max stack ${def.maxStack ?? 64}`;
    const stats = formatStatEntries(def.stats);

    return (
      <div className="rpg-preview-pane">
        <span className="rpg-preview-eyebrow">In-game tooltip preview</span>
        <div
          className="rpg-preview-card rpg-tooltip"
          style={accentRarity?.color ? { borderTopColor: accentRarity.color } : undefined}
        >
          <div className="rpg-tt-head">
            <span
              className="rpg-tt-icon"
              style={accentRarity?.color ? { borderColor: accentRarity.color + '66' } : undefined}
            >
              {iconUrl ? <img alt="" src={iconUrl} /> : <Package size={24} />}
            </span>
            <div className="rpg-tt-title">
              <strong style={accentRarity?.color ? { color: accentRarity.color } : undefined}>
                {title}
              </strong>
              <small>{subtitle}</small>
            </div>
          </div>

          {rarityDefs.length > 0 && (
            <div className="rpg-tt-rarities">
              {rarityDefs.map(({ id, def: r }) => (
                <button
                  type="button"
                  key={id}
                  className="rpg-tt-rarity-pill"
                  style={{ borderColor: (r.color ?? '#9aa4b2') + '66', color: r.color ?? '#cbd4de' }}
                  onClick={() => onJump('rarities', id)}
                >
                  <span className="rpg-chip-dot" style={{ background: r.color ?? '#9aa4b2' }} />
                  {r.name ?? id}
                </button>
              ))}
            </div>
          )}

          {stats.length > 0 && (
            <div className="rpg-tt-stats">
              {stats.map(([k, v]) => (
                <div key={k} className="rpg-tt-stat-line">
                  <span className={v >= 0 ? 'pos' : 'neg'}>
                    {v >= 0 ? '+' : ''}
                    {v}
                  </span>{' '}
                  {k}
                </div>
              ))}
            </div>
          )}

          {def.effects && def.effects.length > 0 && (
            <div className="rpg-tt-block">
              <small className="rpg-tt-subhead">Possible rolled effects</small>
              {def.effects.map((eid) => {
                const eff = catalog.effects[eid];
                const summary = eff ? formatEffectSummary(eff) : '';
                return (
                  <button
                    type="button"
                    key={eid}
                    className="rpg-tt-link-row"
                    onClick={() => onJump('effects', eid)}
                  >
                    <Sparkles size={12} />
                    <span>
                      <strong>{eff?.name ?? eid}</strong>
                      {summary && <small>{summary}</small>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {def.grants && def.grants.length > 0 && (
            <div className="rpg-tt-block">
              <small className="rpg-tt-subhead">Grants while equipped</small>
              <div className="rpg-tt-chips">
                {def.grants.map((pid) => (
                  <button
                    type="button"
                    key={pid}
                    className="rpg-tt-power"
                    onClick={() => onJump('powers', pid)}
                  >
                    {catalog.powers[pid]?.name ?? pid}
                  </button>
                ))}
              </div>
            </div>
          )}

          {def.teaches && (
            <div className="rpg-tt-block">
              <button
                type="button"
                className="rpg-tt-link-row"
                onClick={() => onJump('powers', def.teaches!)}
              >
                <Sparkles size={12} />
                <span>Teaches {catalog.powers[def.teaches]?.name ?? def.teaches}</span>
              </button>
            </div>
          )}

          {def.effect && (
            <div className="rpg-tt-block">
              <button
                type="button"
                className="rpg-tt-link-row"
                onClick={() => onJump('effects', def.effect!)}
              >
                <Clock size={12} />
                <span>
                  Applies {catalog.effects[def.effect]?.name ?? def.effect}
                  {def.duration ? ` · ${def.duration}s` : ''}
                </span>
              </button>
            </div>
          )}

          {def.consume && !isEquipment && (
            <div className="rpg-tt-note">Consumed on use</div>
          )}

          {def.description && <p className="rpg-tt-desc">{def.description}</p>}

          {def.script && (
            <div className="rpg-tt-foot">
              <FileCode2 size={12} />
              <span>{def.script}</span>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (group === 'powers') {
    const kind = def.kind ?? 'skill';
    const stats = formatStatEntries(def.stats);
    const iconUrl = resolveIconUrl(def.icon, zoneImages);
    return (
      <div className="rpg-preview-pane">
        <span className="rpg-preview-eyebrow">In-game power card</span>
        <div className="rpg-preview-card rpg-tooltip">
          <div className="rpg-tt-head">
            <span className="rpg-tt-icon">
              {iconUrl ? <img alt="" src={iconUrl} /> : <Swords size={22} />}
            </span>
            <div className="rpg-tt-title">
              <strong>{title}</strong>
              <small>
                <span className={'rpg-badge ' + kind}>{kind[0].toUpperCase() + kind.slice(1)}</span>
                {def.toggle && <span className="rpg-badge ai">Toggle</span>}
                {def.cooldown ? ` · ${def.cooldown}s cooldown` : !def.effect && !def.script && !def.toggle ? ' · Passive' : ''}
              </small>
            </div>
          </div>

          {stats.length > 0 && (
            <div className="rpg-tt-stats">
              {stats.map(([k, v]) => (
                <div key={k} className="rpg-tt-stat-line">
                  <span className={v >= 0 ? 'pos' : 'neg'}>
                    {v >= 0 ? '+' : ''}
                    {v}
                  </span>{' '}
                  {k}
                </div>
              ))}
            </div>
          )}

          {def.effect && (
            <div className="rpg-tt-block">
              <button
                type="button"
                className="rpg-tt-link-row"
                onClick={() => onJump('effects', def.effect!)}
              >
                <Clock size={12} />
                <span>
                  Applies <strong>{catalog.effects[def.effect]?.name ?? def.effect}</strong>
                  {def.duration ? ` for ${def.duration}s` : ''}
                </span>
              </button>
            </div>
          )}

          {def.description && <p className="rpg-tt-desc">{def.description}</p>}

          {def.script && (
            <div className="rpg-tt-foot">
              <FileCode2 size={12} />
              <span>{def.script}</span>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (group === 'effects') {
    const hasRanges = !!def.ranges && Object.keys(def.ranges).length > 0;
    const hasStats = !!def.stats && Object.keys(def.stats).length > 0;
    const stats = formatStatEntries(def.stats);
    const ranges = Object.entries(def.ranges ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const { catalogRefs } = findTypedReferences(catalog, 'effects', editingId, sceneEntities);

    return (
      <div className="rpg-preview-pane">
        <span className="rpg-preview-eyebrow">Effect preview</span>
        <div className="rpg-preview-card rpg-tooltip">
          <div className="rpg-tt-head">
            <span className="rpg-tt-icon">
              <Sparkles size={22} />
            </span>
            <div className="rpg-tt-title">
              <strong>{title}</strong>
              <small>
                <span className={'rpg-badge ' + (hasRanges ? 'rolled' : 'fixed')}>
                  {hasRanges && hasStats ? 'Fixed + Rolled' : hasRanges ? 'Rolled' : 'Fixed'}
                </span>
              </small>
            </div>
          </div>

          {stats.length > 0 && (
            <div className="rpg-tt-stats">
              {stats.map(([k, v]) => (
                <div key={k} className="rpg-tt-stat-line">
                  <span className={v >= 0 ? 'pos' : 'neg'}>
                    {v >= 0 ? '+' : ''}
                    {v}
                  </span>{' '}
                  {k}
                </div>
              ))}
            </div>
          )}

          {ranges.length > 0 && (
            <div className="rpg-tt-block">
              <small className="rpg-tt-subhead">Rolled bonus ranges</small>
              <div className="rpg-tt-stats">
                {ranges.map(([k, [a, b]]) => (
                  <div key={k} className="rpg-tt-stat-line rolled">
                    {k} <span>{a}–{b}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {def.grants && def.grants.length > 0 && (
            <div className="rpg-tt-block">
              <small className="rpg-tt-subhead">Granted powers</small>
              <div className="rpg-tt-chips">
                {def.grants.map((pid) => (
                  <button
                    type="button"
                    key={pid}
                    className="rpg-tt-power"
                    onClick={() => onJump('powers', pid)}
                  >
                    {catalog.powers[pid]?.name ?? pid}
                  </button>
                ))}
              </div>
            </div>
          )}

          {def.description && <p className="rpg-tt-desc">{def.description}</p>}

          {def.script && (
            <div className="rpg-tt-foot">
              <FileCode2 size={12} />
              <span>{def.script}</span>
            </div>
          )}
        </div>

        <div className="rpg-preview-card rpg-used-by">
          <div className="rpg-used-by-head">
            <span>Used by</span>
            <span className="rpg-tab-count">{catalogRefs.length}</span>
          </div>
          {catalogRefs.length > 0 ? (
            <div className="rpg-ref-links">
              {catalogRefs.map((ref) => (
                <button
                  type="button"
                  key={`${ref.page}:${ref.id}:${ref.relation}`}
                  className="rpg-ref-link"
                  onClick={() => onJump(ref.page, ref.id)}
                >
                  <span className="rpg-ref-link-main">
                    <strong>{ref.name}</strong>
                    <small>
                      {GROUP_SHORT_LABEL[ref.page]} · {ref.relation}
                    </small>
                  </span>
                  <ArrowUpRight size={13} />
                </button>
              ))}
            </div>
          ) : (
            <p className="rpg-assigned-empty">No items or powers reference this effect yet.</p>
          )}
        </div>
      </div>
    );
  }

  if (group === 'rarities') {
    const sorted = Object.entries(catalog.rarities)
      .map(([id, r]) => ({ id, name: r.name ?? id, color: r.color ?? '#9aa4b2', weight: r.weight ?? 1 }))
      .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
    const total = sorted.reduce((sum, r) => sum + Math.max(0, r.weight), 0);
    const currentColor = def.color ?? '#9aa4b2';
    const stats = formatStatEntries(def.stats);

    return (
      <div className="rpg-preview-pane">
        <span className="rpg-preview-eyebrow">Drop-rate distribution</span>
        <div className="rpg-preview-card rpg-tooltip" style={{ borderTopColor: currentColor }}>
          <div className="rpg-rarity-sample" style={{ borderColor: currentColor + '66' }}>
            <strong style={{ color: currentColor }}>{title} Item</strong>
            <small>
              {def.rolls ?? 0} {(def.rolls ?? 0) === 1 ? 'effect roll' : 'effect rolls'}
            </small>
          </div>
          {stats.length > 0 && (
            <div className="rpg-tt-stats">
              {stats.map(([k, v]) => (
                <div key={k} className="rpg-tt-stat-line">
                  <span className={v >= 0 ? 'pos' : 'neg'}>
                    {v >= 0 ? '+' : ''}
                    {v}
                  </span>{' '}
                  {k}
                </div>
              ))}
            </div>
          )}
          {def.description && <p className="rpg-tt-desc">{def.description}</p>}
        </div>

        <div className="rpg-preview-card rpg-rarity-dist">
          <div className="rpg-used-by-head">
            <span>All rarities</span>
            <span className="rpg-tab-count">Total {total}</span>
          </div>
          <div className="rpg-rarity-bars">
            {sorted.map((r) => {
              const pct = total > 0 ? (Math.max(0, r.weight) / total) * 100 : 0;
              const isCurrent = r.id === editingId;
              return (
                <button
                  type="button"
                  key={r.id}
                  className={'rpg-rarity-bar-row' + (isCurrent ? ' active' : '')}
                  onClick={() => onJump('rarities', r.id)}
                >
                  <div className="rpg-rarity-bar-meta">
                    <span className="rpg-chip-dot" style={{ background: r.color }} />
                    <strong>{r.name}</strong>
                    <small>
                      w:{r.weight} · {pct.toFixed(1)}%
                    </small>
                  </div>
                  <div className="rpg-rarity-track">
                    <div
                      className="rpg-rarity-fill"
                      style={{ width: `${Math.max(pct, r.weight > 0 ? 2 : 0)}%`, background: r.color }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  // classes & npcs
  const isNpc = group === 'npcs';
  const profile = computeEffectiveProfile(
    catalog,
    def,
    isNpc ? `npc:${editingId}` : `class:${editingId}`,
  );
  const totalStats = formatStatEntries(profile.stats);
  const { catalogRefs, sceneEntities: placedEntities } = findTypedReferences(
    catalog,
    group,
    editingId,
    sceneEntities,
  );
  const equippedItems = isNpc
    ? (def.equip ?? [])
        .map((id) => ({ id, item: catalog.items[id] }))
        .filter((e) => !!e.item)
    : [];

  return (
    <div className="rpg-preview-pane">
      <span className="rpg-preview-eyebrow">
        {isNpc ? 'Effective character sheet' : 'Class summary'}
      </span>
      <div className="rpg-preview-card rpg-tooltip">
        <div className="rpg-tt-head">
          <span className="rpg-tt-icon">
            {isNpc ? <Bot size={22} /> : <Swords size={22} />}
          </span>
          <div className="rpg-tt-title">
            <strong>{title}</strong>
            <small>
              {isNpc && def.class ? (
                <button
                  type="button"
                  className="rpg-inline-jump"
                  onClick={() => onJump('classes', def.class!)}
                >
                  {catalog.classes[def.class]?.name ?? def.class}
                </button>
              ) : isNpc ? (
                'No class'
              ) : (
                'Class template'
              )}
              {isNpc && (
                <>
                  {' · '}
                  {def.ai?.enabled ? `AI: ${def.ai.role ?? 'npc'}` : 'Static'}
                </>
              )}
            </small>
          </div>
        </div>

        {isNpc && def.tags && def.tags.length > 0 && (
          <div className="rpg-tt-chips">
            {def.tags.map((t) => (
              <span key={t} className="rpg-badge">
                {t}
              </span>
            ))}
          </div>
        )}

        <div className="rpg-tt-block">
          <small className="rpg-tt-subhead">Effective stats</small>
          {totalStats.length > 0 ? (
            <div className="rpg-sheet-stats">
              {totalStats.map(([k, v]) => (
                <div key={k} className="rpg-sheet-stat">
                  <small>{k}</small>
                  <strong>{v}</strong>
                </div>
              ))}
            </div>
          ) : (
            <p className="rpg-assigned-empty">No stats yet.</p>
          )}
        </div>

        {profile.powers.length > 0 && (
          <div className="rpg-tt-block">
            <small className="rpg-tt-subhead">Granted powers</small>
            <div className="rpg-tt-chips">
              {profile.powers.map(({ id, sources }) => (
                <button
                  type="button"
                  key={id}
                  className="rpg-tt-power"
                  title={`Sources: ${sources.join(', ')}`}
                  onClick={() => onJump('powers', id)}
                >
                  {catalog.powers[id]?.name ?? id}
                  {sources.length > 1 && <small>×{sources.length}</small>}
                </button>
              ))}
            </div>
          </div>
        )}

        {equippedItems.length > 0 && (
          <div className="rpg-tt-block">
            <small className="rpg-tt-subhead">Equipped gear</small>
            {equippedItems.map(({ id, item }) => {
              const url = resolveIconUrl(item.icon, zoneImages);
              return (
                <button
                  type="button"
                  key={id}
                  className="rpg-tt-link-row"
                  onClick={() => onJump('items', id)}
                >
                  <span className="rpg-tt-mini-icon">
                    {url ? <img alt="" src={url} /> : <Package size={12} />}
                  </span>
                  <span>
                    <strong>{item.name ?? id}</strong>
                    {item.equipSlot && <small>{formatSlot(item.equipSlot)}</small>}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {def.description && <p className="rpg-tt-desc">{def.description}</p>}

        {isNpc && (
          <div className="rpg-tt-foot">
            <Bot size={12} />
            <span>
              Placed on {placedEntities.length}{' '}
              {placedEntities.length === 1 ? 'scene entity' : 'scene entities'}
            </span>
          </div>
        )}
      </div>

      {!isNpc && catalogRefs.length > 0 && (
        <div className="rpg-preview-card rpg-used-by">
          <div className="rpg-used-by-head">
            <span>Used by</span>
            <span className="rpg-tab-count">{catalogRefs.length}</span>
          </div>
          <div className="rpg-ref-links">
            {catalogRefs.map((ref) => (
              <button
                type="button"
                key={`${ref.page}:${ref.id}:${ref.relation}`}
                className="rpg-ref-link"
                onClick={() => onJump(ref.page, ref.id)}
              >
                <span className="rpg-ref-link-main">
                  <strong>{ref.name}</strong>
                  <small>
                    {GROUP_SHORT_LABEL[ref.page]} · {ref.relation}
                  </small>
                </span>
                <ArrowUpRight size={13} />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
