import { resolve } from 'node:path';
import { writeEngineContentIndex } from '../src/resources/engineContentNode';
import { ENGINE_CONTENT_INDEX_PATH } from '../src/resources/engineContent';

const sourceDir = resolve(process.argv[2] ?? 'public/content');
const outputFile = resolve(process.argv[3] ?? 'public/' + ENGINE_CONTENT_INDEX_PATH);
const restrictionsFile = process.argv[4] ? resolve(process.argv[4]) : undefined;
const restrictions = restrictionsFile
  ? (JSON.parse(await Bun.file(restrictionsFile).text()) as Record<string, 'export'[]>)
  : undefined;
const result = await writeEngineContentIndex({
  sourceDir,
  outputFile,
  ...(restrictions ? { restrictions } : {}),
});
console.log(
  `${result.changed ? 'Updated' : 'Unchanged'} engine content index: ${result.outputFile} ` +
    `(${result.index.catalog.resources.length} resources, revision ${result.index.catalog.revision.slice(0, 12)})`,
);
