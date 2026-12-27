// Contacts and tasks in their default folders.
import type { ContactInput, TaskInput } from '../../../shared/types.ts';
import type { RemoteContact, RemoteTask } from '../types.ts';
import { EwsError, isTransient } from './errors.ts';
import { cleanText } from './html.ts';
import { nearestDate } from './timezones.ts';
import { el, find, textAt, type Xml, type XmlNode } from './xml.ts';
import {
  chunks, deleteField, field, getItem, idOf, itemId, itemOf, itemShape, parseDate, setField, wellKnown, type EwsClient, type Shape,
} from './client.ts';

type ContactFields = Omit<ContactInput, 'accountId'>;
type TaskFields = Omit<TaskInput, 'accountId' | 'messageId'>;

const PAGE = 500;
const GET_CHUNK = 100;

/** Loads all items of a default folder; a corrupt one is left out. */
async function loadAll(client: EwsClient, folder: string, shape: Shape): Promise<XmlNode[]> {
  const ids: string[] = [];
  for (let offset = 0; ;) {
    const root = find(await client.one(el('m:FindItem', { Traversal: 'Shallow' },
      itemShape(),
      el('m:IndexedPageItemView', { MaxEntriesReturned: PAGE, Offset: offset, BasePoint: 'Beginning' }),
      el('m:ParentFolderIds', null, wellKnown(folder))), { idempotent: true }), 'RootFolder');
    const page = find(root, 'Items')?.children ?? [];
    ids.push(...page.map(idOf));
    if (!page.length || root?.attrs.IncludesLastItemInRange !== 'false') break;
    offset = Number(root.attrs.IndexedPagingOffset) || offset + page.length;
  }
  const items: XmlNode[] = [];
  for (const part of chunks([...new Set(ids)], GET_CHUNK)) {
    for (const m of await client.call(getItem(part.map((id) => itemId(id)), shape), { idempotent: true })) {
      if (m.error && isTransient(m.error)) throw m.error;
      const item = itemOf(m.node);
      if (!m.error && item) items.push(item);
    }
  }
  return items;
}

async function load(client: EwsClient, id: string, shape: Shape): Promise<XmlNode> {
  const item = itemOf(await client.one(getItem([itemId(id)], shape), { idempotent: true }));
  if (!item) throw new EwsError('ErrorItemNotFound');
  return item;
}

async function update(client: EwsClient, id: string, updates: Xml[]): Promise<void> {
  if (!updates.length) return;
  await client.one(el('m:UpdateItem', { ConflictResolution: 'AlwaysOverwrite', MessageDisposition: 'SaveOnly' },
    el('m:ItemChanges', null, el('t:ItemChange', null, itemId(id), el('t:Updates', null, updates)))), { idempotent: true });
}

const textBody = (text: string): Xml => el('t:Body', { BodyType: 'Text' }, text);

// --- contacts ---

const SMTP_OF_EMAIL1 = el('t:ExtendedFieldURI', { DistinguishedPropertySetId: 'Address', PropertyId: 0x8084, PropertyType: 'String' });
const CONTACT_SHAPE: Shape = {
  body: 'Text',
  props: [...[
    'item:Body', 'contacts:FileAs', 'contacts:DisplayName', 'contacts:CompanyName', 'contacts:EmailAddresses', 'contacts:PhysicalAddresses', 'contacts:PhoneNumbers',
    'contacts:JobTitle',
  ].map(field), SMTP_OF_EMAIL1],
};
const PHONES = ['BusinessPhone', 'MobilePhone', 'PrimaryPhone', 'HomePhone', 'BusinessPhone2', 'CompanyMainPhone', 'OtherTelephone'];
const ADDRESSES = ['Business', 'Home', 'Other'];
const ADDRESS_PARTS = ['Street', 'City', 'State', 'CountryOrRegion', 'PostalCode'] as const;
type PostalAddress = Partial<Record<(typeof ADDRESS_PARTS)[number], string>>;

const entries = (item: XmlNode, list: string) => new Map((find(item, list)?.children ?? []).map((e) => [e.attrs.Key ?? '', e]));

/** Street / postal code and city / state / country, one per line. */
const formatAddress = (a: PostalAddress): string => (
  [a.Street, [a.PostalCode, a.City].filter(Boolean).join(' '), a.State, a.CountryOrRegion].filter(Boolean).join('\n'));

/** Counterpart of formatAddress. Without a recognizable postal code everything stays in the street field, where nothing gets lost. */
function parseAddress(text: string): PostalAddress {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^(?:[A-Z]{1,3}-)?\d{4,5} \S/.test(l));
  const after = lines.slice(at + 1);
  if (at < 0 || after.length > 2) return { Street: lines.join('\n') };
  const [PostalCode, ...city] = lines[at]!.split(' ');
  return { Street: lines.slice(0, at).join('\n'), PostalCode, City: city.join(' '), State: after.length === 2 ? after[0] : '', CountryOrRegion: after.at(-1) ?? '' };
}

