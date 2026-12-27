import { setTimeout as sleep } from 'node:timers/promises';
import { t } from '../../../shared/i18n.ts';
import { AuthError } from '../types.ts';
import { GraphError, query, type GraphClient } from './client.ts';

const MAX_DELAY = 5 * 60_000;

/**
 * Graph can only push to a public web address, which a desktop app does not have, so we poll.
 * Two small requests per round: a delta of the inbox (new, read, deleted) and the item counts of the
 * top-level folders (e.g. mail that a server rule files away).
 */
export function watch(client: GraphClient, pollMs: number, onChange: () => void, onState: (error: Error | null) => void): () => void {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, client.signal]);

  const start = () => `/me/mailFolders/inbox/messages/delta${query({
    // One day of slack, in case the clock of this computer is off.
    $select: 'isRead,flag', $filter: `receivedDateTime ge ${new Date(Date.now() - 86_400_000).toISOString()}`,
  })}`;
  let link: string | null = null;
  let counts = '';

  async function inboxChanged(): Promise<boolean> {
    const first = link === null;
    let changed = false;
    for (let next: string | undefined = link ?? start(); next;) {
      let page: any;
      try { page = await client.get(next); } catch (error) {
        if (first || !(error instanceof GraphError) || (error.status !== 410 && error.status !== 400)) throw error;
        link = null; // token expired: begin anew and have the caller look for itself
        await inboxChanged();
        return true;
      }
      changed ||= !!page.value?.length;
      if (page['@odata.deltaLink']) link = page['@odata.deltaLink'];
      next = page['@odata.nextLink'];
    }
    return changed && !first;
  }

  async function countsChanged(): Promise<boolean> {
    const folders = await client.all(`/me/mailFolders${query({ $select: 'id,totalItemCount,unreadItemCount,childFolderCount', $top: 100 })}`);
    const now = folders.map((f) => [f.id, f.totalItemCount, f.unreadItemCount, f.childFolderCount].join(' ')).join('\n');
    const changed = counts !== '' && counts !== now;
    counts = now;
    return changed;
  }

  async function run() {
    let failures = 0; let online = false;
    while (!signal.aborted) {
      try {
        const changed = await Promise.all([inboxChanged(), countsChanged()]);
        if (signal.aborted) return;
        failures = 0;
        if (!online) { online = true; onState(null); }
        if (changed.some(Boolean)) onChange();
      } catch (error) {
        if (signal.aborted) return;
        online = false; failures++;
        onState(error instanceof Error ? error : new Error(t('Unknown error')));
        if (error instanceof AuthError) return;
      }
      await sleep(Math.min(pollMs * 2 ** failures, Math.max(MAX_DELAY, pollMs)), undefined, { signal, ref: false }).catch(() => {});
    }
  }
  void run();
  return () => stop.abort();
}
