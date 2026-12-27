import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { isRtl, LANGUAGES, language, region, t, type Language } from '../shared/i18n.ts';
import { isMailFont, MAIL_SIZES, type MailFont } from '../shared/mailfont.ts';
import { ACCENTS, type Account, type Bootstrap, type MessageFull, type Settings } from '../shared/types.ts';
import type { Assistant } from './ai/assistant.ts';
import type { ClaudeEngine } from './ai/claude.ts';
import type { FollowUps } from './ai/followups.ts';
import type { Helper } from './ai/helper.ts';
import type { Knowledge } from './ai/knowledge.ts';
import { checkMcpUrl, listMcpTools } from './ai/mcp.ts';
import type { AiPipeline } from './ai/pipeline.ts';
import type { Reading } from './ai/reading.ts';
import type { Writing } from './ai/writing.ts';
import type { Suggestions } from './ai/suggestions.ts';
import type { DayView } from './ai/today.ts';
import type { CalendarService } from './calendar/service.ts';
import type { Db } from './db.ts';
import { belongs, discover, discoverDav } from './discovery.ts';
import { calm, type EventBus } from './events.ts';
import type { Automation } from './mail/automation.ts';
import type { Certificates } from './mail/certificates.ts';
import { localProblems } from './mail/check.ts';
import type { Drafts } from './mail/drafts.ts';
import { cleanHtml, textToHtml } from './mail/html.ts';
import { mailPage } from './mail-page.ts';
import { attachmentFromMime } from './mail/mime.ts';
import { unsubscribeByPost, unsubscribeMail } from './mail/unsubscribe.ts';
import type { Outbox } from './mail/outbox.ts';
import type { MailTools } from './mail/tools.ts';
import type { AccountInput, MailService } from './mail/service.ts';
import { beginAuth, finishAuth, type OAuthVendor } from './oauth.ts';
import type { Pim } from './pim.ts';
import { discoverEwsUrl } from './providers/ews.ts';
import type { SettingsStore } from './settings.ts';
import type { Planner } from './ai/planning.ts';
import { registerPlanningRoutes } from './routes-planning.ts';
import { registerToolRoutes } from './routes-tools.ts';
import type { Updater } from './update.ts';

export interface Services {
  db: Db; bus: EventBus; settings: SettingsStore; mail: MailService; outbox: Outbox; drafts: Drafts; calendar: CalendarService; pim: Pim;
  knowledge: Knowledge; ai: AiPipeline; assistant: Assistant; suggestions: Suggestions; followUps: FollowUps; day: DayView; helper: Helper; planner: Planner; reading: Reading; writing: Writing; certificates: Certificates; claude: ClaudeEngine; automation: Automation; updater: Updater;
  tools: MailTools; applyLanguage: () => Promise<void>; applyTheme: () => void; demo: boolean; version: string; port: () => number; openExternal: (url: string) => void;
}

const id = z.coerce.number().int().positive();
const params = z.object({ id });
const text = z.string().max(2_000_000);
const line = z.string().max(2_000);
const address = z.object({ name: line, address: line });
const importance = z.enum(['high', 'normal', 'low']);
const nullableId = id.nullable();
const occurrence = z.object({ scope: z.enum(['occurrence', 'series']), occurrenceStart: z.number().nullable() });

const composeShape = z.object({
  accountId: id, from: line.nullish(), mode: z.enum(['new', 'reply', 'replyAll', 'forward']), to: z.array(address), cc: z.array(address), bcc: z.array(address),
  subject: line, html: z.string().max(36_000_000 /* 25 MB of pictures */), relatedMessageId: nullableId, includeQuote: z.boolean(), separately: z.boolean().optional(), forwardAttachmentIds: z.array(id),
  attachments: z.array(z.object({ filename: line, contentType: line, contentBase64: z.string() })), importance, requestReadReceipt: z.boolean(), remindDays: z.number().int().min(1).max(365).nullish(),
  sign: z.boolean().optional(), encrypt: z.boolean().optional(),
});
const actionShape = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['read', 'unread', 'flag', 'unflag', 'archive', 'junk', 'unsnooze']) }), z.object({ type: z.literal('delete'), forever: z.boolean().optional() }),
  z.object({ type: z.enum(['pin', 'unpin']) }), z.object({ type: z.literal('due'), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() }), z.object({ type: z.literal('move'), folderId: id }), z.object({ type: z.literal('snooze'), until: z.number() }),
  z.object({ type: z.enum(['category', 'uncategory']), categoryId: id }),
]);
const accountShape = z.object({
  kind: z.enum(['imap', 'ews']), email: line, name: line, signature: text, password: line.nullable(), username: line, ewsUrl: line,
  imapHost: line, imapPort: z.number(), imapSecure: z.boolean(), smtpHost: line, smtpPort: z.number(), smtpSecure: z.boolean(),
});
const wall = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/);
const eventShape = z.object({
  accountId: nullableId, calendarId: nullableId.optional(), title: line, location: line, description: text, start: wall, end: wall, tz: line, allDay: z.boolean(), rrule: line.nullable(),
  reminderMinutes: z.number().int().min(0).nullable(), showAs: z.enum(['busy', 'free', 'tentative', 'oof']), attendees: z.array(address), categoryId: nullableId.optional(),
}).refine((e) => e.start.length === (e.allDay ? 10 : 16) && e.end.length === e.start.length);
const contactShape = z.object({ accountId: nullableId, name: line, email: line, phone: line, company: line, jobTitle: line, address: line, notes: text, birthday: z.string().regex(/^((\d{4}|-)-\d{2}-\d{2})?$/).optional() });
const taskShape = z.object({ accountId: nullableId, title: line, notes: text, due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), priority: importance, done: z.boolean(), messageId: nullableId,
  steps: z.array(z.object({ text: line, done: z.boolean() })).max(100).optional(), repeat: z.enum(['daily', 'weekdays', 'weekly', 'monthly', 'yearly']).nullish(), remindAt: z.number().nullish() });