/** The chosen entries and where they are stored, so an update hits the same place. */
function readContact(item: XmlNode): { contact: RemoteContact; phoneKey: string; addressKey: string } {
  const emails = entries(item, 'EmailAddresses'), phones = entries(item, 'PhoneNumbers'), addresses = entries(item, 'PhysicalAddresses');
  const listed = emails.get('EmailAddress1')?.text ?? '';
  // Contacts copied from the address book hold an internal X.500 name; the SMTP address then sits in another property.
  const smtp = textAt(item.children.find((c) => c.name === 'ExtendedProperty'), 'Value');
  const email = listed.includes('@') ? listed.replace(/^smtp:/i, '') : smtp.includes('@') ? smtp : '';
  const phoneKey = PHONES.find((k) => phones.get(k)?.text) ?? 'BusinessPhone';
  const addressOf = (key: string) => formatAddress(Object.fromEntries(ADDRESS_PARTS.map((p) => [p, textAt(addresses.get(key), p)])));
  const addressKey = ADDRESSES.find(addressOf) ?? 'Business';
  return {
    phoneKey, addressKey,
    contact: {
      remoteId: idOf(item),
      name: textAt(item, 'DisplayName') || textAt(item, 'FileAs') || textAt(item, 'CompanyName') || email,
      email, phone: phones.get(phoneKey)?.text ?? '', company: textAt(item, 'CompanyName'), jobTitle: textAt(item, 'JobTitle'),
      address: addressOf(addressKey), notes: cleanText(textAt(item, 'Body')),
    },
  };
}

function splitName(name: string): { given: string; surname: string; fileAs: string } {
  const comma = /^([^,]+),\s*(.+)$/.exec(name.trim());
  const words = name.trim().split(/\s+/);
  const surname = comma ? comma[1]!.trim() : words.length > 1 ? words.at(-1)! : '';
  const given = comma ? comma[2]!.trim() : words.length > 1 ? words.slice(0, -1).join(' ') : words[0] ?? '';
  return { given, surname, fileAs: surname && given ? `${surname}, ${given}` : surname || given };
}

const entry = (key: string, value: string | Xml[]): Xml => el('t:Entry', { Key: key }, value);

