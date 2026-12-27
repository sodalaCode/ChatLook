// The one interface every mailbox backend implements. The sync engine, outbox,
// rules and AI pipeline only ever talk to this, so IMAP, Exchange (EWS) and
// Microsoft 365 (Graph) behave the same everywhere above this line.
import type { X509Certificate } from 'node:crypto';
import type { Identity } from '../mail/smime.ts';
import type { CalDav } from './dav.ts';
import type {
  Address, Attendee, AttendeeStatus, AutoReply, Capabilities, ContactInput, EventInput, EventScope, FolderRole, TaskInput,
} from '../../shared/types.ts';

export interface RemoteFolder {
  remoteId: string;
  parentRemoteId: string | null;
  name: string;
  /** Human readable path, "/"-separated. */
  path: string;
  role: FolderRole;
}

export interface RemoteAttachment {
  /** Provider specific handle, passed back to getAttachment. */
  remoteId: string;
  filename: string; contentType: string; size: number; inline: boolean;
}

export interface RemoteMessage {
  remoteId: string;
  /** RFC 5322 ids including angle brackets. */
  messageId: string; inReplyTo: string; references: string[];
  from: Address; to: Address[]; cc: Address[]; bcc: Address[]; replyTo: Address[];
  subject: string; date: number;
  /** Unsanitized HTML with cid: images already inlined as data: URIs. null if plain text only. */
  html: string | null;
  text: string;
  seen: boolean; flagged: boolean; answered: boolean; isDraft: boolean;
  importance: 'high' | 'normal' | 'low';
  /** Category names; undefined if the backend has none. */
  categories?: string[];
  attachments: RemoteAttachment[];
  /** Raw text/calendar part of an invitation, if any. */
  ics: string | null;
  /** Lower-cased header names. Must contain, when present: list-unsubscribe, list-id, precedence, auto-submitted, x-auto-response-suppress, return-path, list-unsubscribe-post, authentication-results (the topmost). */
  headers: Record<string, string>;
}

export interface FlagUpdate {
  remoteId: string; seen: boolean; flagged: boolean; answered?: boolean; categories?: string[];
}

/** An increment of a folder sync. Batches are applied and persisted one by one. */
export interface SyncBatch {
  /** Forget everything known about this folder first (e.g. UIDVALIDITY changed, delta token expired). */
  reset?: boolean;
  upserts?: RemoteMessage[];
  flags?: FlagUpdate[];
  deletes?: string[];
  /** Persist this opaque state after applying the batch. Must be safe to resume from. */
  syncState?: string;
}

export interface SyncContext {
  syncState: string | null;
  /** Ignore mail older than this on the first sync. */
  since: number;
  /** remoteIds currently stored locally for this folder. */
  known: () => Set<string>;
}

/** A search in the language of the search field, taken apart. All parts have to apply. */
export interface SearchTerms {
  words: { field: 'from' | 'to' | 'subject' | 'body' | null; text: string; exact: boolean }[];
  attachments?: boolean; seen?: boolean; flagged?: boolean; before?: number; after?: number;
  /** Only known on this computer; servers search without them. */
  folder?: string; category?: string; larger?: number;
}

export interface OutgoingMail {
  from: Address; to: Address[]; cc: Address[]; bcc: Address[]; replyTo?: Address[];
  subject: string; html: string; text: string;
  messageId: string; inReplyTo: string; references: string[];
  importance: 'high' | 'normal' | 'low';
  requestReadReceipt: boolean;
  attachments: { filename: string; contentType: string; content: Buffer; cid?: string }[];
  /** iMIP part for invitations and their answers. */
  ics?: { method: 'REQUEST' | 'REPLY' | 'CANCEL'; content: string };
  /** Signs and encrypts the finished mail. */
  smime?: { sign?: Identity; encrypt?: X509Certificate[] };
  /** Extra headers, e.g. Auto-Submitted. */
  headers?: Record<string, string>;
}

export interface RemoteEvent {
  remoteId: string;
  /** Set for occurrences of a series. */
  seriesRemoteId: string | null;
  uid: string; title: string; location: string; description: string; // description: plain text
  start: number; end: number; allDay: boolean; // all-day: UTC midnights, end exclusive
  tz: string; rrule: string | null;
  reminderMinutes: number | null; showAs: 'busy' | 'free' | 'tentative' | 'oof';
  organizer: Address | null; attendees: Attendee[]; isOrganizer: boolean; myStatus: AttendeeStatus | null;
}
export interface RemoteCalendar { remoteId: string; name: string; /** "#rrggbb" or empty. */ color: string; writable: boolean; primary: boolean }
export interface Busy { start: number; end: number }
export interface RemoteContact extends Omit<ContactInput, 'accountId'> { remoteId: string }
export interface RemoteTask extends Omit<TaskInput, 'accountId' | 'messageId'> { remoteId: string }