const ruleShape = z.object({
  name: line, enabled: z.boolean(), match: z.enum(['all', 'any']), stop: z.boolean(),
  conditions: z.array(z.object({ field: z.enum(['from', 'to', 'subject', 'body', 'attachment', 'topic', 'bulk', 'important', 'cc']), value: line, not: z.boolean().optional() })),
  actions: z.array(z.object({ type: z.enum(['move', 'category', 'markRead', 'flag', 'archive', 'delete', 'noAi']), value: line })),
});
const settingsShape = z.object({
  aiEnabled: z.boolean(), aiAuto: z.boolean(), aiProvider: z.enum(['chatgpt', 'claude']), chatgptModel: line, claudeModel: line, claudeTriageModel: line,
  claudeTools: z.array(line), mcpServers: z.array(z.object({ id: z.string().regex(/^[a-z0-9]{1,20}$/), label: line, url: line, enabled: z.boolean(), allowedTools: z.array(line) })),
  aiAboutMe: text, aiStyle: text, aiImportant: z.string().max(2_000), aiLearnedStyle: text, aiCheckSending: z.boolean(), smimeSign: z.boolean(), aiExcluded: z.array(line), aiCalendarContext: z.boolean(), aiAttachments: z.boolean(), aiSuggestions: z.boolean(), aiBriefAt: z.string().regex(/^(\d{2}:\d{2})?$/), aiFollowUps: z.boolean(), aiDailyLimit: z.number().int().min(0), undoSeconds: z.number().int().min(0).max(120),
  syncDays: z.number().int().min(1).max(36_500), loadRemoteImages: z.boolean(), theme: z.enum(['system', 'light', 'dark']), accent: z.enum(ACCENTS), mailFont: z.custom<MailFont>((x) => typeof x === 'string' && isMailFont(x)), mailSize: z.number().refine((n) => (MAIL_SIZES as readonly number[]).includes(n)), readingPane: z.enum(['right', 'bottom', 'off']), compactList: z.boolean(), language: z.enum(['system', ...Object.keys(LANGUAGES) as Language[]]),
  microsoftClientId: line, microsoftTenant: z.string().regex(/^[\w.-]*$/), googleClientId: line,
  markRead: z.enum(['now', 'delay', 'never']), afterMove: z.enum(['next', 'list']), defaultAccount: nullableId, conversations: z.boolean(), focusedInbox: z.boolean(), showBirthdays: z.boolean(), secondZone: line, notifyMail: z.enum(['all', 'focused', 'none']), quietFrom: z.string().regex(/^(\d{2}:\d{2})?$/), quietUntil: z.string().regex(/^(\d{2}:\d{2})?$/),
  updateCheck: z.boolean(), githubToken: z.string().regex(/^[\w-]{1,300}$/).nullable(),
  googleClientSecret: line.nullable(), mcpTokens: z.record(z.string(), line.nullable()),
}).partial();
const autoReplyShape = z.object({ enabled: z.boolean(), from: z.number().nullable(), until: z.number().nullable(), text });

const INLINE = /^(image\/(png|jpeg|gif|webp|bmp)|application\/pdf)$/i;

