import { generate, type Settings } from '../engine/generator';
import { Terrain, type Grid } from '../engine/terrain';

export function buildTerrain(grid: Grid, settings: Settings) {
  if (grid.width * grid.depth <= 65536) return Promise.resolve(generate({ ...grid }, settings));
  return new Promise<Terrain>((resolve, reject) => {
    const t = new Terrain({ ...grid });
    const worker = new Worker(new URL('../engine/generate.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onerror = (e) => {
      worker.terminate();
      reject(Error(e.message));
    };
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.error) {
        reject(Error(data.error));
        return;
      }
      t.heights.set(data.heights);
      t.materials.set(data.materials);
      resolve(t);
    };
    worker.postMessage({ grid, settings });
  });
}
