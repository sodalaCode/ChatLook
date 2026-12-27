// Push notifications over a streaming subscription that covers all folders.
import { setTimeout as sleep } from 'node:timers/promises';
import { t } from '../../../shared/i18n.ts';
import { AuthError } from '../types.ts';
import { messagesOf, type EwsClient } from './client.ts';
import { TransportError } from './errors.ts';
import { el, find, textAt } from './xml.ts';

const EVENTS = ['CopiedEvent', 'CreatedEvent', 'DeletedEvent', 'ModifiedEvent', 'MovedEvent', 'NewMailEvent'];
const CONNECTION_MINUTES = 29; // the schema allows 30

export function watch(client: EwsClient, onChange: () => void, onState: (error: Error | null) => void): () => void {
  const stop = new AbortController();
  void run(client, stop.signal, onChange, onState);
  return () => stop.abort();
}

async function run(client: EwsClient, signal: AbortSignal, onChange: () => void, onState: (error: Error | null) => void): Promise<void> {
  const { backoffMs, maxBackoffMs } = client.tuning;
  const ended = () => signal.aborted || client.http.closed.aborted;
  const pause = (ms: number) => sleep(ms, undefined, { signal: AbortSignal.any([signal, client.http.closed]) }).catch(() => {});

  for (let failures = 0; !ended(); failures++) {
    let connection, subscribed = false;
    try {
      connection = client.http.connection();
      // Subscriptions live on one mailbox server. These headers and its cookie route the stream to the same one.
      const headers: Record<string, string> = { 'X-AnchorMailbox': client.email, 'X-PreferServerAffinity': 'true' };
      let cookies: string[] = [];
      const id = textAt(await client.one(el('m:Subscribe', null,
        el('m:StreamingSubscriptionRequest', { SubscribeToAllFolders: true },
          el('t:EventTypes', null, EVENTS.map((e) => el('t:EventType', null, e))))),
      { idempotent: true, connection, headers, signal, onCookies: (c) => { cookies = c; } }), 'SubscriptionId');
      if (ended()) return;
      if (cookies.length) headers.Cookie = cookies.join('; ');
      subscribed = true;
      onState(null);
      onChange(); // whatever happened while nobody was listening

      const request = el('m:GetStreamingEvents', null,
        el('m:SubscriptionIds', null, el('t:SubscriptionId', null, id)),
        el('m:ConnectionTimeout', null, CONNECTION_MINUTES));
      while (!ended()) {
        let closed = false;
        await client.stream(request, { connection, headers, signal }, (body) => {
          for (const m of messagesOf(body)) {
            if (m.error) throw m.error;
            failures = 0;
            closed ||= textAt(m.node, 'ConnectionStatus') === 'Closed';
            const events = find(m.node, 'Notifications')?.children.flatMap((n) => n.children) ?? [];
            if (events.some((e) => EVENTS.includes(e.name)) && !ended()) onChange();
          }
        });
        if (!closed) throw new TransportError('ECONNRESET', false);
        await pause(backoffMs); // regular end of the period; the server queues events for the subscription meanwhile
      }
    } catch (e) {
      if (ended()) return;
      const error = e instanceof Error ? e : new Error(t('Unknown connection error.'));
      // A lost stream alone is no outage: the next subscription attempt shows whether the server is reachable.
      if (error instanceof AuthError || !subscribed) onState(error);
      if (error instanceof AuthError) return;
    } finally {
      if (connection) client.http.discard(connection);
    }
    await pause(Math.min(maxBackoffMs, backoffMs * 2 ** Math.min(failures, 20)) * (0.5 + Math.random() / 2));
  }
}