export function registerRoutes(app: FastifyInstance, s: Services) {
  const { db, bus, settings, mail, outbox, drafts, calendar, pim, knowledge, ai, assistant, certificates } = s;
  const full = (messageId: number): MessageFull => {
    const row = mail.store.row(messageId);
    if (!row) throw new Error(t('The message no longer exists.'));
    return mail.store.full(row, calendar.invite(row));
  };
  const ok = { ok: true };
  registerToolRoutes(app, s, composeShape);
  registerPlanningRoutes(app, s);

  app.get('/api/bootstrap', (): Bootstrap => ({
    accounts: mail.accounts(), folders: mail.store.folders(), categories: mail.store.categories(), calendars: calendar.calendars(), settings: settings.get(),
    counts: mail.store.counts(), demo: s.demo, version: s.version, language: language(), locale: region(), quickSteps: s.tools.quickSteps(), searches: s.tools.searches(), groups: s.tools.groups(),
  }));
  app.get('/api/events', (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    reply.raw.write('retry: 2000\n\n');
    const paced = calm((e) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`)), stop = bus.subscribe(paced.push);
    const beat = setInterval(() => reply.raw.write(':\n\n'), 25_000);
    reply.raw.on('close', () => { stop(); paced.stop(); clearInterval(beat); });
  });

  // ---- mail ----
  app.get('/api/messages', (req) => mail.store.list({ single: !settings.get().conversations, ...z.object({
    folderId: id.optional(), view: z.enum(['inbox', 'flagged', 'snoozed', 'ai', 'important']).optional(), categoryId: id.optional(),
    filter: z.enum(['unread', 'flagged', 'attachments', 'ai']).optional(), q: line.optional(), before: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).optional(),
    part: z.enum(['focused', 'other']).optional(), sort: z.enum(['newest', 'oldest', 'important', 'from', 'subject']).optional(),
  }).parse(req.query) }));
  app.get('/api/messages/:id', (req) => full(params.parse(req.params).id));
  app.get('/api/messages/:id/thread', (req) => (settings.get().conversations ? mail.store.thread(params.parse(req.params).id) : [mail.store.row(params.parse(req.params).id)].filter((r) => !!r)).map((r) => mail.store.full(r, calendar.invite(r))));
  /** The body as a page of its own: no scripts, no access to anything, remote images only on request. */
  app.get('/api/messages/:id/body', async (req, reply) => {
    const m = full(params.parse(req.params).id), q = z.object({ images: z.string().optional(), checked: z.string().optional() }).parse(req.query);
    const opened = m.smime === 'sealed' || (m.smime && q.checked) ? await certificates.open(m.id) : null;
    // Images could carry the text of an encrypted mail to whoever tampered with it, so there are none.
    const images = !opened?.info.encrypted && q.images, inner = opened?.inner, html = inner ? inner.html && cleanHtml(inner.html) : m.html;
    return mailPage(reply, html || textToHtml(inner?.text ?? m.text), !!images);
  });
  app.post('/api/search', async (req) => {
    const b = z.object({ q: line.min(1), folderId: nullableId }).parse(req.body);
    const r = await mail.searchServer(b.q, b.folderId);
    return { found: r.ids.length, complete: r.complete };
  });
  app.post('/api/messages/actions', async (req) => {
    const { ids, action } = z.object({ ids: z.array(id).max(50_000), action: actionShape }).parse(req.body), trouble: string[] = [];
    // Taking a category back must spare the messages that had it before.
    const fresh = action.type === 'category' ? ids.filter((x) => !mail.store.categoryIds(x).includes(action.categoryId)) : undefined;
    const moved = await mail.act(ids, action, trouble);
    if (trouble.length && !moved.length) throw new Error(trouble[0]);
    return { ok: true, undo: mail.remember(moved), fresh, error: trouble[0] };
  });
  app.post('/api/messages/undo', async (req) => { await mail.undo(z.object({ undo: id }).parse(req.body).undo); return ok; });
  app.post('/api/messages/:id/invite', async (req) => {
    const b = z.object({ status: z.enum(['accepted', 'tentative', 'declined']), comment: text }).parse(req.body);
    await calendar.respond(params.parse(req.params).id, b.status, b.comment);
    return ok;
  });
  const sendFile = (reply: FastifyReply, f: { filename: string; contentType: string; content: Buffer }, inline: boolean) => reply
    .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.filename || t('Attachment')).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`)
    .type(inline ? f.contentType : 'application/octet-stream').send(f.content);
  app.get('/api/attachments/:id', async (req, reply) => {
    const file = await mail.attachment(params.parse(req.params).id);
    return sendFile(reply, file, 'inline' in (req.query as object) && INLINE.test(file.contentType));
  });
  /** S/MIME: checked and unpacked on demand. */
  app.get('/api/messages/:id/smime', async (req) => (await certificates.open(params.parse(req.params).id)).info);
  app.get('/api/messages/:id/smime/:index', async (req, reply) => {
    const p = params.extend({ index: z.coerce.number().int().min(0) }).parse(req.params), { mime, inner } = await certificates.open(p.id), a = inner.attachments[p.index];
    if (!a) throw new Error(t('The attachment no longer exists.'));
    return sendFile(reply, { ...a, content: await attachmentFromMime(mime, p.index) }, 'inline' in (req.query as object) && INLINE.test(a.contentType));
  });
  app.post('/api/messages/:id/smime/trust', async (req) => { await certificates.trust(params.parse(req.params).id); return ok; });
  app.get('/api/certificates', () => certificates.list());
  app.post('/api/certificates', (req) => {
    const b = z.object({ own: z.boolean(), file: z.string().max(5_000_000), password: line }).parse(req.body), file = Buffer.from(b.file, 'base64');
    if (b.own) certificates.addOwn(file, b.password); else certificates.addOthers(file);
    return ok;
  });
  app.delete('/api/certificates/:id', (req) => { certificates.remove(params.parse(req.params).id, 'own' in (req.query as object)); return ok; });
  app.post('/api/certificates/ready', (req) => { const b = z.object({ sender: line, recipients: z.array(line).max(500) }).parse(req.body); return certificates.ready(b.sender, b.recipients); });
  app.post('/api/messages/:id/unsubscribe', async (req) => {
    const m = full(params.parse(req.params).id), way = m.unsubscribe;
    if (!way || way.kind === 'web') throw new Error(t('This sender can only be unsubscribed from on their website.'));
    if (s.demo) return ok;
    if (way.kind === 'click') await unsubscribeByPost(way.target);
    else outbox.enqueue(unsubscribeMail(way.target, m.accountId, [...m.to, ...m.cc].find((a) => mail.isOwn(m.accountId, a.address))?.address ?? mail.account(m.accountId).email), Date.now());
    return ok;
  });
  app.post('/api/folders', async (req) => {
    await mail.folderOp(z.discriminatedUnion('type', [
      z.object({ type: z.literal('create'), accountId: id, parentId: nullableId, name: line.min(1) }),
      z.object({ type: z.literal('rename'), id, name: line.min(1) }), z.object({ type: z.literal('delete'), id }),
    ]).parse(req.body));
    return ok;
  });
  app.get('/api/suggest', (req) => mail.store.suggest(z.object({ q: line.min(1) }).parse(req.query).q));

  // ---- sending ----
  app.get('/api/outbox', () => outbox.items());
  app.post('/api/send', (req) => {
    const b = z.object({ payload: composeShape, sendAt: z.number().nullable(), draftId: nullableId }).parse(req.body);
    const at = b.sendAt ?? Date.now() + settings.get().undoSeconds * 1000, ids = b.payload.separately ? outbox.each(b.payload, at) : [outbox.enqueue(b.payload, at)];
    if (b.draftId) drafts.remove(b.draftId);
    bus.emit({ type: 'mail' });
    return { id: ids[0], ids };
  });
  /** Looks for slips before a mail goes out. A failing AI never stands in the way. */
  app.post('/api/check', async (req) => {
    const b = z.object({ payload: composeShape, ai: z.boolean() }).parse(req.body);
    const problems = localProblems(b.payload, mail);
    if (!b.ai) return { problems, error: null };
    try { const found = await s.helper.check(b.payload); return { problems: [...problems, ...(found ?? [])], error: found ? null : t('The AI did not read this message, because it is encrypted or involves someone you excluded.') }; }
    catch (e) { return { problems, error: (e as Error).message }; }
  });
  app.get('/api/templates', () => db.all('SELECT * FROM templates ORDER BY name COLLATE NOCASE'));
  const templateShape = z.object({ name: line.min(1), html: text });
  app.post('/api/templates', (req) => { const b = templateShape.parse(req.body); return { id: db.run('INSERT INTO templates (name, html) VALUES (?, ?)', b.name, b.html).id }; });
  app.put('/api/templates/:id', (req) => { const b = templateShape.parse(req.body); db.run('UPDATE templates SET name = ?, html = ? WHERE id = ?', b.name, b.html, params.parse(req.params).id); return ok; });
  app.delete('/api/templates/:id', (req) => { db.run('DELETE FROM templates WHERE id = ?', params.parse(req.params).id); return ok; });
  app.post('/api/outbox/:id/cancel', (req) => ({ payload: outbox.cancel(params.parse(req.params).id) }));
  app.post('/api/outbox/:id/retry', (req) => { outbox.retry(params.parse(req.params).id); return ok; });
  app.get('/api/drafts', () => drafts.list());
  app.get('/api/drafts/:id', (req) => drafts.get(params.parse(req.params).id));
  app.post('/api/drafts', (req) => {
    const b = z.object({ id: nullableId, payload: composeShape, done: z.boolean().default(false) }).parse(req.body);
    return { id: drafts.save(b.id, b.payload, b.done) };
  });
  app.delete('/api/drafts/:id', (req) => { drafts.remove(params.parse(req.params).id); return ok; });
  app.post('/api/messages/:id/draft', (req) => drafts.open(params.parse(req.params).id));

  // ---- categories and rules ----
  app.post('/api/categories', (req) => {
    const b = z.object({ id: nullableId, name: line.min(1), color: z.string().regex(/^#[0-9a-f]{6}$/i) }).parse(req.body);
    if (db.get('SELECT 1 FROM categories WHERE name = ? AND id IS NOT ?', b.name, b.id)) throw new Error(t('There already is a category with this name.'));
    if (b.id) db.run('UPDATE categories SET name = ?, color = ? WHERE id = ?', b.name, b.color, b.id);
    else db.run('INSERT INTO categories (name, color) VALUES (?, ?)', b.name, b.color);
    bus.emit({ type: 'mail' });
    return ok;
  });
  app.delete('/api/categories/:id', (req) => { db.run('DELETE FROM categories WHERE id = ?', params.parse(req.params).id); bus.emit({ type: 'mail' }); return ok; });
  app.get('/api/rules', () => s.automation.rules());
  app.put('/api/rules', (req) => {
    const rules = z.array(ruleShape).max(500).parse(req.body);
    if (rules.some((r) => r.conditions.some((c) => c.field === 'topic') && r.actions.some((a) => a.type === 'delete'))) throw new Error(t('A rule with a topic cannot delete messages, because the AI can be wrong. Let it move them to a folder.'));
    db.tx(() => {
      db.run('DELETE FROM rules');
      rules.forEach((r, i) => db.run('INSERT INTO rules (position, name, enabled, match, conditions, actions, stop) VALUES (?, ?, ?, ?, ?, ?, ?)', i, r.name, Number(r.enabled), r.match, JSON.stringify(r.conditions), JSON.stringify(r.actions), Number(r.stop)));
    });
    return s.automation.rules();
  });
  /** From a sentence to a rule, and what a rule would catch. Neither stores anything. */
  app.post('/api/rules/draft', (req) => s.helper.rule(z.object({ wish: z.string().trim().min(3).max(2_000) }).parse(req.body).wish));
  app.post('/api/rules/preview', (req) => s.automation.preview(ruleShape.parse(req.body)));
  /** Applies all active rules to the mail already in the inboxes. */
  app.post('/api/rules/run', async () => {
    const ids = db.all(`SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.role = 'inbox' AND m.snoozed_until IS NULL ORDER BY m.date DESC`).map((r) => r.id as number);
    await s.automation.applyNow(ids);
    return { checked: ids.length };
  });

  // ---- calendar, contacts, tasks ----
  app.get('/api/calendar', (req) => { const q = z.object({ from: z.coerce.number(), to: z.coerce.number() }).parse(req.query); return calendar.list(q.from, q.to); });
  app.post('/api/calendar', async (req) => { const b = z.object({ event: eventShape, sendFrom: nullableId }).parse(req.body); await calendar.create(b.event, b.sendFrom); return ok; });
  app.put('/api/calendar/:id', async (req) => {
    const b = occurrence.extend({ event: eventShape }).parse(req.body);
    await calendar.update(params.parse(req.params).id, b.event, b.scope, b.occurrenceStart);
    return ok;
  });
  app.post('/api/calendar/:id/delete', async (req) => { const b = occurrence.parse(req.body); await calendar.remove(params.parse(req.params).id, b.scope, b.occurrenceStart); return ok; });
  const calendarShape = z.object({ name: line, color: z.string().regex(/^(#[0-9a-f]{6})?$/i), visible: z.boolean() }).partial();
  app.post('/api/calendars', async (req) => { await calendar.saveCalendar(null, calendarShape.parse(req.body)); return ok; });
  app.patch('/api/calendars/:id', async (req) => { await calendar.saveCalendar(params.parse(req.params).id, calendarShape.parse(req.body)); return ok; });
  app.delete('/api/calendars/:id', (req) => { calendar.removeCalendar(params.parse(req.params).id); return ok; });
  app.post('/api/calendar/availability', (req) => calendar.availability(z.object({ accountId: nullableId, addresses: z.array(line).max(50), start: z.number(), minutes: z.number().int().min(1).max(1440), tz: line, eventId: nullableId }).parse(req.body)));
  app.post('/api/calendar/import', (req) => ({ imported: calendar.importIcs(z.object({ ics: z.string() }).parse(req.body).ics) }));
  app.get('/api/calendar.ics', (_req, reply) => sendFile(reply, { filename: t('Calendar.ics'), contentType: 'text/calendar', content: Buffer.from(calendar.exportIcs()) }, false));

  app.get('/api/contacts', () => pim.contacts());
  app.post('/api/contacts', async (req) => { await pim.saveContact(null, contactShape.parse(req.body)); return ok; });
  app.put('/api/contacts/:id', async (req) => { await pim.saveContact(params.parse(req.params).id, contactShape.parse(req.body)); return ok; });
  app.delete('/api/contacts/:id', async (req) => { await pim.removeContact(params.parse(req.params).id); return ok; });
  app.post('/api/contacts/import', (req) => ({ imported: pim.importVcards(z.object({ vcf: z.string() }).parse(req.body).vcf) }));
  app.get('/api/contacts.vcf', (_req, reply) => sendFile(reply, { filename: t('Contacts.vcf'), contentType: 'text/vcard', content: Buffer.from(pim.exportVcards()) }, false));
  app.get('/api/tasks', () => pim.tasks());
  app.post('/api/tasks', async (req) => { await pim.saveTask(null, taskShape.parse(req.body)); return ok; });
  app.put('/api/tasks/:id', async (req) => { await pim.saveTask(params.parse(req.params).id, taskShape.parse(req.body)); return ok; });
  app.delete('/api/tasks/:id', async (req) => { await pim.removeTask(params.parse(req.params).id); return ok; });

  // ---- accounts ----
  app.get('/api/accounts/discover', async (req) => {
    const found = await discover(z.object({ email: line }).parse(req.query).email);
    return { ...found, hint: t(found.hint) };
  });
  const saveAccount = async (accountId: number | null, body: unknown) => {
    const { password, ...b } = accountShape.parse(body);
    if (s.demo) throw new Error(t('Accounts cannot be connected in the demo.'));
    const old = accountId ? mail.account(accountId) : null;
    const input: AccountInput = { ...b, auth: old && old.auth !== 'none' ? old.auth : 'password' };
    if (password) input.auth = 'password';
    if (!old && !password) throw new Error(t('Please enter the password.'));
    // A stored password must not be sent to a server someone else typed in.
    if (old && !password && [old.imapHost !== b.imapHost, old.smtpHost !== b.smtpHost, old.ewsUrl !== b.ewsUrl].some(Boolean)) throw new Error(t('Please enter the password again for a different server.'));
    if (input.kind === 'ews' && !input.ewsUrl) {
      const url = await discoverEwsUrl(input.email, input.username || input.email, password ?? '');
      if (!url) throw new Error(t('The Exchange server was not found. Please enter the EWS address (e.g. https://mail.example.com/EWS/Exchange.asmx).'));
      input.ewsUrl = url;
    }
    return mail.save(accountId, input, password ? { password } : null);
  };
  app.post('/api/accounts', (req) => saveAccount(null, req.body));
  app.put('/api/accounts/:id', (req) => saveAccount(params.parse(req.params).id, req.body));
  app.patch('/api/accounts/:id', (req) => { 
    const b = z.object({ name: line, signature: text, aliases: z.array(address).max(50).default([]), signatures: z.array(z.object({ name: line.pipe(z.string().trim().min(1)), html: text })).max(20).default([]), replySignature: line.nullable().default(null) }).parse(req.body), wrong = b.aliases.find((a) => !/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(a.address));
    if (wrong) throw new Error(t('“{address}” is not a valid address.', { address: wrong.address }));
    mail.updateProfile(params.parse(req.params).id, b.name, b.signature, { aliases: b.aliases, signatures: b.signatures, replySignature: b.replySignature });
    return ok;
  });
  app.delete('/api/accounts/:id', async (req) => { await mail.remove(params.parse(req.params).id); bus.emit({ type: 'calendar' }); bus.emit({ type: 'contacts' }); bus.emit({ type: 'tasks' }); return ok; });
  /** Calendar and address book next to an IMAP mailbox. */
  app.get('/api/accounts/:id/dav', async (req) => { const a = mail.account(params.parse(req.params).id); return a.dav ?? { username: '', ...await discoverDav(a.email, a.imapHost) }; });
  app.put('/api/accounts/:id/dav', async (req) => {
    const b = z.object({ calendarUrl: line, contactsUrl: line, username: line, password: line.nullable() }).parse(req.body), accountId = params.parse(req.params).id;
    const calendarUrl = b.calendarUrl.trim(), contactsUrl = b.contactsUrl.trim(), { dav: old, email, imapHost } = mail.account(accountId);
    const host = (u: string) => { try { return new URL(u).host; } catch { return ''; } };
    // As with mail: a stored password only goes to another server if the user enters it again.
    const known = [old?.calendarUrl, old?.contactsUrl].map((u) => host(u ?? ''));
    if (!b.password && [calendarUrl, contactsUrl].some((u) => u && !known.includes(host(u)) && (old || !belongs(u, email, imapHost)))) throw new Error(t('Please enter the password again for a different server.'));
    await mail.saveDav(accountId, calendarUrl || contactsUrl ? { calendarUrl, contactsUrl, username: b.username.trim() } : null, b.password || null);
    return ok;
  });
  app.post('/api/accounts/:id/shared', async (req) => {
    const b = z.object({ email: line, name: line }).parse(req.body);
    await mail.addShared(params.parse(req.params).id, b.email.trim(), b.name.trim());
    return ok;
  });
  app.post('/api/sync', async () => { await Promise.all(mail.accounts().map((a) => mail.sync(a.id, 'all'))); return ok; });
  app.get('/api/accounts/:id/autoreply', (req) => mail.getAutoReply(params.parse(req.params).id));
  app.put('/api/accounts/:id/autoreply', async (req) => { await mail.setAutoReply(params.parse(req.params).id, autoReplyShape.parse(req.body)); return ok; });

  const logins = new Map<string, { vendor: OAuthVendor; verifier: string; redirect: string; accountId: number | null; shared: string; at: number; status: 'waiting' | 'done' | 'error'; error: string | null }>();
  app.post('/api/oauth/start', (req) => {
    const b = z.object({ vendor: z.enum(['microsoft', 'google']), email: line, accountId: nullableId, shared: line.default('') }).parse(req.body);
    if (s.demo) throw new Error(t('Accounts cannot be connected in the demo.'));
    // Microsoft accepts any port only for "localhost", Google only for the address itself.
    const redirect = `http://${b.vendor === 'microsoft' ? 'localhost' : '127.0.0.1'}:${s.port()}/api/oauth/callback`;
    // A mailbox of someone else is opened with the user's own sign-in, but needs further permissions.
    const old = b.accountId ? mail.account(b.accountId) : null, shared = b.shared.trim() || (old?.shared ? old.email : '');
    const auth = beginAuth(mail.oauthClient(b.vendor, !!shared), redirect, (old?.shared ? old.username : b.email) || undefined);
    for (const [k, l] of logins) if (Date.now() - l.at > 15 * 60_000) logins.delete(k);
    logins.set(auth.state, { vendor: b.vendor, verifier: auth.verifier, redirect, accountId: b.accountId, shared, at: Date.now(), status: 'waiting', error: null });
    s.openExternal(auth.url);
    return { state: auth.state, url: auth.url };
  });
  app.get('/api/oauth/status', (req) => {
    const l = logins.get(z.object({ state: line }).parse(req.query).state);
    return { status: l?.status ?? 'error', error: l ? l.error : t('The sign-in has expired.') };
  });
  app.get('/api/oauth/callback', async (req, reply) => {
    const q = z.object({ state: line, code: z.string().max(10_000).optional(), error: line.optional() }).parse(req.query);
    const l = logins.get(q.state);
    reply.type('text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'").header('referrer-policy', 'no-referrer');
    const page = (title: string, body: string) => `<!doctype html><html lang="${language()}" dir="${isRtl() ? 'rtl' : 'ltr'}"><meta charset="utf-8"><title>ChatLook</title><body style="font:17px system-ui;margin:18vh auto;max-width:30rem;padding:0 1rem"><h1>${title}</h1><p>${body}</p>`;
    if (!l || l.status !== 'waiting' || !l.verifier) return reply.code(400).send(page(t('Invalid sign-in'), t('Please start again in ChatLook.')));
    const { verifier } = l;
    l.verifier = ''; // single use
    try {
      if (!q.code) throw new Error(t('The sign-in was cancelled.'));
      const r = await finishAuth(mail.oauthClient(l.vendor, !!l.shared), l.redirect, q.code, verifier);
      const email = l.shared || r.email, login = (a: Account) => (a.shared ? a.username : a.email);
      const old = l.accountId ? mail.account(l.accountId) : mail.accounts().find((a) => a.email.toLowerCase() === email.toLowerCase() && a.shared === !!l.shared && a.kind === (l.vendor === 'microsoft' ? 'graph' : 'imap'));
      if (old && login(old).toLowerCase() !== r.email.toLowerCase()) throw new Error(t('You signed in as {email}, but the account belongs to {expected}.', { email: r.email, expected: login(old) }));
      await mail.save(old?.id ?? null, {
        kind: l.vendor === 'microsoft' ? 'graph' : 'imap', auth: l.vendor, email, name: old?.name || (l.shared ? '' : r.name), signature: old?.signature ?? '', username: l.shared ? r.email : '', ewsUrl: '', shared: !!l.shared,
        imapHost: l.vendor === 'google' ? 'imap.gmail.com' : '', imapPort: 993, imapSecure: true, smtpHost: l.vendor === 'google' ? 'smtp.gmail.com' : '', smtpPort: 465, smtpSecure: true,
      }, { tokens: r.tokens });
      l.status = 'done';
      return page(t('Sign-in completed'), t('You can close this window and return to ChatLook.'));
    } catch (e) {
      l.status = 'error'; l.error = (e as Error).message;
      return reply.code(400).send(page(t('Sign-in failed'), t('ChatLook has the details. You can close this window.')));
    }
  });

  // ---- settings ----
  app.patch('/api/settings', async (req): Promise<Settings> => {
    const { googleClientSecret, githubToken, mcpTokens, mcpServers, ...rest } = settingsShape.parse(req.body);
    const before = settings.get();
    if (mcpServers) {
      for (const m of mcpServers) {
        checkMcpUrl(m.url);
        // The token belongs to the old address.
        if (before.mcpServers.some((o) => o.id === m.id && new URL(o.url).origin !== new URL(m.url).origin)) settings.setSecret(`mcp:${m.id}`, null);
      }
      for (const o of before.mcpServers) if (!mcpServers.some((m) => m.id === o.id)) settings.setSecret(`mcp:${o.id}`, null);
      settings.update({ mcpServers: mcpServers.map((m) => ({ ...m, hasToken: false })) });
    }
    for (const [k, v] of Object.entries(mcpTokens ?? {})) if (/^[a-z0-9]{1,20}$/.test(k)) settings.setSecret(`mcp:${k}`, v);
    if (googleClientSecret !== undefined) settings.setSecret('googleClientSecret', googleClientSecret);
    if (githubToken !== undefined) settings.setSecret('githubToken', githubToken);
    settings.update(rest);
    if (rest.language) await s.applyLanguage();
    if (rest.theme || rest.accent) s.applyTheme();
    if (['aiEnabled', 'aiAuto', 'aiProvider', 'chatgptModel', 'claudeModel', 'claudeTriageModel'].some((k) => k in rest)) ai.resume();
    bus.emit({ type: 'settings' });
    return settings.get();
  });

  // ---- updates ----
  app.get('/api/update', () => s.updater.status());
  app.post('/api/update/check', async () => { await s.updater.check(); return s.updater.status(); });
  app.post('/api/update/download', () => { void s.updater.download(); return ok; });
  app.post('/api/update/install', async () => { await s.updater.install(); return s.updater.status(); });

  // ---- AI ----
  const provider = z.object({ provider: z.enum(['chatgpt', 'claude']) });
  app.get('/api/ai/status', async () => ({ connections: await ai.connections(), pauseReason: ai.pauseReason }));
  app.post('/api/ai/:provider/login', (req) => {
    if (s.demo) throw new Error(t('Signing in is not possible in the demo.'));
    const chosen = provider.parse(req.params).provider;
    ai.engines[chosen].login().then(async () => {
      // Whoever signs in wants to use it, unless the other service is already in use.
      const current = settings.get().aiProvider;
      if (current !== chosen && (await ai.engines[current].connection()).state !== 'connected') settings.update({ aiProvider: chosen });
      ai.resume();
    }).catch((e: unknown) => console.error('AI sign-in:', (e as Error).message)).finally(() => bus.emit({ type: 'settings' }));
    return ok;
  });
  app.post('/api/ai/:provider/logout', async (req) => { await ai.engines[provider.parse(req.params).provider].logout(); bus.emit({ type: 'settings' }); return ok; });
  app.get('/api/ai/connector-tools', () => s.claude.connectorTools());
  app.get('/api/ai/mcp/:id/tools', (req) => {
    const server = settings.get().mcpServers.find((m) => m.id === z.object({ id: line }).parse(req.params).id);
    if (!server) throw new Error(t('The MCP server no longer exists.'));
    return listMcpTools(server, settings.secret(`mcp:${server.id}`));
  });
  app.post('/api/messages/:id/ai', (req) => { const b = z.object({ instruction: z.string().max(4_000).nullable(), sortOnly: z.boolean().default(false) }).parse(req.body); ai.request(params.parse(req.params).id, b.instruction?.trim() || null, b.sortOnly); return ok; });
  app.patch('/api/messages/:id/ai', (req) => { ai.edit(params.parse(req.params).id, z.object({ draft: text }).parse(req.body).draft); return ok; });
  app.delete('/api/messages/:id/ai', (req) => { ai.discard(params.parse(req.params).id); return ok; });
  app.post('/api/ai/compose', (req) => {
    const b = z.object({ accountId: id, prompt: z.string().min(1).max(4_000), current: text, relatedMessageId: nullableId, recipients: z.array(line).max(500).default([]), hidden: z.array(line).max(500).default([]), encrypt: z.boolean().default(false) }).parse(req.body);
    return ai.compose(b.accountId, b.prompt, b.current, b.relatedMessageId, b.recipients, b.encrypt, b.hidden);
  });
  app.post('/api/ai/style', async () => { const aiLearnedStyle = await s.helper.style(); settings.update({ aiLearnedStyle }); bus.emit({ type: 'settings' }); return { style: aiLearnedStyle }; });
  app.get('/api/ask', () => assistant.chats());
  app.get('/api/ask/:id', (req) => assistant.turns(params.parse(req.params).id));
  app.delete('/api/ask/:id', (req) => { assistant.remove(params.parse(req.params).id); return ok; });
  app.post('/api/ask', (req) => { const b = z.object({ question: z.string().trim().min(1).max(4_000), chatId: nullableId }).parse(req.body); return assistant.ask(b.question, b.chatId); });
  const closing = z.enum(['done', 'dismissed']), days = z.number().int().min(1).max(365);
  app.get('/api/today', () => s.day.get());
  app.post('/api/today/brief', () => s.day.write());
  app.post('/api/suggestions/:id', (req) => { s.suggestions.close(params.parse(req.params).id, z.object({ state: closing }).parse(req.body).state); return ok; });
  app.post('/api/messages/:id/remind', (req) => { s.followUps.remind(params.parse(req.params).id, z.object({ days }).parse(req.body).days); return ok; });
  app.post('/api/follow-ups/:id', (req) => {
    const b = z.union([z.object({ state: closing }), z.object({ days })]).parse(req.body), one = params.parse(req.params).id;
    if ('days' in b) s.followUps.postpone(one, b.days); else s.followUps.close(one, b.state);
    return ok;
  });
  app.get('/api/knowledge', () => knowledge.docs());
  app.post('/api/knowledge', async (req) => { const b = z.object({ name: line.min(1), contentBase64: z.string() }).parse(req.body); await knowledge.add(b.name, Buffer.from(b.contentBase64, 'base64')); return knowledge.docs(); });
  app.delete('/api/knowledge/:id', (req) => { knowledge.remove(params.parse(req.params).id); return knowledge.docs(); });
  app.get('/api/knowledge/search', (req) => knowledge.search([z.object({ q: line }).parse(req.query).q]).map(({ text: _text, ...r }) => r));
}