export interface Provider {
  readonly capabilities: Capabilities;

  /** Verifies connectivity and credentials. Throws AuthError or a readable Error. */
  test(): Promise<void>;
  close(): Promise<void>;

  /** Calls back (debouncing is done by the caller) when something changed. Must reconnect by itself. Returns a stop function. */
  watch(onChange: () => void, onState: (error: Error | null) => void): () => void;

  listFolders(): Promise<RemoteFolder[]>;
  createFolder(parentRemoteId: string | null, name: string): Promise<void>;
  renameFolder(remoteId: string, name: string): Promise<void>;
  deleteFolder(remoteId: string): Promise<void>;

  /** Yields newest mail first on the initial sync. */
  sync(folderRemoteId: string, ctx: SyncContext): AsyncGenerator<SyncBatch>;

  /** Searches one folder on the server, newest first, and returns only mail that is not in `known`. */
  search?(folderRemoteId: string, terms: SearchTerms, known: Set<string>, limit: number): Promise<RemoteMessage[]>;

  setFlags(folderRemoteId: string, ids: string[], flags: { seen?: boolean; flagged?: boolean; answered?: boolean }): Promise<void>;
  setCategories?(folderRemoteId: string, id: string, categories: string[]): Promise<void>;
  /** Returns old id -> new id; null when the new id is unknown and the target folder has to be re-synced. */
  move(folderRemoteId: string, ids: string[], targetRemoteId: string): Promise<Map<string, string | null>>;
  /** Permanent deletion. Moving to trash is done with move(). */
  remove(folderRemoteId: string, ids: string[]): Promise<void>;
  /** The whole mail as it was sent, for checking signatures and decrypting. */
  source(folderRemoteId: string, messageRemoteId: string): Promise<Buffer>;
  getAttachment(folderRemoteId: string, messageRemoteId: string, attachmentRemoteId: string): Promise<Buffer>;

  /**
   * Sends and stores a copy in the sent folder.
   * Throw NotSentError if it is certain that nothing left the machine; any other
   * error is treated as "maybe sent" and is never retried automatically.
   */
  send(mail: OutgoingMail): Promise<void>;
  /** Stores a draft on the server, replacing `previousRemoteId`. Returns the new remote id, or null if unknown. */
  /** Puts a message from a file into a folder, as read. */
  importMail?(folderRemoteId: string, raw: Buffer, date: number): Promise<void>;
  saveDraft(draftsFolderRemoteId: string, mail: OutgoingMail, previousRemoteId: string | null): Promise<string | null>;

  autoReply?: { get(): Promise<AutoReply>; set(value: AutoReply): Promise<void> };

  calendar?: {
    calendars(): Promise<RemoteCalendar[]>;
    /** All occurrences in the window, series expanded. Without `calendarId` this and the following mean the primary calendar. */
    list(from: number, to: number, calendarId?: string): Promise<RemoteEvent[]>;
    /** Server sends the invitations to attendees. */
    create(event: EventInput, calendarId?: string): Promise<void>;
    update(remoteId: string, event: EventInput, scope: EventScope, calendarId?: string): Promise<void>;
    remove(remoteId: string, scope: EventScope, calendarId?: string): Promise<void>;
    /** When these people are taken; null for whom the server does not know it. */
    freeBusy(addresses: string[], from: number, to: number): Promise<(Busy[] | null)[]>;
    /** Answers the invitation contained in a mail and informs the organizer. */
    respond(inviteMessageRemoteId: string, status: 'accepted' | 'tentative' | 'declined', comment: string): Promise<void>;
  };
  /** A calendar that ChatLook manages itself and stores on a CalDAV server. */
  caldav?: CalDav;
  contacts?: {
    list(): Promise<RemoteContact[]>;
    create(c: Omit<ContactInput, 'accountId'>): Promise<string>;
    update(remoteId: string, c: Omit<ContactInput, 'accountId'>): Promise<void>;
    remove(remoteId: string): Promise<void>;
  };
  tasks?: {
    list(): Promise<RemoteTask[]>;
    create(t: Omit<TaskInput, 'accountId' | 'messageId'>): Promise<string>;
    update(remoteId: string, t: Omit<TaskInput, 'accountId' | 'messageId'>): Promise<void>;
    remove(remoteId: string): Promise<void>;
  };
}

/** Credentials are wrong or expired: stop retrying until the user acts. */
export class AuthError extends Error { override name = 'AuthError'; }
/** Sending failed for sure; safe to retry. `permanent`: retrying is pointless (e.g. recipient rejected). */
export class NotSentError extends Error {
  override name = 'NotSentError';
  permanent: boolean;
  constructor(message: string, permanent = false) { super(message); this.permanent = permanent; }
}
