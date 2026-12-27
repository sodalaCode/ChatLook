import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { zipSync } from 'fflate';
import { z } from 'zod';
import { t } from '../shared/i18n.ts';
import { toMbox } from '../shared/mbox.ts';
import { mailPage } from './mail-page.ts';
import { cleanHtml, textToHtml } from './mail/html.ts';
import { attachmentFromMime } from './mail/mime.ts';
import { REWRITE, TEXT } from './ai/writing.ts';
import { attachmentName, fileName } from './mail/names.ts';
import type { AttachedMail, ComposePayload } from '../shared/types.ts';
import type { Services } from './routes.ts';

const ZIP_BYTES = 200 * 1024 * 1024, MAIL_BYTES = 40 * 1024 * 1024;
const id = z.coerce.number().int().positive(), params = z.object({ id });
const line = z.string().max(2_000), name = line.trim().min(1);
const address = z.object({ name: line, address: line });
const lists = z.enum(['blocked', 'images', 'focused', 'other']);
const steps = z.array(z.object({ type: z.enum(['read', 'unread', 'flag', 'archive', 'delete', 'move', 'category', 'task', 'reply', 'replyAll', 'forward', 'aiReply']), value: line })).min(1).max(12);

/** Tidying up, quick steps, search folders and what the AI does with single messages on request. */
export function registerToolRoutes(app: FastifyInstance, s: Services, composeShape: z.ZodType<ComposePayload>) {
  const { mail, tools } = s, ok = { ok: true };
  const saved = (path: string, table: 'quick_steps' | 'searches' | 'contact_groups', save: (id: number | null, body: unknown) => void) => {
    app.post(`/api/${path}`, (req) => { save(null, req.body); return ok; });
    app.put(`/api/${path}/:id`, (req) => { save(params.parse(req.params).id, req.body); return ok; });
    app.delete(`/api/${path}/:id`, (req) => { tools.remove(table, params.parse(req.params).id); return ok; });
  };
  saved('quick-steps', 'quick_steps', (at, body) => { const b = z.object({ name, actions: steps }).parse(body); tools.saveQuickStep(at, b.name, b.actions); });
  saved('searches', 'searches', (at, body) => { const b = z.object({ name, query: name }).parse(body); tools.saveSearch(at, b.name, b.query); });
  saved('groups', 'contact_groups', (at, body) => { const b = z.object({ name, members: z.array(address).max(500) }).parse(body); tools.saveGroup(at, b.name, b.members); });

  app.get('/api/senders', () => tools.senders());
  app.put('/api/senders', (req) => { const b = z.object({ address: line, list: lists, on: z.boolean() }).parse(req.body); return { lists: tools.setSender(b.address, b.list, b.on) }; });
  app.post('/api/messages/:id/block', async (req) => ({ undo: await tools.block(params.parse(req.params).id) }));
  app.post('/api/messages/:id/ignore', async (req) => ({ undo: await tools.ignore(params.parse(req.params).id, z.object({ on: z.boolean() }).parse(req.body).on) }));
  app.post('/api/messages/:id/cleanup', (req) => tools.cleanUp(params.parse(req.params).id));
  app.get('/api/messages/:id/sweep', (req) => tools.sweepInfo(params.parse(req.params).id));
  app.post('/api/messages/:id/sweep', (req) => tools.sweep({ messageId: params.parse(req.params).id, ...z.object({ what: z.enum(['all', 'latest', 'old']), to: z.union([z.enum(['delete', 'archive']), id]), always: z.boolean() }).parse(req.body) }));
  app.post('/api/folders/:id/read', async (req) => { await tools.readFolder(params.parse(req.params).id); return ok; });
  app.post('/api/folders/:id/empty', async (req) => ({ undo: await tools.emptyFolder(params.parse(req.params).id) }));
  app.put('/api/folders/:id/favorite', (req) => { tools.favorite(params.parse(req.params).id, z.object({ on: z.boolean() }).parse(req.body).on); return ok; });
  app.get('/api/files', (req) => mail.store.files(z.object({ q: line.optional(), type: line.optional(), limit: z.coerce.number().int().min(1).max(1000).optional() }).parse(req.query)));
  app.get('/api/due-flags', () => mail.store.dueFlags('9999-12-31'));

  // ---- the AI on request ----
  app.get('/api/messages/:id/notes', (req) => s.reading.notes(params.parse(req.params).id));
  app.post('/api/messages/:id/summary', (req) => s.reading.conversation(params.parse(req.params).id));
  app.post('/api/messages/:id/question', (req) => s.reading.question(params.parse(req.params).id, z.object({ question: line.pipe(z.string().trim().min(1)) }).parse(req.body).question));
  app.post('/api/messages/:id/check', (req) => s.reading.check(params.parse(req.params).id));
  app.post('/api/messages/:id/translate', (req) => s.reading.translate(params.parse(req.params).id));
  app.get('/api/attachments/:id/text', (req) => s.reading.preview(params.parse(req.params).id));
  app.get('/api/attachments/:id/summary', (req) => ({ note: s.reading.fileNote(params.parse(req.params).id) }));
  app.post('/api/attachments/:id/summary', (req) => s.reading.file(params.parse(req.params).id));
  const chosen = z.array(id).min(1).max(500);
  app.post('/api/selection/summary', (req) => s.reading.selection(z.object({ ids: chosen }).parse(req.body).ids));
  app.post('/api/selection/table', (req) => { const b = z.object({ ids: chosen, columns: z.string().trim().min(1).max(500) }).parse(req.body); return s.reading.table(b.ids, b.columns); });
  app.post('/api/selection/sort', (req) => { const b = z.object({ ids: chosen, wish: z.string().trim().max(500) }).parse(req.body); return s.reading.sort(b.ids, b.wish); });
  /** Where messages of this sender usually end up; the first ones in the menu for moving. */
  app.post('/api/together', (req) => { const b = z.object({ accountId: z.number().int().positive(), to: z.array(line).min(1).max(20) }).parse(req.body); return tools.together(b.accountId, b.to); });
  app.get('/api/messages/:id/folders', (req) => tools.usual(params.parse(req.params).id));
  app.get('/api/digest', () => ({ note: s.reading.digestNote() }));
  app.post('/api/digest', () => s.reading.digest());
  app.post('/api/advice', (req) => s.writing.advice(composeShape.parse(req.body)));
  app.post('/api/subjects', async (req) => ({ subjects: await s.writing.subjects(composeShape.parse(req.body)) }));
  app.post('/api/rewrite', async (req) => {
    const b = z.object({ payload: composeShape, text: z.string().trim().min(1).max(TEXT), how: z.enum(Object.keys(REWRITE) as [keyof typeof REWRITE]).nullable(), language: z.string().max(60) }).parse(req.body);
    return { text: await s.writing.rewrite(b.payload, b.text, b.how, b.language) };
  });
  app.post('/api/continue', async (req) => { const b = z.object({ payload: composeShape, before: z.string().max(1_000_000) }).parse(req.body); return { text: await s.writing.further(b.payload, b.before) }; });
  app.post('/api/messages/:id/replies', async (req) => ({ replies: await s.writing.replies(params.parse(req.params).id) }));
  app.post('/api/accounts/:id/autoreply/draft', async (req) => {
    const b = z.object({ from: z.number().nullable(), until: z.number().nullable(), notes: line }).parse(req.body);
    return { text: await s.writing.away(params.parse(req.params).id, b.from, b.until, b.notes) };
  });
  app.post('/api/search/draft', (req) => s.writing.search(z.object({ wish: z.string().trim().min(3).max(500) }).parse(req.body).wish));

  /** All files of a message at once. */
  app.get('/api/messages/:id/attachments.zip', async (req, reply) => {
    const { id: message } = params.parse(req.params), m = mail.store.row(message), files: Record<string, [Uint8Array, { level: 0 }]> = {};
    if (!m) return reply.code(404).send({ error: '' });
    const list = s.mail.store.full(m, null).attachments.filter((a) => !a.inline).slice(0, 200);
    if (list.reduce((n, a) => n + a.size, 0) > ZIP_BYTES) throw new Error(t('Together, these files are too large. Please save them one by one.'));
    let total = 0;
    for (const a of list) {
      const { content } = await mail.attachment(a.id);
      // What the server said about the sizes need not be true.
      if ((total += content.length) > ZIP_BYTES) throw new Error(t('Together, these files are too large. Please save them one by one.'));
      const clean = fileName(a.filename) || t('Attachment'), dot = clean.lastIndexOf('.');
      let as = clean;
      for (let n = 2; Object.hasOwn(files, as); n++) as = dot > 0 ? `${clean.slice(0, dot)} (${n})${clean.slice(dot)}` : `${clean} (${n})`;
      files[as] = [content, { level: 0 }];
    }
    return reply.header('content-disposition', `attachment; filename*=UTF-8''${attachmentName(m.subject, 'zip')}`).type('application/zip').send(Buffer.from(zipSync(files)));
  });
  /** A folder as one file, message by message, so that it never has to fit into memory. */
  app.get('/api/folders/:id/export.mbox', (req, reply) => {
    const f = mail.store.folderRow(params.parse(req.params).id);
    if (!f) return reply.code(404).send({ error: '' });
    const ids = s.db.all('SELECT id FROM messages WHERE folder_id = ? ORDER BY date', f.id).map((r) => r.id as number);
    async function* parts() {
      for (const m of ids) {
        const row = mail.store.row(m), source = row && await mail.source(row).catch(() => mail.source(row)); // a second try before the whole file fails
        if (row && source) yield toMbox(source, String(row.from_addr), row.date);
      }
    }
    return reply.header('content-disposition', `attachment; filename*=UTF-8''${attachmentName(f.name, 'mbox')}`).type('application/mbox').send(Readable.from(parts()));
  });
  app.addContentTypeParser('message/rfc822', { parseAs: 'buffer', bodyLimit: MAIL_BYTES }, (_req, body, done) => done(null, body));
  app.post('/api/folders/:id/import', { bodyLimit: MAIL_BYTES }, async (req) => {
    if (!Buffer.isBuffer(req.body)) throw new Error(t('This file is not an email.'));
    await mail.importMail(params.parse(req.params).id, req.body);
    return ok;
  });
  app.post('/api/folders/:id/imported', (req) => { const f = mail.store.folderRow(params.parse(req.params).id); if (f) void mail.sync(f.account_id); return ok; });

  app.get('/api/attachments/:id/mail', async (req): Promise<AttachedMail> => {
    const { mail: m } = await mail.attachedMail(params.parse(req.params).id);
    return { from: m.from, to: m.to, cc: m.cc, subject: m.subject, date: m.date, html: !!m.html, text: m.text, attachments: m.attachments.flatMap((a, index) => (a.inline ? [] : [{ index, filename: a.filename, size: a.size }])) };
  });
  app.get('/api/attachments/:id/mail/body', async (req, reply) => {
    const { mail: m } = await mail.attachedMail(params.parse(req.params).id);
    return mailPage(reply, m.html ? cleanHtml(m.html) : textToHtml(m.text), false);
  });
  app.get('/api/attachments/:id/mail/:index', async (req, reply) => {
    const p = params.extend({ index: z.coerce.number().int().min(0) }).parse(req.params), { mail: m, source } = await mail.attachedMail(p.id), a = m.attachments[p.index];
    if (!a) throw new Error(t('The attachment no longer exists.'));
    return reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`).type('application/octet-stream').send(await attachmentFromMime(source, p.index));
  });
  /** Whether messages of a sender keep being put into the same folder by hand. */
  app.get('/api/habit', (req) => { const b = z.object({ address: line, folderId: id }).parse(req.query); return { often: tools.habit(b.address, b.folderId) }; });
  app.post('/api/habit', (req) => { const b = z.object({ address: name, name: line, folderId: id }).parse(req.body); tools.always(b.address, b.name, b.folderId); return ok; });
  app.get('/api/top-senders', () => tools.topSenders());

  /** The message exactly as it travelled, to keep as a file or to look into. */
  app.get('/api/messages/:id/source', async (req, reply) => {
    const m = mail.store.row(params.parse(req.params).id);
    if (!m) return reply.code(404).send({ error: '' });
    const source = await mail.source(m);
    if ('headers' in (req.query as object)) {
      const end = source.indexOf('\r\n\r\n'), short = end < 0 ? source.indexOf('\n\n') : end;
      return { headers: source.subarray(0, Math.min(short < 0 ? source.length : short, 200_000)).toString('utf8') };
    }
    return reply.header('content-disposition', `attachment; filename*=UTF-8''${attachmentName(m.subject)}`).type('message/rfc822').send(source);
  });
}
