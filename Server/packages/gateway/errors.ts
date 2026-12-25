/** Structured gateway errors. Expected failures carry an HTTP status and public message. */
export class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly diagnostics?: string[],
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export const badRequest = (message: string, code = 'invalid_request') =>
  new GatewayError(400, code, message);
export const forbidden = (message = 'Access denied', code = 'forbidden') =>
  new GatewayError(403, code, message);
export const notFound = (message = 'Not found', code = 'not_found') =>
  new GatewayError(404, code, message);
export const conflict = (message: string, code = 'conflict') =>
  new GatewayError(409, code, message);
export const tooLarge = (message: string, code = 'payload_too_large') =>
  new GatewayError(413, code, message);
export const unauthorized = (message = 'Session expired', code = 'unauthorized') =>
  new GatewayError(401, code, message);

export function publicError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  return new GatewayError(500, 'internal_error', 'Internal gateway error');
}

/** Read a request body with a hard configured limit without buffering unbounded input. */
export async function readBoundedBody(req: Request, limitBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const rawDeclared = Number(req.headers.get('content-length') ?? '0');
  const declared =
    Number.isFinite(rawDeclared) && rawDeclared >= 0 ? Math.floor(rawDeclared) : undefined;
  if (declared !== undefined && declared > limitBytes) {
    throw tooLarge(`Upload exceeds limit (${limitBytes} bytes)`);
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const initial = declared !== undefined ? new Uint8Array(declared) : undefined;
  if (initial) {
    let out: Uint8Array<ArrayBuffer> = initial;
    let offset = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.byteLength > limitBytes) {
          await reader.cancel().catch(() => {});
          throw tooLarge(`Upload exceeds limit (${limitBytes} bytes)`);
        }
        if (offset + value.byteLength > out.byteLength) {
          const grown: Uint8Array<ArrayBuffer> = new Uint8Array(
            Math.min(limitBytes, Math.max(out.byteLength * 2, offset + value.byteLength)),
          );
          grown.set(out.subarray(0, offset));
          out = grown;
        }
        out.set(value, offset);
        offset += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return out.byteLength === offset ? out : (out.slice(0, offset) as Uint8Array<ArrayBuffer>);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge(`Upload exceeds limit (${limitBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function readJsonBody<T = unknown>(req: Request, limitBytes = 64 * 1024): Promise<T> {
  const bytes = await readBoundedBody(req, limitBytes);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as T;
  } catch {
    throw badRequest('Invalid JSON body');
  }
}

export async function readOptionalJsonBody<T = unknown>(
  req: Request,
  limitBytes = 64 * 1024,
): Promise<T | undefined> {
  const bytes = await readBoundedBody(req, limitBytes);
  if (bytes.byteLength === 0) return undefined;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as T;
  } catch {
    throw badRequest('Invalid JSON body');
  }
}

/** Envelope added above the configured upload limit by the gateway HTTP listener. */
export const REQUEST_ENVELOPE_BYTES = 1024 * 1024;
export const MIN_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
