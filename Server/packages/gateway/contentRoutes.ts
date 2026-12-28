import type {
  ContentAccessRequest,
  ContentCommitRequest,
  ContentDuplicateRequest,
  ContentListQuery,
  ContentOperatorRestrictionsRequest,
} from '../shared/content';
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
    if (req.method === 'GET' && path === '/content/authoring') {
      return reply(realm.pocketAuthorDescriptors(token, reqUrl.searchParams.get('pocket') ?? ''));
    }
    if (req.method === 'GET' && path === '/content') {
      const query: ContentListQuery = { passive: reqUrl.searchParams.get('passive') === '1' };
      const kind = reqUrl.searchParams.get('kind');
      const namespace = reqUrl.searchParams.get('namespace');
      const q = reqUrl.searchParams.get('q');
      const owner = reqUrl.searchParams.get('owner');
      const includeDrafts = reqUrl.searchParams.get('includeDrafts') === '1';
      const rawLimit = Number(reqUrl.searchParams.get('limit'));
      const rawOffset = Number(reqUrl.searchParams.get('offset'));
      if (kind) query.kind = kind as ContentListQuery['kind'];
      if (namespace) query.namespace = namespace;
      if (q) query.q = q;
      if (owner) query.owner = owner;
      if (includeDrafts) query.includeDrafts = true;
      if (Number.isInteger(rawLimit) && rawLimit > 0) query.limit = rawLimit;
      if (Number.isInteger(rawOffset) && rawOffset > 0) query.offset = rawOffset;
      return reply(await realm.contentList(token, query));
    }
    if (req.method === 'GET' && path === '/content/catalog') {
      const engineRevision = reqUrl.searchParams.get('engineRevision') || undefined;
      return reply(await realm.contentCatalog(token, engineRevision));
    }
    if (req.method === 'POST' && path === '/content/session/logout') {
      return reply(realm.logout(token));
    }
    const runtimeAppearanceMatch = path.match(
      /^\/content\/runtime\/appearances\/([^/]+)$/,
    );
    if (req.method === 'GET' && runtimeAppearanceMatch) {
      return reply(
        realm.runtimeAppearance(token, decodeId(runtimeAppearanceMatch[1])),
      );
    }
    const runtimeAppearanceResourceMatch = path.match(
      /^\/content\/runtime\/appearances\/([^/]+)\/resources\/(.+)\/blob$/,
    );
    if (req.method === 'GET' && runtimeAppearanceResourceMatch) {
      const revision = reqUrl.searchParams.get('revision') ?? '';
      if (!revision) throw badRequest('Missing resource revision');
      const result = realm.runtimeAppearanceResourceBytes(
        token,
        decodeId(runtimeAppearanceResourceMatch[1]),
        decodeId(runtimeAppearanceResourceMatch[2]),
        revision,
      );
      return new Response(result.bytes, {
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(result.bytes.byteLength),
          'X-Inkforge-Sha256': result.descriptor.sha256 ?? '',
          'X-Inkforge-Revision': result.descriptor.revision,
        },
      });
    }
    const runtimeEnvironmentMatch = path.match(
      /^\/content\/runtime\/environments\/([^/]+)\/([^/]+)$/,
    );
    if (req.method === 'GET' && runtimeEnvironmentMatch) {
      return reply(
        await realm.runtimeEnvironment(
          token,
          decodeId(runtimeEnvironmentMatch[1]),
          decodeId(runtimeEnvironmentMatch[2]),
        ),
      );
    }
    const runtimeDocumentMatch = path.match(
      /^\/content\/runtime\/environments\/([^/]+)\/([^/]+)\/document$/,
    );
    if (req.method === 'GET' && runtimeDocumentMatch) {
      const document = await realm.runtimeEnvironmentDocument(
        token,
        decodeId(runtimeDocumentMatch[1]),
        decodeId(runtimeDocumentMatch[2]),
      );
      return new Response(document.bytes, {
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(document.bytes.byteLength),
          'X-Inkforge-Environment-Revision': document.revision,
          'X-Inkforge-Document-Sha256': document.documentSha256,
        },
      });
    }
    const runtimeResourceMatch = path.match(
      /^\/content\/runtime\/environments\/([^/]+)\/([^/]+)\/resources\/(.+)\/blob$/,
    );
    if (req.method === 'GET' && runtimeResourceMatch) {
      const revision = reqUrl.searchParams.get('revision') ?? '';
      if (!revision) throw badRequest('Missing resource revision');
      const result = realm.runtimeResourceBytes(
        token,
        decodeId(runtimeResourceMatch[1]),
        decodeId(runtimeResourceMatch[2]),
        decodeId(runtimeResourceMatch[3]),
        revision,
      );
      return new Response(result.bytes, {
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(result.bytes.byteLength),
          'X-Inkforge-Sha256': result.descriptor.sha256 ?? '',
          'X-Inkforge-Revision': result.descriptor.revision,
        },
      });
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
    const duplicateMatch = path.match(/^\/content\/resources\/(.+)\/duplicate$/);
    if (req.method === 'POST' && duplicateMatch) {
      realm.contentAuth(token, true);
      const body = await readJsonBody<ContentDuplicateRequest>(req, 64 * 1024);
      return reply(await realm.contentDuplicate(token, decodeId(duplicateMatch[1]), body));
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
    const exportPolicyMatch = path.match(/^\/content\/resources\/(.+)\/export-policy$/);
    if (req.method === 'GET' && exportPolicyMatch) {
      const revision = reqUrl.searchParams.get('revision') || undefined;
      return reply(
        realm.contentExportPolicy(token, decodeId(exportPolicyMatch[1]), revision),
      );
    }
    const restrictionsMatch = path.match(/^\/content\/resources\/(.+)\/restrictions$/);
    if (req.method === 'POST' && restrictionsMatch) {
      realm.contentAuth(token);
      const body = await readJsonBody<ContentOperatorRestrictionsRequest>(req, 64 * 1024);
      return reply(
        realm.contentSetOperatorRestrictions(
          token,
          decodeId(restrictionsMatch[1]),
          body,
        ),
      );
    }
    const blobMatch = path.match(/^\/content\/resources\/(.+)\/blob$/);
    if (req.method === 'GET' && blobMatch) {
      const revision = reqUrl.searchParams.get('revision') || undefined;
      const result = await realm.contentReadBlob(
        token,
        decodeId(blobMatch[1]),
        revision,
        reqUrl.searchParams.get('pocket') ?? undefined,
      );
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
