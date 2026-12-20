import { create, events, exit, isConnectionOpen, registerMethod } from 'buntralino';
import { dirname, join } from 'node:path';
import { cacheHandler } from './cache';
import { registerStorage } from './storage';

declare const INKFORGE_STUDIO: boolean;
const development = typeof INKFORGE_STUDIO === 'undefined';
const url = development ? process.argv.find((v) => v.startsWith('--vitehost='))?.slice(11) : undefined;
if (!url) process.chdir(dirname(process.execPath));
const verify = process.env.INKFORGE_VERIFY === '1';
registerMethod(
  'downloads',
  cacheHandler(verify ? join(process.cwd(), 'verification', 'cache') : undefined),
);
if (development || INKFORGE_STUDIO)
  registerStorage(verify ? join(process.cwd(), 'verification') : undefined);
registerMethod('ready', (payload) => {
  if (verify) {
    console.log('INKFORGE_READY ' + JSON.stringify(payload));
    setTimeout(() => void exit('main'), 100);
  }
  return true;
});
if (verify)
  setTimeout(() => {
    if (isConnectionOpen('main')) void exit('main');
    setTimeout(() => process.exit(1), 1000);
  }, 25000);
events.on('close', () => process.exit());
await create(url ?? '/', { name: 'main', injectGlobals: true, hidden: verify });
