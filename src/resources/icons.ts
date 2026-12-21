import type { PickerItem } from '../editor/ResourcePicker';

export interface EngineIconEntry {
  readonly name: string;
  readonly url: string;
  readonly group: string;
}

/** Built-in engine icon catalog addressed by namespaced resource IDs. */
export const ENGINE_ICONS: Readonly<Record<string, EngineIconEntry>> = {
  'engine:icons/sword': { name: 'Sword', url: '/items/sword.svg', group: 'engine' },
  'engine:icons/shield': { name: 'Shield', url: '/items/shield.svg', group: 'engine' },
  'engine:icons/tome': { name: 'Tome', url: '/items/tome.svg', group: 'engine' },
  'engine:icons/potion': { name: 'Potion', url: '/items/potion.svg', group: 'engine' },
  'engine:icons/helm': { name: 'Helm', url: '/items/helm.svg', group: 'engine' },
  'engine:icons/boots': { name: 'Boots', url: '/items/boots.svg', group: 'engine' },
  'engine:icons/coat': { name: 'Coat', url: '/items/coat.svg', group: 'engine' },
  'engine:icons/pendant': { name: 'Pendant', url: '/items/pendant.svg', group: 'engine' },
  'engine:icons/shard': { name: 'Shard', url: '/items/shard.svg', group: 'engine' },
  'engine:icons/figure': { name: 'Figure', url: '/items/figure.svg', group: 'engine' },
};

/** Resolve a namespaced engine icon ID or zone library image key to a renderable URL. */
export function resolveIconUrl(
  iconId: string | undefined,
  zoneImages?: Record<string, string>,
): string | undefined {
  if (!iconId) return undefined;
  const builtin = Object.hasOwn(ENGINE_ICONS, iconId) ? ENGINE_ICONS[iconId] : undefined;
  if (builtin) return builtin.url;
  if (zoneImages && Object.hasOwn(zoneImages, iconId)) return zoneImages[iconId];
  return undefined;
}

function namespaceGroup(id: string): string {
  const colon = id.indexOf(':');
  if (colon > 0) return id.slice(0, colon);
  const slash = id.indexOf('/');
  if (slash > 0) return id.slice(0, slash);
  return 'Zone';
}

function humanLabel(id: string): string {
  const afterColon = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
  const leaf = afterColon.includes('/') ? afterColon.slice(afterColon.lastIndexOf('/') + 1) : afterColon;
  return leaf.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Normalized picker options for all built-in engine icons and zone library images. */
export function listIconOptions(zoneImages?: Record<string, string>): PickerItem[] {
  const out: PickerItem[] = [];
  for (const [id, entry] of Object.entries(ENGINE_ICONS)) {
    out.push({
      id,
      name: entry.name,
      subtitle: id,
      group: entry.group,
      badge: 'icon',
      previewUrl: entry.url,
    });
  }
  for (const [id, url] of Object.entries(zoneImages ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    out.push({
      id,
      name: humanLabel(id),
      subtitle: id,
      group: namespaceGroup(id),
      badge: 'image',
      previewUrl: url,
    });
  }
  return out;
}
