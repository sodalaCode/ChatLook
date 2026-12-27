// Contacts, tasks (Microsoft To Do) and out-of-office replies.
import { t } from '../../../shared/i18n.ts';
import type { ContactInput, TaskInput } from '../../../shared/types.ts';
import type { Provider, RemoteTask } from '../types.ts';
import { GraphError, query, seg, type GraphClient } from './client.ts';
import { htmlToText, textToHtml } from './text.ts';
import { toIana, wallToEpoch } from './zones.ts';

type Contact = Omit<ContactInput, 'accountId'>;
type Task = Omit<TaskInput, 'accountId' | 'messageId'>;

const ignoreGone = (error: unknown) => { if (!(error instanceof GraphError) || error.status !== 404) throw error; };

// ---------- contacts ----------

interface PhysicalAddress { street?: string | null; postalCode?: string | null; city?: string | null; state?: string | null; countryOrRegion?: string | null }
interface GraphContact {
  id: string; displayName?: string | null; givenName?: string | null; surname?: string | null; companyName?: string | null; jobTitle?: string | null;
  emailAddresses?: { name?: string | null; address?: string | null }[]; personalNotes?: string | null;
  businessPhones?: string[]; homePhones?: string[]; mobilePhone?: string | null;
  businessAddress?: PhysicalAddress; homeAddress?: PhysicalAddress; otherAddress?: PhysicalAddress;
}
const CONTACT_FIELDS = 'id,displayName,givenName,surname,companyName,jobTitle,emailAddresses,personalNotes,businessPhones,homePhones,mobilePhone,'
  + 'businessAddress,homeAddress,otherAddress';
const contactPath = (id: string) => `/me/contacts/${seg(id)}`;

const formatAddress = (a: PhysicalAddress | undefined) =>
  [a?.street?.replace(/\r\n?/g, '\n'), [a?.postalCode, a?.city].filter(Boolean).join(' '), a?.state, a?.countryOrRegion].filter(Boolean).join('\n');

/** "Street / postcode city / country"; whatever does not fit stays readable in the street. */
function parseAddress(text: string): PhysicalAddress {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l, i) => i > 0 && /^(?:[A-Z]{1,3}-)?\d{4,5}\s+\D/.test(l));
  if (at < 0 || lines.length > at + 2) return { street: lines.join('\n'), postalCode: '', city: '', state: '', countryOrRegion: '' };
  const [, postalCode = '', city = ''] = /^(\S+)\s+(.+)$/.exec(lines[at]!) ?? [];
  return { street: lines.slice(0, at).join('\n'), postalCode, city, state: '', countryOrRegion: lines[at + 1] ?? '' };
}

/** The contact fields shown here are the first filled one of several; edits go back to where the value came from. */
const phoneField = (c: GraphContact) => (c.businessPhones?.[0] ? 'businessPhones' : c.mobilePhone ? 'mobilePhone' : c.homePhones?.[0] ? 'homePhones' : 'mobilePhone');
const addressField = (c: GraphContact) => (['businessAddress', 'homeAddress', 'otherAddress'] as const).find((f) => formatAddress(c[f])) ?? 'businessAddress';

function toContact(c: GraphContact): Contact {
  const phone = c[phoneField(c)];
  return {
    name: c.displayName ?? [c.givenName, c.surname].filter(Boolean).join(' '), email: c.emailAddresses?.[0]?.address ?? '',
    phone: (Array.isArray(phone) ? phone[0] : phone) ?? '', company: c.companyName ?? '', jobTitle: c.jobTitle ?? '',
    address: formatAddress(c[addressField(c)]), notes: c.personalNotes ?? '',
  };
}

function fromContact(next: Contact, current: GraphContact | null): Record<string, unknown> {
  const before: Contact = current ? toContact(current) : { name: '', email: '', phone: '', company: '', jobTitle: '', address: '', notes: '' };
  const base = current ?? { id: '' };
  const json: Record<string, unknown> = {};
  if (next.name !== before.name) {
    const words = next.name.trim().split(/\s+/);
    Object.assign(json, { displayName: next.name, givenName: words.slice(0, -1).join(' ') || words[0] || '', surname: words.length > 1 ? words.at(-1) : '' });
  }
  if (next.email !== before.email) {
    json.emailAddresses = [...(next.email ? [{ address: next.email, name: next.name || next.email }] : []), ...(base.emailAddresses?.slice(1) ?? [])];
  }
  if (next.phone !== before.phone) {
    const field = phoneField(base);
    json[field] = field === 'mobilePhone' ? next.phone : [...(next.phone ? [next.phone] : []), ...(base[field]?.slice(1) ?? [])];
  }
  if (next.company !== before.company) json.companyName = next.company;
  if (next.jobTitle !== before.jobTitle) json.jobTitle = next.jobTitle;
  if (next.address !== before.address) json[addressField(base)] = parseAddress(next.address);
  if (next.notes !== before.notes) json.personalNotes = next.notes;
  return json;
}

export function createContacts(client: GraphClient): NonNullable<Provider['contacts']> {
  return {
    async list() {
      const items = await client.all<GraphContact>(`/me/contacts${query({ $select: CONTACT_FIELDS, $top: 200 })}`);
      return items.map((c) => ({ remoteId: c.id, ...toContact(c) }));
    },
    create: async (c) => (await client.send('POST', '/me/contacts', { json: fromContact(c, null) })).id,
    async update(remoteId, c) {
      const current = await client.get<GraphContact>(`${contactPath(remoteId)}${query({ $select: CONTACT_FIELDS })}`);
      const json = fromContact(c, current);
      if (Object.keys(json).length) await client.send('PATCH', contactPath(remoteId), { json });
    },
    remove: (remoteId) => client.send('DELETE', contactPath(remoteId)).catch(ignoreGone),
  };
}

