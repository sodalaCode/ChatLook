// Types shared between server and web UI. This file is the API contract.

import type { Language } from './i18n.ts';
import type { MailFont } from './mailfont.ts';

export type AccountKind = 'imap' | 'graph' | 'ews' | 'demo';
export type AuthKind = 'password' | 'microsoft' | 'google' | 'none';
export type FolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'outbox' | null;

export interface Address { name: string; address: string }

/** What a provider can do on the server side. Everything else is emulated locally. */
export interface Capabilities {
  calendar: boolean;
  contacts: boolean;
  tasks: boolean;
  /** Out-of-office replies are sent by the server, even while the app is closed. */
  autoReply: boolean;
  /** Categories roam with the mailbox. */
  categories: boolean;
  /** Mail from files can be put into its folders. */
  importMail?: boolean;
}

export interface Account {
  id: number;
  kind: AccountKind;
  auth: AuthKind;
  email: string;
  name: string;
  signature: string; // HTML
  /** Further signatures to choose from. */
  signatures: { name: string; html: string }[];
  /** Name of the one for answers; '' for none, null for the same as in new mail. */
  replySignature: string | null;
  imapHost: string; imapPort: number; imapSecure: boolean;
  smtpHost: string; smtpPort: number; smtpSecure: boolean;
  ewsUrl: string;
  username: string;
  /** A mailbox of someone else, opened with the user's own sign-in (`username`). */
  shared: boolean;
  /** Further addresses that belong to this mailbox and may be used as the sender. */
  aliases: Address[];
  /** Calendar and address book next to an IMAP mailbox. */
  dav: DavConfig | null; davError: string | null;
  state: 'connecting' | 'online' | 'offline' | 'auth-error';
  error: string | null;
  capabilities: Capabilities;
}

export interface DavConfig { calendarUrl: string; contactsUrl: string; username: string }

/** Suggested connection settings for an address. */
export interface AccountDefaults {
  email: string; kind: AccountKind; auth: AuthKind; label: string; hint: string; guessed?: boolean; username?: string;
  imapHost: string; imapPort: number; imapSecure: boolean; smtpHost: string; smtpPort: number; smtpSecure: boolean;
}

export interface Folder {
  id: number; accountId: number; name: string; path: string; role: FolderRole;
  parentId: number | null; unread: number; total: number; favorite: boolean;
}

export interface Category { id: number; name: string; color: string }

export interface AttachmentInfo {
  id: number; filename: string; contentType: string; size: number; inline: boolean;
}

export type AiStatus =
  | 'queued' | 'triaging' | 'drafting'
  | 'ready'        // draft available
  | 'not-needed'   // triaged, no reply expected
  | 'skipped'      // never sent to the AI provider (excluded sender, bulk mail, limit reached)
  | 'discarded' | 'error';

export interface McpToolInfo { name: string; description: string; readOnly: boolean }

export interface KnowledgeDoc { id: number; name: string; bytes: number; chunks: number; addedAt: number }

export interface AiSource { kind: 'local' | 'mcp'; title: string; snippet: string; score: number | null }

/** Where the AI would put a message; the user decides. */
export interface Placed { ref: MailRef; folderId: number | null; archive: boolean; categoryId: number | null; why: string }
/** What the AI collected from several messages. */
export interface MailTable { columns: string[]; rows: { ref: MailRef; cells: string[] }[]; left: number }
export interface AiInfo {
  status: AiStatus;
  priority: 'high' | 'normal' | 'low' | null;
  topic: string | null;
  summary: string | null;
  reason: string | null;
  draft: string | null; // plain text
  confidence: 'high' | 'medium' | 'low' | null;
  openQuestions: string[];
  sources: AiSource[];
  model: string | null;
  error: string | null;
  isExample: boolean;
  updatedAt: number;
}

