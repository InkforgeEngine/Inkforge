import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { transform } from 'esbuild';
import { defineConfig, type ViteDevServer } from 'vite';
import { ENGINE_CONTENT_INDEX_PATH } from './src/resources/engineContent.ts';
import { writeEngineContentIndex } from './src/resources/engineContentNode.ts';
import type { EngineContentWriteResult } from './src/resources/engineContentNode.ts';

function engineContentIndexPlugin() {
  const sourceDir = path.resolve(import.meta.dirname, 'public/content');
  const outputFile = path.resolve(import.meta.dirname, 'public', ENGINE_CONTENT_INDEX_PATH);
  let queue = Promise.resolve();
  const regenerate = (): Promise<EngineContentWriteResult> => {
    const run = queue.then(async () => {
      const result = await writeEngineContentIndex({ sourceDir, outputFile });
      if (result.changed)
        console.log('Engine content index updated', result.index.catalog.revision.slice(0, 12));
      return result;
    });
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  return {
    name: 'inkforge-engine-content-index',
    async config() {
      await regenerate();
    },
    configureServer(server: ViteDevServer) {
      server.watcher.add(sourceDir);
      const changed = (file: string) => {
        const normalized = path.resolve(file).replaceAll('\\', '/');
        if (!normalized.startsWith(sourceDir.replaceAll('\\', '/') + '/')) return;
        void regenerate()
          .then((result) => {
            if (result.changed) server.ws.send({ type: 'full-reload' });
          })
          .catch((error) => console.error('Engine content indexing failed:', error));
      };
      server.watcher.on('add', changed);
      server.watcher.on('change', changed);
      server.watcher.on('unlink', changed);
    },
  };
}

export default defineConfig(() => ({
  build: { outDir: 'app' },
  server: {
    watch: {
      ignored: [
        '**/app/**',
        '**/build/**',
        '**/dist/**',
        '**/output/**',
        '**/.local/**',
        '**/Server/**',
        '**/tests/**',
        '**/docs/**',
      ],
    },
  },
  optimizeDeps: { exclude: ['webluabridge'], include: ['wasmoon', '@zip.js/zip.js'] },
  plugins: [
    engineContentIndexPlugin(),
    {
      name: 'webluabridge-legacy-decorators',
      enforce: 'pre',
      async transform(code, id) {
        const file = id.split('?')[0].replaceAll('\\', '/');
        if (
          (!file.includes('/node_modules/webluabridge/') &&
            !file.includes('/src/scripting/bindings/')) ||
          !file.endsWith('.ts')
        )
          return;
        return transform(code, {
          loader: 'ts',
          sourcefile: id,
          sourcemap: true,
          tsconfigRaw: {
            compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false },
          },
        });
      },
    },
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      webluabridge: path.resolve(import.meta.dirname, 'node_modules/webluabridge/mod.ts'),
    },
  },
}));
