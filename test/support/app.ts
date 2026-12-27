import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Bootstrap } from '../../shared/types.ts';
import { startServer, type StartOptions } from '../../server/app.ts';

export async function app(opts: Partial<StartOptions> = {}) {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'chatlook-'));
  const s = await startServer({ webDir: '/does-not-exist', languages: ['en-US'], ...opts, dataDir });
  const origin = s.url.slice(0, -1), headers = { cookie: `chatlook=${s.token}`, origin };
  const raw = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const r = await raw(method, `/api${path}`, body), text = await r.text();
    if (!r.ok) throw new Error((JSON.parse(text) as { error: string }).error);
    return JSON.parse(text) as T;
  };
  /** A look into the database from outside, or a change that no route offers. */
  const sql = (text: string, ...values: SQLInputValue[]): any[] => { const db = new DatabaseSync(join(dataDir, 'chatlook.db'), { timeout: 5_000 }); try { return db.prepare(text).all(...values); } finally { db.close(); } };
  return { ...s, sql, dataDir, raw, api, boot: () => api<Bootstrap>('GET', '/bootstrap'), stop: async () => { await s.close(); rmSync(dataDir, { recursive: true, force: true }); } };
}

/** Repeats until the check returns something truthy. */
export async function until<T>(what: string, check: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<Awaited<T>>> {
  const end = Date.now() + ms;
  for (;;) {
    const r = await check();
    if (r) return r as NonNullable<Awaited<T>>;
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
    await new Promise((ok) => setTimeout(ok, 60));
  }
}