export interface MessageSummary {
  id: number; accountId: number; folderId: number; threadId: string;
  from: Address; to: Address[]; subject: string; date: number; snippet: string;
  seen: boolean; flagged: boolean; answered: boolean; hasAttachments: boolean;
  importance: 'high' | 'normal' | 'low';
  categoryIds: number[]; snoozedUntil: number | null;
  /** Stays at the top of its list. */
  pinned: boolean;
  /** Day by which a flagged message should be dealt with. */
  flagDue: string | null;
  /** Number of messages in the conversation, within the listed scope. */
  threadCount: number; threadUnread: number;
  /** The messages this line stands for: those of the conversation that are part of the list and in the same folder. */
  threadIds?: number[];
  ai: Pick<AiInfo, 'status' | 'priority' | 'summary' | 'topic' | 'confidence'> | null;
}

export interface InviteInfo {
  method: string; uid: string; title: string; start: number; end: number; allDay: boolean;
  location: string; organizer: Address | null; recurring: boolean; myStatus: AttendeeStatus | null;
  /** Address of the online meeting, if there is one. */
  join: string | null;
}

/** Something the user can add with one click. Until then it has no effect. */
export type Suggestion = { id: number; messageId: number } & (
  | { kind: 'event'; title: string; start: string; end: string | null; location: string } // wall clock; a day only: all-day
  | { kind: 'task'; title: string; due: string | null }
  | { kind: 'contact'; name: string; email: string; phone: string; company: string; jobTitle: string; address: string }
  | { kind: 'folder'; folderId: number; path: string });

/** An open matter from a message the user sent. */
export interface FollowUp { id: number; kind: 'waiting' | 'promise'; text: string; person: string; subject: string; sentAt: number; due: number | null; messageId: number | null }

export interface MessageFull extends Omit<MessageSummary, 'threadCount' | 'threadIds' | 'threadUnread' | 'ai'> {
  cc: Address[]; bcc: Address[]; replyTo: Address[]; folderRole: FolderRole; folderName: string;
  html: string | null; text: string; hasRemoteImages: boolean;
  attachments: AttachmentInfo[]; invite: InviteInfo | null; ai: AiInfo | null; suggestions: Suggestion[];
  /** Signs that the sender may not be who they seem to be. */
  warnings: string[];
  /** How to leave the mailing list: with one click, by a mail that ChatLook sends, or on a web page. */
  unsubscribe: { kind: 'click' | 'mail' | 'web'; target: string } | null;
  /** sealed: the text is only readable after decrypting or unpacking. */
  smime: 'signed' | 'sealed' | null;
  /** New messages of this conversation go straight to the trash. */
  /** An answer to it waits in the outbox. */
  answering: { id: number; sendAt: number } | null;
  ignored: boolean;
  /** Which lists the sender is on. */
  senderLists: SenderList[];
}

/** blocked: straight to junk. images: remote images are loaded. focused, other: where their mail is shown in the inbox. */
export type SenderList = 'blocked' | 'images' | 'focused' | 'other';
/** A message that is attached to another one. */
export interface AttachedMail { from: Address; to: Address[]; cc: Address[]; subject: string; date: number; html: boolean; text: string; attachments: { index: number; filename: string; size: number }[] }
export interface SenderCount { from: Address; count: number; unread: number; latest: number; messageId: number }
export interface SenderEntry { address: string; list: SenderList }

/** Several steps on one click. Whatever writes a message only opens the editor. */
export interface QuickAction {
  type: 'read' | 'unread' | 'flag' | 'archive' | 'delete' | 'move' | 'category' | 'task' | 'reply' | 'replyAll' | 'forward' | 'aiReply'; value: string;
}
export interface QuickStep { id: number; name: string; actions: QuickAction[] }
/** A search that is kept like a folder. */
export interface SavedSearch { id: number; name: string; query: string }
/** An attachment, wherever in the mailbox it is. */
export interface FileEntry { id: number; filename: string; contentType: string; size: number; messageId: number; from: Address; subject: string; date: number }

/** Something the AI has written down about a message, a file, a person or an event. */
export interface AiNote { kind: NoteKind; text: string; refs: MailRef[]; createdAt: number; /** Something was added since. */ outdated: boolean }
export type NoteKind = 'conversation' | 'translation' | 'file' | 'person' | 'meeting' | 'digest';

