import type { StartOptions } from '../../server/app.ts';
import { app, until } from './app.ts';
import { fakeOpenAi } from './openai.ts';

/** A signed-in app with the mailbox of the demo. Signing in is off in the demo itself, so only its data is used. */
export async function demo(answer: Parameters<typeof fakeOpenAi>[0], settings: object = {}, more: Partial<StartOptions> = {}) {
  const ai = await fakeOpenAi(answer);
  const filled = await app({ demo: true });
  await filled.close();
  const a = await app({ ...more, dataDir: filled.dataDir, chatgpt: { issuer: ai.base, apiBase: `${ai.base}/v1` }, openExternal: (url) => void fetch(url) });
  await a.api('POST', '/ai/chatgpt/login');
  await until('sign-in', async () => (await a.api('GET', '/ai/status')).connections.find((c: any) => c.provider === 'chatgpt' && c.state === 'connected'));
  await a.api('PATCH', '/settings', { aiEnabled: true, aiAuto: false, ...settings });
  const find = async (subject: RegExp) => (await a.api('GET', '/messages?view=inbox')).find((m: any) => subject.test(m.subject));
  return { ...a, ai, find, stop: async () => { await a.stop(); ai.close(); } };
}
