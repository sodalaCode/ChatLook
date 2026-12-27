// Types shared between server and web UI. This file is the API contract.

import type { Language } from './i18n.ts';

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
}

export interface Account {
  id: number;
  kind: AccountKind;
  auth: AuthKind;
  email: string;
  name: string;
  signature: string; // HTML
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
  parentId: number | null; unread: number; total: number;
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
  /** Number of messages in the conversation, within the listed scope. */
  threadCount: number; threadUnread: number;
  ai: Pick<AiInfo, 'status' | 'priority' | 'summary' | 'topic' | 'confidence'> | null;
}

export interface InviteInfo {
  method: string; uid: string; title: string; start: number; end: number; allDay: boolean;
  location: string; organizer: Address | null; recurring: boolean; myStatus: AttendeeStatus | null;
}

/** Something the user can add with one click. Until then it has no effect. */
export type Suggestion = { id: number; messageId: number } & (
  | { kind: 'event'; title: string; start: string; end: string | null; location: string } // wall clock; a day only: all-day
  | { kind: 'task'; title: string; due: string | null }
  | { kind: 'contact'; name: string; email: string; phone: string; company: string; jobTitle: string; address: string }
  | { kind: 'folder'; folderId: number; path: string });

/** An open matter from a message the user sent. */
export interface FollowUp { id: number; kind: 'waiting' | 'promise'; text: string; person: string; subject: string; sentAt: number; due: number | null; messageId: number | null }

export interface MessageFull extends Omit<MessageSummary, 'threadCount' | 'threadUnread' | 'ai'> {
  cc: Address[]; bcc: Address[]; replyTo: Address[]; folderRole: FolderRole; folderName: string;
  html: string | null; text: string; hasRemoteImages: boolean;
  attachments: AttachmentInfo[]; invite: InviteInfo | null; ai: AiInfo | null; suggestions: Suggestion[];
  /** Signs that the sender may not be who they seem to be. */
  warnings: string[];
  /** How to leave the mailing list: with one click, by a mail that ChatLook sends, or on a web page. */
  unsubscribe: { kind: 'click' | 'mail' | 'web'; target: string } | null;
  /** sealed: the text is only readable after decrypting or unpacking. */
  smime: 'signed' | 'sealed' | null;
}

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
export interface ChatTurn { id: number; chatId: number; question: string; answer: string; refs: MailRef[]; model: string | null; createdAt: number }
export interface ChatInfo { id: number; title: string; updatedAt: number }

export interface Brief { text: string; refs: MailRef[]; createdAt: number }
export interface Today {
  events: CalendarOccurrence[]; important: MessageSummary[]; drafts: MessageSummary[]; followUps: FollowUp[]; tasks: Task[];
  suggestions: (Suggestion & { from: string; subject: string })[]; brief: Brief | null;
}

export interface OutboxItem {
  id: number; sendAt: number; status: 'queued' | 'sending' | 'failed' | 'uncertain';
  error: string | null; subject: string; to: Address[];
}

export type AttendeeStatus = 'accepted' | 'tentative' | 'declined' | 'needs-action';
export interface Attendee { name: string; address: string; status: AttendeeStatus }

export interface Calendar { id: number; accountId: number | null; name: string; color: string; writable: boolean; main: boolean; visible: boolean }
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
}
export type EventScope = 'occurrence' | 'series';

export interface ContactInput {
  accountId: number | null;
  name: string; email: string; phone: string; company: string; jobTitle: string; address: string; notes: string;
}
export interface Contact extends ContactInput { id: number }

export interface TaskInput {
  accountId: number | null;
  title: string; notes: string; due: string | null; // YYYY-MM-DD
  priority: 'high' | 'normal' | 'low'; done: boolean; messageId: number | null;
}
export interface Task extends TaskInput { id: number; createdAt: number }

export interface AutoReply {
  enabled: boolean; from: number | null; until: number | null; text: string;
}

export interface RuleCondition {
  field: 'from' | 'to' | 'subject' | 'body' | 'attachment'; value: string;
}
export interface RuleAction {
  type: 'move' | 'category' | 'markRead' | 'flag' | 'delete' | 'noAi'; value: string;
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
  aiLearnedStyle: string;          // how the user writes, taken from their sent mail
  aiCheckSending: boolean;         // let the AI read every mail once more before it goes out
  aiExcluded: string[];            // addresses or @domains never sent to the AI provider
  aiCalendarContext: boolean;      // share busy times (no titles)
  aiAttachments: boolean;          // hand over the text of attachments
  aiSuggestions: boolean;          // look for appointments, tasks and contacts in new mail
  aiFollowUps: boolean;            // read sent mail for open questions and promises
  aiDailyLimit: number;
  smimeSign: boolean;              // sign whenever there is a certificate for the sender
  undoSeconds: number;
  syncDays: number;
  loadRemoteImages: boolean;
  theme: 'system' | 'light' | 'dark';
  language: 'system' | Language;
  microsoftClientId: string; microsoftTenant: string;
  googleClientId: string; hasGoogleClientSecret: boolean;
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
  counts: { flagged: number; snoozed: number; aiReady: number; outbox: number; drafts: number };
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
