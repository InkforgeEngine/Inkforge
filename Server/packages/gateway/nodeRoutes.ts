import { bearer } from '../shared/deployment';
import type { Logger } from '../shared/settings';
import type { Realm } from './realm';
import { GatewayError, readBoundedBody, tooLarge } from './errors';

function decode(raw: string, label: string) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new GatewayError(400, 'invalid_path', `Invalid ${label}`);
  }
}

/**
 * Gateway routes consumed by registered game servers using the existing node
 * shared secret. Every read is scoped to environments assigned to that node
 * and exact resource revisions in the environment manifest.
 */
export async function handleNodeRequest(
  req: Request,
  reqUrl: URL,
  realm: Realm,
  log: Logger,
  maxUploadBytes: number,
  reply: (data: unknown, status?: number) => Response,
  headers: Record<string, string>,
): Promise<Response> {
  const key = bearer(req) ?? '';
  const path = reqUrl.pathname;
  try {
    if (req.method === 'GET' && path === '/node/worlds') {
      return reply(realm.nodeWorlds(key));
    }
    const state = path.match(/^\/node\/worlds\/([^/]+)\/state$/);
    if (state) {
      const id = decode(state[1], 'world ID');
      const pockets = realm.assignedPocket(key, id);
      if (req.method === 'POST') return reply(pockets.checkout(id));
      if (req.method === 'PUT') {
        const data = JSON.parse(new TextDecoder().decode(await readBoundedBody(req, maxUploadBytes)));
        realm.assignedPocket(key, id).checkpoint(id, data.epoch, data.rows);
        return reply({ ok: true });
      }
      throw new GatewayError(405, 'method_not_allowed', 'Method not allowed');
    }
    const actionMatch = path.match(/^\/node\/worlds\/([^/]+)\/(current|published|revision\/(.+))$/);
    if (req.method === 'GET' && actionMatch) {
      const worldId = decode(actionMatch[1], 'world ID');
      const mode =
        actionMatch[2] === 'revision' && actionMatch[3]
          ? decode(actionMatch[3], 'revision')
          : actionMatch[2];
      return reply(realm.nodeWorldBundle(key, worldId, mode));
    }
    const documentMatch = path.match(/^\/node\/worlds\/([^/]+)\/document$/);
    if (documentMatch) {
      const worldId = decode(documentMatch[1], 'world ID');
      if (req.method === 'GET') {
        const revision = reqUrl.searchParams.get('revision') ?? '';
        if (!revision) throw new GatewayError(400, 'invalid_revision', 'Missing world revision');
        const { bytes, bundle } = realm.nodeWorldDocument(key, worldId, revision);
        return new Response(bytes, {
          headers: {
            ...headers,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
            'X-Inkforge-World-Revision': bundle.revision,
            'X-Inkforge-World-Sha256': bundle.documentSha256,
          },
        });
      }
      if (req.method === 'PUT') {
        const authorToken = req.headers.get('x-inkforge-author-token') ?? '';
        if (!authorToken) throw new GatewayError(403, 'author_forbidden', 'Missing authoring token');
        // Authenticate node, author token and world permissions before buffering
        // up to maxUploadBytes of request body.
        realm.validateNodeSave(key, worldId, authorToken);
        const bytes = await readBoundedBody(req, maxUploadBytes);
        if (reqUrl.searchParams.get('validate') === 'pocket') {
          await realm.validatePocketEdit(key, worldId, authorToken, bytes);
          return reply({ ok: true });
        }
        const bundle = await realm.nodeSaveDocument(key, worldId, authorToken, bytes);
        return reply({
          worldId: bundle.worldId,
          revision: bundle.revision,
          documentSha256: bundle.documentSha256,
          documentSize: bundle.documentSize,
          manifest: bundle.manifest,
        });
      }
      throw new GatewayError(405, 'method_not_allowed', 'Method not allowed');
    }
    const resourceMatch = path.match(/^\/node\/worlds\/([^/]+)\/resources\/(.+)\/blob$/);
    if (req.method === 'GET' && resourceMatch) {
      const worldId = decode(resourceMatch[1], 'world ID');
      const resourceId = decode(resourceMatch[2], 'resource ID');
      const worldRevision = reqUrl.searchParams.get('worldRevision') ?? '';
      const revision = reqUrl.searchParams.get('revision') ?? '';
      if (!worldRevision || !revision) {
        throw new GatewayError(400, 'invalid_revision', 'Missing environment or resource revision');
      }
      const { bytes, descriptor } = realm.nodeResourceBytes(
        key,
        worldId,
        worldRevision,
        resourceId,
        revision,
      );
      return new Response(bytes, {
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bytes.byteLength),
          'X-Inkforge-Sha256': descriptor.sha256 ?? '',
          'X-Inkforge-Revision': descriptor.revision,
        },
      });
    }
    return reply({ error: 'Not found', code: 'not_found' }, 404);
  } catch (error) {
    if (error instanceof GatewayError) {
      return reply(
        {
          error: error.message,
          code: error.code,
          ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
        },
        error.status,
      );
    }
    log.error('Node request failed', req.method, path, error);
    return reply({ error: 'Internal gateway error', code: 'internal_error' }, 500);
  }
}
