import type { Gateway } from './client';

export function parseGateways(data: unknown): Gateway[] {
  if (!Array.isArray(data) || !data.length) throw Error('Empty gateway list');
  const urls = new Set<string>();
  return data.map((entry) => {
    if (typeof entry?.name !== 'string' || !entry.name.trim() || typeof entry.url !== 'string')
      throw Error('Missing gateway name or address');
    const { origin, protocol, username, password, pathname, search, hash } = new URL(entry.url);
    if (
      !['http:', 'https:'].includes(protocol) ||
      username ||
      password ||
      pathname !== '/' ||
      search ||
      hash ||
      urls.has(origin)
    )
      throw Error('Invalid or duplicate gateway origin');
    urls.add(origin);
    return { name: entry.name.trim(), url: origin };
  });
}