/** What S/MIME says about a mail; checked when it is opened. */
export interface SmimeInfo {
  encrypted: boolean;
  signature: { state: 'valid' | 'unknown' | 'other' | 'changed'; name: string; email: string; issuer: string; reason: string } | null;
  /** Exactly what was signed or encrypted; for encrypted mail it is never stored. */
  content: { text: string; html: boolean; hasRemoteImages: boolean; attachments: { index: number; filename: string; contentType: string; size: number }[] };
}
export interface CertificateInfo { id: number; own: boolean; name: string; emails: string[]; issuer: string; until: number; trusted: boolean; encrypts: boolean }

/** A piece of text for messages that are written again and again. */
export interface Template { id: number; name: string; html: string }

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

export interface OutgoingAttachment { filename: string; contentType: string; contentBase64: string }

export interface ComposePayload {
  accountId: number;
  /** One of the further addresses of the account; otherwise its main address. */
  from?: string | null;
  mode: ComposeMode;
  to: Address[]; cc: Address[]; bcc: Address[];
  subject: string;
  html: string;                 // user-written body incl. signature, without the quote
  relatedMessageId: number | null;
  includeQuote: boolean;
  /** Everyone gets a message of their own; “{name}” in it is their name. */
  separately?: boolean;
  /** Attachment ids of the related message to carry over when forwarding. */
  forwardAttachmentIds: number[];
  attachments: OutgoingAttachment[];
  importance: 'high' | 'normal' | 'low';
  requestReadReceipt: boolean;
  /** Remind the user if nobody has answered after this many days. */
  remindDays?: number | null;
  /** S/MIME */
  sign?: boolean; encrypt?: boolean;
}

export interface LocalDraft { id: number; updatedAt: number; payload: ComposePayload }

/** A mail the AI refers to in an answer. */
export interface MailRef { id: number; from: string; subject: string; date: number; gone?: boolean }
/** One question to the mailbox and its answer. The text marks its sources as [M12]. */
/** What the AI has prepared because the user asked for it. A click opens it as a filled-in form or in the editor; nothing is stored or sent by itself. */
export type Proposal =
  | { kind: 'event'; title: string; start: string; end: string; allDay: boolean; location: string; attendees: Address[] }
  | { kind: 'task'; title: string; due: string | null; notes: string }
  | { kind: 'mail'; to: Address[]; subject: string; text: string; /** The message it answers. */ replyTo: MailRef | null };
export interface ChatTurn { id: number; chatId: number; question: string; answer: string; refs: MailRef[]; proposals: Proposal[]; model: string | null; createdAt: number }
export interface ChatInfo { id: number; title: string; updatedAt: number }

export interface Brief { text: string; refs: MailRef[]; createdAt: number }
export interface Today {
  events: CalendarOccurrence[]; important: MessageSummary[]; drafts: MessageSummary[]; followUps: FollowUp[]; tasks: Task[];
  suggestions: (Suggestion & { from: string; subject: string })[]; brief: Brief | null;
  /** Flagged messages that are due. */
  flagged: MessageSummary[];
}
/** A proposal for the day. Nothing is in the calendar until the user puts it there. */
export interface DayPlan { day: string; blocks: { title: string; start: string; end: string; why: string; taskId: number | null; messageId: number | null }[]; note: string }

/** What a sentence such as “lunch with Anna on Friday at noon” means. */
export type Understood =
  | { kind: 'event'; title: string; start: string; end: string; allDay: boolean; location: string; rrule: string | null; attendees: Address[] }
  | { kind: 'task'; title: string; due: string | null; notes: string; priority: 'high' | 'normal' | 'low' };
/** Advice on a message before it is sent. */
export interface Advice { verdict: string; hints: { quote: string; better: string; why: string }[] }

export interface OutboxItem {
  id: number; sendAt: number; status: 'queued' | 'sending' | 'failed' | 'uncertain';
  error: string | null; subject: string; to: Address[];
}

export type AttendeeStatus = 'accepted' | 'tentative' | 'declined' | 'needs-action';
export interface Attendee { name: string; address: string; status: AttendeeStatus }

