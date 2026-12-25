import type { ContentAccessRequest, ContentCommitRequest, ContentListQuery } from '../shared/content';
import type { Logger } from '../shared/settings';
import type { Realm } from './realm';
import { GatewayError, badRequest, readBoundedBody, readJsonBody, readOptionalJsonBody } from './errors';

/**
 * Handle authenticated gateway content HTTP routes.
 * Shared by the gateway entrypoint and integration tests so tests exercise the
 * same authorization, body limits and response mapping as production.
 */
export async function handleContentRequest(
  req: Request,
  reqUrl: URL,
  realm: Realm,
  token: string,
  maxUploadBytes: number,
  reply: (data: unknown, status?: number) => Response,
  headers: Record<string, string>,
  log?: Logger,
): Promise<Response> {
  const path = reqUrl.pathname;
  const fail = (error: unknown) => {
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
    log?.error('Content request failed', req.method, path, error);
    return reply({ error: 'Internal gateway error', code: 'internal_error' }, 500);
  };
  const decodeId = (raw: string) => {
    try {
      return decodeURIComponent(raw);
    } catch {
      throw badRequest('Invalid resource ID');
    }
  };
  try {
    if (req.method === 'GET' && path === '/content') {
      const query: ContentListQuery = {};
      const kind = reqUrl.searchParams.get('kind');
      const namespace = reqUrl.searchParams.get('namespace');
      const q = reqUrl.searchParams.get('q');
      const owner = reqUrl.searchParams.get('owner');
      const includeDrafts = reqUrl.searchParams.get('includeDrafts') === '1';
      const rawLimit = Number(reqUrl.searchParams.get('limit'));
      if (kind) query.kind = kind as ContentListQuery['kind'];
      if (namespace) query.namespace = namespace;
      if (q) query.q = q;
      if (owner) query.owner = owner;
      if (includeDrafts) query.includeDrafts = true;
      if (Number.isInteger(rawLimit) && rawLimit > 0) query.limit = rawLimit;
      return reply(await realm.contentList(token, query));
    }
    if (req.method === 'GET' && path === '/content/catalog') {
      const engineRevision = reqUrl.searchParams.get('engineRevision') || undefined;
      return reply(await realm.contentCatalog(token, engineRevision));
    }
    if (req.method === 'POST' && path === '/content/blobs') {
      realm.contentAuth(token, true);
      const bytes = await readBoundedBody(req, maxUploadBytes);
      const digest = (req.headers.get('x-inkforge-sha256') ?? '').toLowerCase();
      return reply(await realm.contentPutBlob(token, bytes, digest));
    }
    if (req.method === 'POST' && path === '/content/resources') {
      realm.contentAuth(token, true);
      const body = await readJsonBody<ContentCommitRequest>(req, 1024 * 1024);
      return reply(await realm.contentCommit(token, body));
    }
    const publishMatch = path.match(/^\/content\/resources\/(.+)\/publish$/);
    if (req.method === 'POST' && publishMatch) {
      realm.contentAuth(token);
      const body = await readOptionalJsonBody<{ revision?: string }>(req, 64 * 1024);
      return reply(
        await realm.contentPublish(
          token,
          decodeId(publishMatch[1]),
          typeof body?.revision === 'string' ? body.revision : undefined,
        ),
      );
    }
    const accessMatch = path.match(/^\/content\/resources\/(.+)\/access$/);
    if (req.method === 'POST' && accessMatch) {
      realm.contentAuth(token);
      const body = await readJsonBody<ContentAccessRequest>(req, 256 * 1024);
      return reply(await realm.contentUpdateAccess(token, decodeId(accessMatch[1]), body));
    }
    const blobMatch = path.match(/^\/content\/resources\/(.+)\/blob$/);
    if (req.method === 'GET' && blobMatch) {
      const revision = reqUrl.searchParams.get('revision') || undefined;
      const result = await realm.contentReadBlob(token, decodeId(blobMatch[1]), revision);
      return new Response(result.bytes as Uint8Array<ArrayBuffer>, {
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(result.revision.size),
          'X-Inkforge-Sha256': result.revision.sha256,
          'X-Inkforge-Revision': result.revision.revision,
        },
      });
    }
    const detailMatch = path.match(/^\/content\/resources\/(.+)$/);
    if (req.method === 'GET' && detailMatch) {
      return reply(realm.contentDetail(token, decodeId(detailMatch[1])));
    }
    return reply({ error: 'Not found' }, 404);
  } catch (error) {
    return fail(error);
  }
}
