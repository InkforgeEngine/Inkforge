import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { transform } from 'esbuild';
import { defineConfig } from 'vite';

export default defineConfig(() => ({
  build: { outDir: 'app' },
  server: { watch: { ignored: ['**/app/**', '**/build/**', '**/dist/**', '**/output/**'] } },
  optimizeDeps: { exclude: ['webluabridge'], include: ['wasmoon', '@zip.js/zip.js'] },
  plugins: [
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
