import assert from 'node:assert/strict';
import test from 'node:test';
import { Db } from '../server/db.ts';
import { MailStore } from '../server/mail/store.ts';
import type { RemoteMessage } from '../server/providers/types.ts';

function box() {
  const db = new Db(':memory:'), store = new MailStore(db);
  db.run(`INSERT INTO accounts (kind, auth, email) VALUES ('imap', 'password', 'me@example.org')`);
  const folder = db.run(`INSERT INTO folders (account_id, remote_id, name, path, role) VALUES (1, 'INBOX', 'INBOX', 'INBOX', 'inbox')`).id;
  return { db, store, folder };
}
const mail = (id: string, more: Partial<RemoteMessage> = {}): RemoteMessage => ({
  remoteId: id, messageId: `<${id}@x>`, inReplyTo: '', references: [], from: { name: 'A', address: 'a@example.org' }, to: [], cc: [], bcc: [], replyTo: [], subject: id,
  date: 1_000_000 + Number(id), text: 'text', html: null, seen: false, flagged: false, answered: false, isDraft: false, importance: 'normal', attachments: [], ics: null, headers: {}, ...more,
});

test('Conversations, lists and counters do not read whole mails', () => {
  const { db, store, folder } = box(), plans: string[] = [];
  const all = db.all.bind(db), get = db.get.bind(db);
  const note = (sql: string, args: never[]) => { if (/\bFROM\b/.test(sql)) plans.push(...(db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail)); };
  db.all = (sql, ...args) => { note(sql, args as never[]); return all(sql, ...args); };
  db.get = (sql, ...args) => { note(sql, args as never[]); return get(sql, ...args); };
  store.upsert(1, folder, mail('1'));
  store.upsert(1, folder, mail('2', { inReplyTo: '<1@x>', references: ['<1@x>'] }));
  store.folders(); store.counts(); store.list({ folderId: folder });
  const bad = plans.filter((p) => /^SCAN (messages|m)\b(?!.*USING)/.test(p) || /USING INDEX messages_\w+ \(account_id=\?\)$/.test(p) || /USING INDEX messages_list/.test(p));
  assert.deepEqual(bad, []);
});

test('Answers join their conversation in any order', () => {
  const { store, folder } = box();
  store.upsert(1, folder, mail('3', { inReplyTo: '<2@x>', references: [] }));
  store.upsert(1, folder, mail('1'));
  store.upsert(1, folder, mail('2', { inReplyTo: '<1@x>', references: ['<1@x>'] }));
  const list = store.list({ folderId: folder });
  assert.deepEqual(list.map((m) => [m.subject, m.threadCount, m.threadUnread]), [['3', 3, 3]]);
});

test('A mail with a huge list of references does not stop the folder', () => {
  const { store, folder } = box();
  store.upsert(1, folder, mail('1'));
  const id = store.upsert(1, folder, mail('2', { references: ['<1@x>', ...Array.from({ length: 50_000 }, (_, i) => `<r${i}@x>`)] }));
  assert.ok(id);
  assert.equal(store.thread(id).length, 2);
});