export interface Calendar {
  id: number; accountId: number | null; name: string; color: string; writable: boolean; main: boolean; visible: boolean;
  /** Subscribed from the internet: read again regularly, never written. */
  url: string | null; error: string | null;
}
/** Whether people have time, and when all of them do. `busy: null`: not known. */
export interface Availability { people: { address: string; busy: boolean | null }[]; slots: { start: number; end: number }[] }

/** One concrete occurrence, ready to be placed on the calendar grid. */
export interface CalendarOccurrence {
  key: string; eventId: number; accountId: number | null; calendarId: number | null;
  title: string; location: string; description: string;
  start: number; end: number; // epoch ms; all-day: UTC midnights, end exclusive
  allDay: boolean; recurring: boolean; rrule: string | null; tz: string;
  reminderMinutes: number | null; showAs: 'busy' | 'free' | 'tentative' | 'oof';
  organizer: Address | null; attendees: Attendee[]; isOrganizer: boolean; myStatus: AttendeeStatus | null;
  categoryId: number | null;
  /** Set for a birthday, which comes from the contacts. */
  contactId: number | null;
}

export interface EventInput {
  accountId: number | null; // null: local calendar
  /** Without it: the main calendar of the account. */
  calendarId?: number | null;
  title: string; location: string; description: string;
  /** Wall clock in `tz`: "2026-12-27T10:00". All-day: "2026-12-27", end exclusive. */
  start: string; end: string; tz: string; allDay: boolean;
  /** RFC 5545 RRULE value without the "RRULE:" prefix. */
  rrule: string | null;
  reminderMinutes: number | null;
  showAs: 'busy' | 'free' | 'tentative' | 'oof';
  attendees: Address[];
  /** Only kept on this computer. */
  categoryId?: number | null;
}
export type EventScope = 'occurrence' | 'series';

export interface ContactInput {
  accountId: number | null;
  name: string; email: string; phone: string; company: string; jobTitle: string; address: string; notes: string;
  /** YYYY-MM-DD, or --MM-DD without a year. Accounts with a server of Microsoft keep it on this computer only. */
  birthday?: string;
}
export interface Contact extends ContactInput { id: number }

export interface ContactGroup { id: number; name: string; members: Address[] }

export interface TaskStep { text: string; done: boolean }
export type TaskRepeat = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly';
export interface TaskInput {
  accountId: number | null;
  title: string; notes: string; due: string | null; // YYYY-MM-DD
  priority: 'high' | 'normal' | 'low'; done: boolean; messageId: number | null;
  /** These three are only kept on this computer. */
  steps?: TaskStep[]; repeat?: TaskRepeat | null; remindAt?: number | null;
}
export interface Task extends TaskInput { id: number; createdAt: number }

export interface AutoReply {
  enabled: boolean; from: number | null; until: number | null; text: string;
}

export interface RuleCondition {
  /** topic: the AI decides whether the message is about the value. bulk: newsletters and automatic mail. cc: the user is only in copy. */
  field: 'from' | 'to' | 'subject' | 'body' | 'attachment' | 'topic' | 'bulk' | 'important' | 'cc'; value: string;
  /** The rule applies if this is not the case. */
  not?: boolean;
}
export interface RuleAction {
  type: 'move' | 'category' | 'markRead' | 'flag' | 'archive' | 'delete' | 'noAi'; value: string;
}
export interface Rule {
  id: number; name: string; enabled: boolean; match: 'all' | 'any';
  conditions: RuleCondition[]; actions: RuleAction[]; stop: boolean;
}

export interface McpServer {
  id: string; label: string; url: string; enabled: boolean; hasToken: boolean;
  /** Only these tools can be called. Empty: none. */
  allowedTools: string[];
}

/** Both are used through the user's own sign-in, never through API keys. */
export type AiProvider = 'chatgpt' | 'claude';

export interface AiConnection {
  provider: AiProvider;
  /** missing: Claude Code is not installed on this computer. */
  state: 'connected' | 'disconnected' | 'connecting' | 'missing';
  account: string | null;
  plan: string | null;
  error: string | null;
  models: { id: string; name: string }[];
}

/** A tool of a connector the user has linked in claude.ai. */
export interface ConnectorTool { name: string; connector: string; tool: string }

