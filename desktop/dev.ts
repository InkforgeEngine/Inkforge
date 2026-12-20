import { createServer } from 'vite';
if (!(await Bun.file('bin/neutralino-win_x64.exe').exists())) await Bun.$`bunx --bun neu update`;
const server = await createServer({ server: { host: '127.0.0.1', port: 3010 } });
try {
  await server.listen();
  const url = server.resolvedUrls?.local[0];
  if (!url) throw Error('Missing Vite URL');
  await Bun.$`bun desktop/index.ts --vitehost=${url}`;
} finally {
  await server.close();
}
