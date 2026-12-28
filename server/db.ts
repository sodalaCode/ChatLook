import { chmodSync, closeSync, openSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { t } from '../shared/i18n.ts';
export const MIGRATIONS = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, auth TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
    signature TEXT NOT NULL DEFAULT '', config TEXT NOT NULL DEFAULT '{}', secret TEXT, auto_reply TEXT
  );
  CREATE TABLE folders (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE,
    remote_id TEXT NOT NULL, parent_remote_id TEXT, name TEXT NOT NULL, path TEXT NOT NULL, role TEXT,
    sync_state TEXT, synced_at INTEGER, UNIQUE (account_id, remote_id)
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE,
    folder_id INTEGER NOT NULL REFERENCES folders ON DELETE CASCADE, remote_id TEXT NOT NULL,
    message_id TEXT NOT NULL, in_reply_to TEXT NOT NULL, refs TEXT NOT NULL, thread_id TEXT NOT NULL,
    from_name TEXT NOT NULL, from_addr TEXT NOT NULL, to_json TEXT NOT NULL, cc_json TEXT NOT NULL,
    bcc_json TEXT NOT NULL, reply_to_json TEXT NOT NULL, subject TEXT NOT NULL, date INTEGER NOT NULL,
    snippet TEXT NOT NULL, text TEXT NOT NULL, html TEXT, seen INTEGER NOT NULL, flagged INTEGER NOT NULL,
    answered INTEGER NOT NULL, importance TEXT NOT NULL, has_attachments INTEGER NOT NULL,
    ics TEXT, headers TEXT NOT NULL, snoozed_until INTEGER, invite_status TEXT,
    UNIQUE (folder_id, remote_id)
  );
  CREATE INDEX messages_thread ON messages (account_id, thread_id);
  CREATE INDEX messages_folder ON messages (folder_id, date DESC);
  CREATE INDEX messages_msgid ON messages (account_id, message_id);
  CREATE INDEX messages_from ON messages (from_addr);
  CREATE TABLE attachments (
    id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages ON DELETE CASCADE,
    remote_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, inline INTEGER NOT NULL
  );
  CREATE INDEX attachments_message ON attachments (message_id);
  CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, color TEXT NOT NULL);
  CREATE TABLE message_categories (
    message_id INTEGER NOT NULL REFERENCES messages ON DELETE CASCADE,
    category_id INTEGER NOT NULL REFERENCES categories ON DELETE CASCADE, PRIMARY KEY (message_id, category_id)
  ) WITHOUT ROWID;
  CREATE VIRTUAL TABLE messages_fts USING fts5 (
    subject, sender, recipients, body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.id;
  END;
  CREATE TABLE ai (
    message_id INTEGER PRIMARY KEY REFERENCES messages ON DELETE CASCADE, status TEXT NOT NULL,
    priority TEXT, topic TEXT, summary TEXT, reason TEXT, draft TEXT, confidence TEXT,
    open_questions TEXT NOT NULL DEFAULT '[]', sources TEXT NOT NULL DEFAULT '[]', model TEXT, error TEXT,
    instruction TEXT, forced INTEGER NOT NULL DEFAULT 0, is_example INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
    tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
  );
  CREATE INDEX ai_queue ON ai (status, next_at);
  CREATE TABLE ai_usage (day TEXT PRIMARY KEY, drafts INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE,
    payload TEXT NOT NULL, extra TEXT NOT NULL DEFAULT '{}', send_at INTEGER NOT NULL, status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, error TEXT
  );
  CREATE TABLE drafts (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE,
    payload TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY, account_id INTEGER REFERENCES accounts ON DELETE CASCADE, remote_id TEXT, series_remote_id TEXT,
    uid TEXT NOT NULL, title TEXT NOT NULL, location TEXT NOT NULL, description TEXT NOT NULL,
    start_local TEXT NOT NULL, end_local TEXT NOT NULL, tz TEXT NOT NULL, all_day INTEGER NOT NULL,
    start_utc INTEGER NOT NULL, end_utc INTEGER NOT NULL, rrule TEXT, exdates TEXT NOT NULL DEFAULT '[]',
    reminder_minutes INTEGER, show_as TEXT NOT NULL, organizer TEXT, attendees TEXT NOT NULL DEFAULT '[]',
    is_organizer INTEGER NOT NULL, my_status TEXT, sequence INTEGER NOT NULL DEFAULT 0, invite_account_id INTEGER
  );
  CREATE INDEX events_time ON events (start_utc, end_utc);
  CREATE INDEX events_uid ON events (uid);
  CREATE TABLE reminders_shown (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE contacts (
    id INTEGER PRIMARY KEY, account_id INTEGER REFERENCES accounts ON DELETE CASCADE, remote_id TEXT,
    name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, company TEXT NOT NULL, job_title TEXT NOT NULL,
    address TEXT NOT NULL, notes TEXT NOT NULL
  );
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY, account_id INTEGER REFERENCES accounts ON DELETE CASCADE, remote_id TEXT,
    title TEXT NOT NULL, notes TEXT NOT NULL, due TEXT, priority TEXT NOT NULL, done INTEGER NOT NULL,
    message_id INTEGER REFERENCES messages ON DELETE SET NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE rules (
    id INTEGER PRIMARY KEY, position INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, match TEXT NOT NULL,
    conditions TEXT NOT NULL, actions TEXT NOT NULL, stop INTEGER NOT NULL
  );
  CREATE TABLE auto_replied (
    account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE, address TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (account_id, address)
  );
  CREATE TABLE docs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, bytes INTEGER NOT NULL, added_at INTEGER NOT NULL);
  CREATE TABLE chunks (id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES docs ON DELETE CASCADE, seq INTEGER NOT NULL, text TEXT NOT NULL);
  CREATE INDEX chunks_doc ON chunks (doc_id);
  CREATE VIRTUAL TABLE chunks_fts USING fts5 (name, text, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER chunks_fts_delete AFTER DELETE ON chunks BEGIN DELETE FROM chunks_fts WHERE rowid = old.id; END;
  `,
  // 0.2: attachments and the whole mailbox for the AI, drafts on the server
  `
  ALTER TABLE messages ADD COLUMN no_ai INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE attachment_texts (attachment_id INTEGER PRIMARY KEY REFERENCES attachments ON DELETE CASCADE, text TEXT NOT NULL, error TEXT);
  ALTER TABLE drafts ADD COLUMN message_id TEXT;
  ALTER TABLE drafts ADD COLUMN remote_id TEXT;
  ALTER TABLE drafts ADD COLUMN pushed_at INTEGER;
  ALTER TABLE drafts ADD COLUMN remote_hash TEXT;
  CREATE TABLE chat_turns (
    id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL,
    refs TEXT NOT NULL DEFAULT '[]', model TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX chat_turns_chat ON chat_turns (chat_id, id);
  `,
  // 0.3: suggestions, follow-ups, the day at a glance, several calendars, templates, S/MIME
  `
  CREATE TABLE suggestions (
    id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL REFERENCES messages ON DELETE CASCADE, kind TEXT NOT NULL,
    data TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL
  );
  CREATE INDEX suggestions_message ON suggestions (message_id);
  CREATE TABLE followups (
    id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE, rfc_id TEXT NOT NULL, kind TEXT NOT NULL,
    text TEXT NOT NULL, person TEXT NOT NULL, subject TEXT NOT NULL, sent_at INTEGER NOT NULL, due INTEGER,
    state TEXT NOT NULL DEFAULT 'open', reminded INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX followups_state ON followups (state, due);
  CREATE TABLE calendars (
    id INTEGER PRIMARY KEY, account_id INTEGER REFERENCES accounts ON DELETE CASCADE, remote_id TEXT, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '',
    writable INTEGER NOT NULL DEFAULT 1, main INTEGER NOT NULL DEFAULT 0, visible INTEGER NOT NULL DEFAULT 1, sync_state TEXT, UNIQUE (account_id, remote_id)
  );
  INSERT INTO calendars (id, name, main) VALUES (1, '', 1);
  ALTER TABLE events ADD COLUMN calendar_id INTEGER REFERENCES calendars ON DELETE CASCADE;
  UPDATE events SET calendar_id = 1 WHERE account_id IS NULL;
  CREATE INDEX events_calendar ON events (calendar_id);
  CREATE TABLE dav_objects (
    calendar_id INTEGER NOT NULL REFERENCES calendars ON DELETE CASCADE, href TEXT NOT NULL, uid TEXT NOT NULL, etag TEXT NOT NULL, ics TEXT NOT NULL,
    PRIMARY KEY (calendar_id, href)
  );
  CREATE TABLE templates (id INTEGER PRIMARY KEY, name TEXT NOT NULL, html TEXT NOT NULL);
  CREATE TABLE identities (id INTEGER PRIMARY KEY, pem TEXT NOT NULL, chain TEXT NOT NULL, secret TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE);
  CREATE TABLE certificates (id INTEGER PRIMARY KEY, pem TEXT NOT NULL, trusted INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL UNIQUE);
  ALTER TABLE ai ADD COLUMN warning TEXT;
  CREATE TABLE briefs (day TEXT PRIMARY KEY, text TEXT NOT NULL, refs TEXT NOT NULL, created_at INTEGER NOT NULL);
  `,
  // The addresses a certificate was trusted for, separated by spaces; empty means all it contains
  `ALTER TABLE certificates ADD COLUMN addresses TEXT NOT NULL DEFAULT '';`,
  // 0.3: focused inbox, quick steps, search folders, senders, calendar subscriptions, groups, notes of the AI
  `
  ALTER TABLE messages ADD COLUMN bulk INTEGER;
  ALTER TABLE messages ADD COLUMN flag_due TEXT;
  ALTER TABLE messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE folders ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE senders (address TEXT NOT NULL COLLATE NOCASE, list TEXT NOT NULL, PRIMARY KEY (address, list)) WITHOUT ROWID;
  CREATE TABLE ignored_threads (account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE, thread_id TEXT NOT NULL, PRIMARY KEY (account_id, thread_id)) WITHOUT ROWID;
  CREATE TABLE ignored_mails (account_id INTEGER NOT NULL REFERENCES accounts ON DELETE CASCADE, message_id TEXT NOT NULL, thread_id TEXT NOT NULL, PRIMARY KEY (account_id, message_id)) WITHOUT ROWID;
  CREATE TABLE quick_steps (id INTEGER PRIMARY KEY, name TEXT NOT NULL, actions TEXT NOT NULL);
  CREATE TABLE searches (id INTEGER PRIMARY KEY, name TEXT NOT NULL, query TEXT NOT NULL);
  CREATE TABLE topic_hits (message_id INTEGER NOT NULL REFERENCES messages ON DELETE CASCADE, topic TEXT NOT NULL, hit INTEGER NOT NULL, PRIMARY KEY (message_id, topic)) WITHOUT ROWID;
  CREATE TABLE ai_notes (about TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '[]', stamp TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (about, kind));
  CREATE TRIGGER ai_notes_message AFTER DELETE ON messages BEGIN DELETE FROM ai_notes WHERE about = 'm' || old.id; END;
  CREATE TRIGGER ai_notes_file AFTER DELETE ON attachments BEGIN DELETE FROM ai_notes WHERE about = 'a' || old.id; END;
  ALTER TABLE calendars ADD COLUMN url TEXT;
  ALTER TABLE calendars ADD COLUMN fetched_at INTEGER;
  ALTER TABLE calendars ADD COLUMN error TEXT;
  CREATE TABLE event_categories (uid TEXT PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories ON DELETE CASCADE) WITHOUT ROWID;
  ALTER TABLE contacts ADD COLUMN birthday TEXT NOT NULL DEFAULT '';
  ALTER TABLE chat_turns ADD COLUMN proposals TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE contact_groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL, members TEXT NOT NULL);
  ALTER TABLE tasks ADD COLUMN steps TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE tasks ADD COLUMN repeat TEXT;
  ALTER TABLE tasks ADD COLUMN remind_at INTEGER;
  ALTER TABLE tasks ADD COLUMN reminded INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN repeat_day INTEGER;
  `,
];

/** The message an outgoing one answers. Read from the index, because attachments make the payload many megabytes large. */
export const ANSWERS = `(CASE WHEN json_extract(payload, '$.mode') NOT IN ('new', 'forward') THEN json_extract(payload, '$.relatedMessageId') END)`;

/**
 * Checked at every start, so new ones need no migration; one that changes needs a new name. Mail rows are large, and whatever has to read them all blocks
 * the program: lists, counters and the search for a conversation must get by with an index.
 */
const INDEXES = `
  -- SQLite gives the highest number out again after its row is gone. A draft that answers such a mail would then quote another one.
  CREATE TABLE IF NOT EXISTS used_ids (kind TEXT PRIMARY KEY, id INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS used_messages AFTER DELETE ON messages BEGIN INSERT INTO used_ids VALUES ('messages', old.id) ON CONFLICT (kind) DO UPDATE SET id = MAX(id, excluded.id); END;
  CREATE TRIGGER IF NOT EXISTS used_attachments AFTER DELETE ON attachments BEGIN INSERT INTO used_ids VALUES ('attachments', old.id) ON CONFLICT (kind) DO UPDATE SET id = MAX(id, excluded.id); END;
  CREATE INDEX IF NOT EXISTS messages_lines ON messages (folder_id, date DESC, account_id, thread_id, snoozed_until, seen, flagged, has_attachments, bulk, from_addr, pinned, answered, importance);
  DROP INDEX IF EXISTS messages_list;
  DROP INDEX IF EXISTS messages_folder;
  CREATE INDEX IF NOT EXISTS messages_reply ON messages (account_id, in_reply_to) WHERE in_reply_to <> '';
  CREATE INDEX IF NOT EXISTS messages_snoozed ON messages (snoozed_until) WHERE snoozed_until IS NOT NULL;
  CREATE INDEX IF NOT EXISTS messages_flagged ON messages (folder_id) WHERE flagged = 1;
  CREATE INDEX IF NOT EXISTS messages_unsorted ON messages (id) WHERE bulk IS NULL;
  CREATE INDEX IF NOT EXISTS outbox_due ON outbox (status, send_at);
  CREATE INDEX IF NOT EXISTS outbox_items ON outbox (send_at, status, error, json_extract(payload, '$.subject'), json_extract(payload, '$.to'));
  CREATE INDEX IF NOT EXISTS outbox_answers ON outbox (${ANSWERS}, account_id, status, send_at);
  CREATE INDEX IF NOT EXISTS tasks_message ON tasks (message_id) WHERE message_id IS NOT NULL;
`;

export type Row = Record<string, any>;

/** Thin convenience layer over node:sqlite. */
export class Db {
  readonly raw: DatabaseSync;
  #cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  #depth = 0;

  constructor(file: string) {
    if (file !== ':memory:') {
      // All mail is in here, and the folder may be one that other users of the computer can open.
      closeSync(openSync(file, 'a', 0o600));
      for (const f of [file, `${file}-wal`, `${file}-shm`]) { try { chmodSync(f, 0o600); } catch { /* not there, or a file system without permissions */ } }
    }
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA recursive_triggers = ON;');
    try { this.#update(); }
    catch (e) { this.close(); throw e; }
  }

  /** All or nothing: if a step fails, the version of ChatLook that was here before can still open the file. */
  #update() {
    const { user_version } = this.get('PRAGMA user_version')!;
    if (user_version > MIGRATIONS.length) throw new Error(t('The database comes from a newer version of ChatLook.'));
    if (user_version === MIGRATIONS.length) return this.raw.exec(INDEXES);
    this.tx(() => {
      for (const step of MIGRATIONS.slice(user_version)) this.raw.exec(step);
      this.raw.exec(INDEXES);
      this.raw.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  }

  #stmt(sql: string) {
    let s = this.#cache.get(sql);
    if (!s) {
      // Lists of different lengths make different statements, so the oldest have to go at some point.
      if (this.#cache.size >= 400) this.#cache.delete(this.#cache.keys().next().value!);
      this.#cache.set(sql, (s = this.raw.prepare(sql)));
    }
    return s;
  }
  all(sql: string, ...args: SQLInputValue[]): Row[] { return this.#stmt(sql).all(...args) as Row[]; }
  get(sql: string, ...args: SQLInputValue[]): Row | undefined { return this.#stmt(sql).get(...args) as Row | undefined; }
  run(sql: string, ...args: SQLInputValue[]): { changes: number; id: number } {
    const r = this.#stmt(sql).run(...args);
    return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
  }

  /** Synchronous transaction; nested calls join the outer one. */
  tx<T>(fn: () => T): T {
    if (this.#depth) return fn();
    this.#depth++;
    this.raw.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.raw.exec('COMMIT'); return r; }
    catch (e) { try { this.raw.exec('ROLLBACK'); } catch { /* with a full disk, SQLite has done it already */ } throw e; }
    finally { this.#depth--; }
  }
  close() { this.#cache.clear(); this.raw.close(); }
}

/** "?,?,?" for IN clauses. */
export const marks = (list: unknown[]) => list.map(() => '?').join(',') || 'NULL';