export const ACCENTS = ['plum', 'blue', 'teal', 'green', 'graphite'] as const;
export type Accent = (typeof ACCENTS)[number];
export interface Settings {
  aiEnabled: boolean;
  aiAuto: boolean;                 // draft on arrival; otherwise only on click
  aiProvider: AiProvider;
  chatgptModel: string;            // '': first model the plan offers
  claudeModel: string;
  claudeTriageModel: string;
  /** Full tool names of claude.ai connectors that may be called while drafting. */
  claudeTools: string[];
  mcpServers: McpServer[];
  aiAboutMe: string;               // role, company …
  aiStyle: string;                 // tone and rules
  aiImportant: string;             // what counts as important, in the user's own words
  aiLearnedStyle: string;          // how the user writes, taken from their sent mail
  aiCheckSending: boolean;         // let the AI read every mail once more before it goes out
  aiExcluded: string[];            // addresses or @domains never sent to the AI provider
  aiCalendarContext: boolean;      // share busy times (no titles)
  aiAttachments: boolean;          // hand over the text of attachments
  aiBriefAt: string;               // HH:MM at which the overview of the day is written by itself; '': only on request
  aiSuggestions: boolean;          // look for appointments, tasks and contacts in new mail
  aiFollowUps: boolean;            // read sent mail for open questions and promises
  aiDailyLimit: number;
  smimeSign: boolean;              // sign whenever there is a certificate for the sender
  undoSeconds: number;
  syncDays: number;
  loadRemoteImages: boolean;
  theme: 'system' | 'light' | 'dark';
  /** How the text of new messages looks to others. */
  mailFont: MailFont; mailSize: number;
  accent: Accent;
  readingPane: 'right' | 'bottom' | 'off'; // where a message opens; off: in place of the list
  compactList: boolean;            // one or two lines per message
  language: 'system' | Language;
  microsoftClientId: string; microsoftTenant: string;
  googleClientId: string; hasGoogleClientSecret: boolean;
  markRead: 'now' | 'delay' | 'never'; // when an opened message counts as read
  afterMove: 'next' | 'list'; // what follows when the open message is deleted or moved
  defaultAccount: number | null; // sender of new messages; null: the first account
  conversations: boolean;          // one line per conversation instead of one per message
  focusedInbox: boolean;           // split the inbox into what matters and the rest
  showBirthdays: boolean;
  secondZone: string;              // second time zone in the calendar; '': none
  notifyMail: 'all' | 'focused' | 'none';
  quietFrom: string; quietUntil: string; // no notifications about mail in between, “HH:MM”; '': always
  updateCheck: boolean;            // ask GitHub once a day for a newer release
  hasGithubToken: boolean;         // only needed while the repository is private
}

export interface UpdateStatus {
  state: 'unknown' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing';
  version: string | null; url: string | null; checkedAt: number | null;
  progress: number;                // percent
  error: string | null;
  needsKey: boolean;               // GitHub shows no releases without (another) key
  manual: string | null;           // why ChatLook cannot install the update itself
}

export interface Bootstrap {
  accounts: Account[]; folders: Folder[]; categories: Category[]; calendars: Calendar[]; settings: Settings;
  counts: { flagged: number; snoozed: number; aiReady: number; outbox: number; drafts: number; other: number };
  quickSteps: QuickStep[]; searches: SavedSearch[]; groups: ContactGroup[];
  demo: boolean; version: string;
  /** What 'system' stands for is up to the server, so that both sides speak the same language. */
  language: Language; locale: string;
}

export type ServerEvent =
  | { type: 'mail' } | { type: 'accounts' } | { type: 'outbox' } | { type: 'calendar' }
  | { type: 'contacts' } | { type: 'tasks' } | { type: 'settings' } | { type: 'update' }
  | { type: 'followups' } | { type: 'ai'; messageId: number }
  | { type: 'notify'; kind: 'mail' | 'reminder' | 'snooze' | 'error' | 'ai'; title: string; body: string; messageId?: number };

/** What the desktop program offers the page as `window.desktop`; missing in the browser. */
export interface Desktop {
  /** Opens the program menu at this position in the page. On the Mac it is at the top of the screen instead. */
  menu: ((x: number, y: number) => void) | null;
}