// ---------- tasks ----------

interface GraphTask {
  id: string; title?: string | null; body?: { contentType: string; content: string }; importance?: string; status?: string;
  dueDateTime?: { dateTime: string; timeZone: string } | null;
}
const DAY = 86_400_000;

/** To Do stores a day as midnight in the zone of the app that set it, so the nearest midnight is the day meant. */
const dueDate = (due: GraphTask['dueDateTime']) =>
  (due ? new Date(Math.round(wallToEpoch(due.dateTime.slice(0, 19), toIana(due.timeZone)) / DAY) * DAY).toISOString().slice(0, 10) : null);

function toTask(t: GraphTask): RemoteTask {
  return {
    remoteId: t.id, title: t.title ?? '', due: dueDate(t.dueDateTime), done: t.status === 'completed',
    notes: t.body?.contentType?.toLowerCase() === 'html' ? htmlToText(t.body.content) : (t.body?.content ?? '').trim(),
    priority: t.importance === 'high' || t.importance === 'low' ? t.importance : 'normal',
  };
}

function fromTask(next: Task, current: GraphTask | null): Record<string, unknown> {
  const before = current && toTask(current);
  const json: Record<string, unknown> = {};
  if (next.title !== before?.title) json.title = next.title;
  if (next.notes !== (before?.notes ?? '')) json.body = { contentType: 'text', content: next.notes };
  if (next.priority !== (before?.priority ?? 'normal')) json.importance = next.priority;
  if (next.due !== (before?.due ?? null)) json.dueDateTime = next.due && { dateTime: `${next.due}T00:00:00`, timeZone: 'UTC' };
  // "inProgress" or "deferred" set elsewhere survives unless the check mark changes.
  if (next.done !== (before?.done ?? false)) json.status = next.done ? 'completed' : 'notStarted';
  return json;
}

export function createTasks(client: GraphClient): NonNullable<Provider['tasks']> {
  let listId: Promise<string> | null = null;
  const tasksPath = async () => {
    listId ??= client.all('/me/todo/lists').then((lists) => {
      const list = lists.find((l) => l.wellknownListName === 'defaultList');
      if (!list) throw new Error(t('There is no task list in this account.'));
      return list.id as string;
    });
    try { return `/me/todo/lists/${seg(await listId)}/tasks`; } catch (error) { listId = null; throw error; }
  };
  return {
    list: async () => (await client.all<GraphTask>(`${await tasksPath()}?$top=100`)).map(toTask),
    create: async (t) => (await client.send('POST', await tasksPath(), { json: fromTask(t, null) })).id,
    async update(remoteId, t) {
      const path = `${await tasksPath()}/${seg(remoteId)}`;
      const json = fromTask(t, await client.get<GraphTask>(path));
      if (Object.keys(json).length) await client.send('PATCH', path, { json });
    },
    remove: async (remoteId) => client.send('DELETE', `${await tasksPath()}/${seg(remoteId)}`).catch(ignoreGone),
  };
}

// ---------- out of office ----------

interface AutoReplySetting {
  status: string; internalReplyMessage?: string | null; externalReplyMessage?: string | null;
  scheduledStartDateTime?: { dateTime: string; timeZone: string }; scheduledEndDateTime?: { dateTime: string; timeZone: string };
}
const FAR_FUTURE = 10 * 365 * DAY;

export function createAutoReply(client: GraphClient): NonNullable<Provider['autoReply']> {
  const load = () => client.get<AutoReplySetting>('/me/mailboxSettings/automaticRepliesSetting');
  const textOf = (s: AutoReplySetting) => htmlToText(s.internalReplyMessage || s.externalReplyMessage || '');
  const epoch = (t: AutoReplySetting['scheduledStartDateTime']) => (t ? wallToEpoch(t.dateTime.slice(0, 19), toIana(t.timeZone)) : null);
  const utc = (ms: number) => ({ dateTime: new Date(ms).toISOString().slice(0, 19), timeZone: 'UTC' });
  return {
    async get() {
      const s = await load();
      const scheduled = s.status.toLowerCase() === 'scheduled';
      return {
        enabled: s.status.toLowerCase() !== 'disabled', text: textOf(s),
        from: scheduled ? epoch(s.scheduledStartDateTime) : null, until: scheduled ? epoch(s.scheduledEndDateTime) : null,
      };
    },
    async set(value) {
      const scheduled = value.enabled && (value.from !== null || value.until !== null);
      const setting: Record<string, unknown> = { status: !value.enabled ? 'disabled' : scheduled ? 'scheduled' : 'alwaysEnabled' };
      if (scheduled) {
        const from = value.from ?? Date.now();
        setting.scheduledStartDateTime = utc(from);
        setting.scheduledEndDateTime = utc(value.until ?? from + FAR_FUTURE);
      }
      // Leave formatting made in Outlook alone if the wording is unchanged. Who outside gets a reply stays as configured there.
      if (value.text.trim() !== textOf(await load())) {
        setting.internalReplyMessage = setting.externalReplyMessage = value.text.trim() ? textToHtml(value.text) : '';
      }
      await client.send('PATCH', '/me/mailboxSettings', { json: { automaticRepliesSetting: setting } });
    },
  };
}
