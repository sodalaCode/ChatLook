// Exchange on premises (2013 SP1 to Subscription Edition) through Exchange Web Services.
import type { Provider } from './types.ts';
import { EwsCalendar } from './ews/calendar.ts';
import { DEFAULT_TUNING, EwsClient, type Tuning } from './ews/client.ts';
import { EwsFolders } from './ews/folders.ts';
import { EwsMail } from './ews/mail.ts';
import { EwsAutoReply } from './ews/oof.ts';
import { EwsContacts, EwsTasks } from './ews/people.ts';
import { watch } from './ews/watch.ts';

export { discoverEwsUrl } from './ews/autodiscover.ts';

export interface EwsOptions { url: string; username: string; password: string; email: string; /** `email` is a mailbox the user may open, not the user's own. */ shared?: boolean; allowInsecureTls?: boolean }

export function createEwsProvider(opts: EwsOptions, tuning: Partial<Tuning> = {}): Provider {
  const client = new EwsClient({
    url: opts.url, username: opts.username, password: opts.password, email: opts.email, shared: opts.shared, insecureTls: opts.allowInsecureTls,
  }, { ...DEFAULT_TUNING, ...tuning });
  const folders = new EwsFolders(client);
  const mail = new EwsMail(client);
  return {
    capabilities: { calendar: true, contacts: !opts.shared, tasks: !opts.shared, autoReply: !opts.shared, categories: true },
    test: () => folders.test(),
    close: async () => client.http.close(),
    watch: (onChange, onState) => watch(client, onChange, onState),

    listFolders: () => folders.list(),
    createFolder: (parent, name) => folders.create(parent, name),
    renameFolder: (id, name) => folders.rename(id, name),
    deleteFolder: (id) => folders.remove(id),

    sync: (folder, ctx) => mail.sync(folder, ctx),
    search: (folder, terms, known, limit) => mail.search(folder, terms, known, limit),
    setFlags: (_folder, ids, flags) => mail.setFlags(ids, flags),
    setCategories: (_folder, id, categories) => mail.setCategories(id, categories),
    move: (_folder, ids, target) => mail.move(ids, target),
    remove: (_folder, ids) => mail.remove(ids),
    source: (_folder, message) => mail.source(message),
    getAttachment: (_folder, message, attachment) => mail.getAttachment(message, attachment),
    send: (message) => mail.send(message),
    saveDraft: (folder, message, previous) => mail.saveDraft(folder, message, previous),

    calendar: new EwsCalendar(client),
    ...(!opts.shared && { autoReply: new EwsAutoReply(client), contacts: new EwsContacts(client), tasks: new EwsTasks(client) }),
  };
}