export class EwsContacts {
  readonly #client: EwsClient;
  constructor(client: EwsClient) { this.#client = client; }

  async list(): Promise<RemoteContact[]> {
    return (await loadAll(this.#client, 'contacts', CONTACT_SHAPE)).filter((i) => i.name === 'Contact').map((i) => readContact(i).contact);
  }

  async create(c: ContactFields): Promise<string> {
    const name = splitName(c.name);
    const address = parseAddress(c.address);
    const optional = (element: string, value: string) => (value ? el(`t:${element}`, null, value) : null);
    return idOf(itemOf(await this.#client.one(el('m:CreateItem', { MessageDisposition: 'SaveOnly' },
      el('m:SavedItemFolderId', null, wellKnown('contacts')),
      el('m:Items', null, el('t:Contact', null,
        c.notes ? textBody(c.notes) : null,
        optional('FileAs', name.fileAs || c.company || c.email),
        optional('DisplayName', c.name),
        optional('GivenName', name.given),
        optional('CompanyName', c.company),
        c.email ? el('t:EmailAddresses', null, entry('EmailAddress1', c.email)) : null,
        c.address.trim() ? el('t:PhysicalAddresses', null, entry('Business', ADDRESS_PARTS.flatMap((p) => optional(p, address[p] ?? '') ?? []))) : null,
        c.phone ? el('t:PhoneNumbers', null, entry('BusinessPhone', c.phone)) : null,
        optional('JobTitle', c.jobTitle),
        optional('Surname', name.surname)))), { idempotent: false })));
  }

  async update(id: string, c: ContactFields): Promise<void> {
    // Written field by field and only where changed, so data the app does not show survives.
    const { contact: old, phoneKey, addressKey } = readContact(await load(this.#client, id, CONTACT_SHAPE));
    const updates: Xml[] = [];
    const put = (uri: Xml, value: string, wrap: (text: string) => Xml) => {
      updates.push(value ? setField(uri, 'Contact', wrap(value)) : deleteField(uri));
    };
    const indexed = (uri: string, index: string) => el('t:IndexedFieldURI', { FieldURI: uri, FieldIndex: index });

    if (c.name !== old.name) {
      const name = splitName(c.name);
      put(field('contacts:FileAs'), name.fileAs, (v) => el('t:FileAs', null, v));
      put(field('contacts:DisplayName'), c.name, (v) => el('t:DisplayName', null, v));
      put(field('contacts:GivenName'), name.given, (v) => el('t:GivenName', null, v));
      put(field('contacts:Surname'), name.surname, (v) => el('t:Surname', null, v));
    }
    if (c.company !== old.company) put(field('contacts:CompanyName'), c.company, (v) => el('t:CompanyName', null, v));
    if (c.jobTitle !== old.jobTitle) put(field('contacts:JobTitle'), c.jobTitle, (v) => el('t:JobTitle', null, v));
    if (cleanText(c.notes) !== old.notes) put(field('item:Body'), c.notes, textBody);
    if (c.email !== old.email) {
      put(indexed('contacts:EmailAddress', 'EmailAddress1'), c.email, (v) => el('t:EmailAddresses', null, entry('EmailAddress1', v)));
    }
    if (c.phone !== old.phone) put(indexed('contacts:PhoneNumber', phoneKey), c.phone, (v) => el('t:PhoneNumbers', null, entry(phoneKey, v)));
    if (c.address.trim() !== old.address.trim()) {
      const address = parseAddress(c.address);
      for (const part of ADDRESS_PARTS) {
        put(indexed(`contacts:PhysicalAddress:${part}`, addressKey), address[part] ?? '',
          (v) => el('t:PhysicalAddresses', null, entry(addressKey, [el(`t:${part}`, null, v)])));
      }
    }
    await update(this.#client, id, updates);
  }

  async remove(id: string): Promise<void> {
    await removeItem(this.#client, id);
  }
}

async function removeItem(client: EwsClient, id: string): Promise<void> {
  const [m] = await client.call(el('m:DeleteItem', { DeleteType: 'MoveToDeletedItems', AffectedTaskOccurrences: 'AllOccurrences' },
    el('m:ItemIds', null, itemId(id))), { idempotent: true });
  if (m!.error && m!.error.code !== 'ErrorItemNotFound') throw m!.error;
}

// --- tasks ---

const TASK_SHAPE: Shape = {
  body: 'Text', props: ['item:Subject', 'item:Body', 'item:Importance', 'task:DueDate', 'task:Status'].map(field),
};
const IMPORTANCE = { high: 'High', normal: 'Normal', low: 'Low' } as const;

function readTask(item: XmlNode): RemoteTask {
  const due = textAt(item, 'DueDate');
  const importance = textAt(item, 'Importance');
  return {
    remoteId: idOf(item), title: textAt(item, 'Subject'), notes: cleanText(textAt(item, 'Body')),
    // A due date is a date, but arrives as midnight of whatever zone the server had in mind.
    due: due ? new Date(nearestDate(parseDate(due))).toISOString().slice(0, 10) : null,
    priority: importance === 'High' ? 'high' : importance === 'Low' ? 'low' : 'normal',
    done: textAt(item, 'Status') === 'Completed',
  };
}
const dueDate = (due: string): Xml => el('t:DueDate', null, `${due.slice(0, 10)}T00:00:00Z`);

export class EwsTasks {
  readonly #client: EwsClient;
  constructor(client: EwsClient) { this.#client = client; }

  async list(): Promise<RemoteTask[]> {
    return (await loadAll(this.#client, 'tasks', TASK_SHAPE)).filter((i) => i.name === 'Task').map(readTask);
  }

  async create(t: TaskFields): Promise<string> {
    return idOf(itemOf(await this.#client.one(el('m:CreateItem', { MessageDisposition: 'SaveOnly' },
      el('m:SavedItemFolderId', null, wellKnown('tasks')),
      el('m:Items', null, el('t:Task', null,
        el('t:Subject', null, t.title),
        t.notes ? textBody(t.notes) : null,
        el('t:Importance', null, IMPORTANCE[t.priority]),
        t.due ? dueDate(t.due) : null,
        el('t:Status', null, t.done ? 'Completed' : 'NotStarted')))), { idempotent: false })));
  }

  async update(id: string, t: TaskFields): Promise<void> {
    const old = readTask(await load(this.#client, id, TASK_SHAPE));
    const updates: Xml[] = [];
    const set = (uri: string, value: Xml) => updates.push(setField(field(uri), 'Task', value));
    if (t.title !== old.title) set('item:Subject', el('t:Subject', null, t.title));
    if (cleanText(t.notes) !== old.notes) set('item:Body', textBody(t.notes));
    if (t.priority !== old.priority) set('item:Importance', el('t:Importance', null, IMPORTANCE[t.priority]));
    if (t.due !== old.due) {
      if (t.due) set('task:DueDate', dueDate(t.due));
      else updates.push(deleteField(field('task:DueDate')));
    }
    if (t.done !== old.done) set('task:Status', el('t:Status', null, t.done ? 'Completed' : 'NotStarted'));
    await update(this.#client, id, updates);
  }

  async remove(id: string): Promise<void> {
    await removeItem(this.#client, id);
  }
}
