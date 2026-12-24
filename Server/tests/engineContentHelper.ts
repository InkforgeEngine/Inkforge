import { join } from 'node:path';
import { metadataOnlyEngineContent } from '../../src/resources/engineContent';
import { readEngineContentIndexFile } from '../../src/resources/engineContentNode';
import { Resources } from '../../src/resources/resolver';

/** Mount the built server's metadata-only engine content for Node integration clients. */
export async function serverEngineContentResources(installDir: string): Promise<Resources> {
  const index = await readEngineContentIndexFile(join(installDir, 'content', 'index.json'));
  const resources = new Resources('client');
  resources.mount(metadataOnlyEngineContent(index).collection);
  return resources;
}
