import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { startServer } from './app.ts';

const { values } = parseArgs({ options: { demo: { type: 'boolean' }, port: { type: 'string' }, data: { type: 'string' }, open: { type: 'boolean' }, token: { type: 'string' } } });

const openExternal = (url: string) => {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => console.log(`Please open in the browser: ${url}`)).unref();
};

const dataDir = join(values.data ?? process.env.CHATLOOK_DATA ?? join(homedir(), '.chatlook'), values.demo ? 'demo' : '');
const devOrigin = process.env.CHATLOOK_DEV_ORIGIN;
const server = await startServer({
  dataDir, port: Number(values.port ?? 4390), token: values.token ?? process.env.CHATLOOK_TOKEN, demo: values.demo, openExternal, devOrigin, updates: { auto: true },
  webDir: join(import.meta.dirname, '../dist/web'),
});
const url = `${devOrigin ? `${devOrigin}/` : server.url}?token=${server.token}`;
console.log(`ChatLook is running: ${url}`);
if (values.open) openExternal(url);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void server.close().then(() => process.exit(0)));
