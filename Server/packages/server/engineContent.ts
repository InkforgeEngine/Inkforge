import type { EngineContentRuntime } from '../../../src/resources/engineContent';
import {
  emptyEngineContentRuntime,
  metadataOnlyEngineContent,
} from '../../../src/resources/engineContent';
import { readEngineContentIndexFile } from '../../../src/resources/engineContentNode';

export interface ServerEngineContentLoadOptions {
  indexFile: string;
  /** Only source/dev runs may tolerate a missing or invalid bundled index. */
  development: boolean;
  onFallback?: (message: string) => void;
}

/**
 * Load metadata-only engine content for a dedicated server.
 *
 * Packaged deployments fail closed with the failing index path and parser
 * diagnostic. Running directly from TypeScript during development keeps the
 * existing empty fallback so servers can boot without a generated index.
 */
export async function loadServerEngineContent(
  options: ServerEngineContentLoadOptions,
): Promise<EngineContentRuntime> {
  try {
    return metadataOnlyEngineContent(await readEngineContentIndexFile(options.indexFile));
  } catch (error) {
    const message = `Engine content metadata index at ${options.indexFile} is missing or invalid: ${(error as Error).message}`;
    if (!options.development) throw Error(message);
    options.onFallback?.(
      `${message}; development fallback uses empty engine content metadata`,
    );
    return emptyEngineContentRuntime();
  }
}
