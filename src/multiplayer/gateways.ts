import type { Gateway } from './client';

export function normalizeGateway(entry: { name: string; url: string }): Gateway {
  if (typeof entry?.name !== 'string' || !entry.name.trim() || typeof entry?.url !== 'string')
    throw Error('Missing gateway name or address');
  const rawUrl = entry.url.trim();
  if (!rawUrl) throw Error('Missing gateway name or address');
  const candidate = rawUrl.includes('://') ? rawUrl : `http://${rawUrl}`;
  const { origin, protocol, username, password, pathname, search, hash } = new URL(candidate);
  if (
    !['http:', 'https:'].includes(protocol) ||
    username ||
    password ||
    pathname !== '/' ||
    search ||
    hash
  )
    throw Error('Invalid gateway address (expected http://host:port or https://host)');
  return { name: entry.name.trim(), url: origin };
}

export function parseGateways(data: unknown, options?: { allowEmpty?: boolean }): Gateway[] {
  if (!Array.isArray(data) || (!options?.allowEmpty && !data.length))
    throw Error('Empty gateway list');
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
