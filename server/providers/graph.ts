// Microsoft 365, Exchange Online and Outlook.com through Microsoft Graph.
import { query, seg, createGraphClient } from './graph/client.ts';
import { createCalendar } from './graph/calendar.ts';
import { createCategoryWriter, createMessageReader, getAttachment, listFolders, getSource, move, remove, setFlags } from './graph/messages.ts';
import { createAutoReply, createContacts, createTasks } from './graph/people.ts';
import { saveDraft, sendMail } from './graph/send.ts';
import { watch } from './graph/watch.ts';
import type { Provider } from './types.ts';

export function createGraphProvider(opts: {
  email: string; /** `email` is a mailbox the user may open, not the user's own. */ shared?: boolean; getToken: (forceRefresh?: boolean) => Promise<string>; baseUrl?: string; pollMs?: number;
}): Provider {
  const client = createGraphClient({ ...opts, mailbox: opts.shared ? opts.email : undefined });
  const folder = (id: string) => `/me/mailFolders/${seg(id)}`;
  const setCategories = createCategoryWriter(client);

  return {
    capabilities: { calendar: true, contacts: !opts.shared, tasks: !opts.shared, autoReply: !opts.shared, categories: true },

    async test() { await client.get(`${folder('inbox')}${query({ $select: 'id' })}`); },
    async close() { client.close(); },
    watch: (onChange, onState) => watch(client, opts.pollMs ?? 20_000, onChange, onState),

    listFolders: () => listFolders(client),
    async createFolder(parentId, name) {
      await client.send('POST', parentId ? `${folder(parentId)}/childFolders` : '/me/mailFolders', { json: { displayName: name } });
    },
    async renameFolder(id, name) { await client.send('PATCH', folder(id), { json: { displayName: name } }); },
    async deleteFolder(id) { await client.send('DELETE', folder(id)); },

    ...createMessageReader(client, opts.email),

    // Messages are addressed by immutable id, so the folder does not matter.
    setFlags: (_folder, ids, flags) => setFlags(client, ids, flags),
    setCategories: (_folder, id, categories) => setCategories(id, categories),
    move: (_folder, ids, target) => move(client, ids, target),
    remove: (_folder, ids) => remove(client, ids),
    source: (_folder, messageId) => getSource(client, messageId),
    getAttachment: (_folder, messageId, attachmentId) => getAttachment(client, messageId, attachmentId),

    send: (mail) => sendMail(client, mail),
    // New drafts always go to the mailbox's drafts folder, whose id is the one passed in.
    saveDraft: (_drafts, mail, previousId) => saveDraft(client, mail, previousId),

    calendar: createCalendar(client),
    // Microsoft opens these only to the owner of the mailbox.
    ...(!opts.shared && { autoReply: createAutoReply(client), contacts: createContacts(client), tasks: createTasks(client) }),
  };
}
