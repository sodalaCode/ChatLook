import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError } from 'fastify';
import { ZodError } from 'zod';
import { setLanguage, t } from '../shared/i18n.ts';
import type { Settings } from '../shared/types.ts';
import pkg from '../package.json' with { type: 'json' };
import { ChatGptEngine } from './ai/chatgpt.ts';
import { ClaudeEngine } from './ai/claude.ts';
import type { AiEngine } from './ai/engine.ts';
import { Assistant } from './ai/assistant.ts';
import { AttachmentReader } from './ai/attachments.ts';
import { FollowUps, remindAt } from './ai/followups.ts';
import { Helper } from './ai/helper.ts';
import { Knowledge } from './ai/knowledge.ts';
import { Mailbox } from './ai/mailbox.ts';
import { AiPipeline } from './ai/pipeline.ts';
import { Planner } from './ai/planning.ts';
import { Suggestions } from './ai/suggestions.ts';
import { DayView } from './ai/today.ts';
import type { FeedOptions } from './calendar/feed.ts';
import { Reading } from './ai/reading.ts';
import { Topics } from './ai/topics.ts';
import { Writing } from './ai/writing.ts';
import { CalendarService } from './calendar/service.ts';
import { Db } from './db.ts';
import { fillDemo } from './demo.ts';
import { EventBus } from './events.ts';
import { Automation } from './mail/automation.ts';
import { Certificates } from './mail/certificates.ts';
import { Drafts } from './mail/drafts.ts';
import { Outbox } from './mail/outbox.ts';
import { MailService } from './mail/service.ts';
import { MailStore } from './mail/store.ts';
import { MailTools } from './mail/tools.ts';
import { isQuiet } from './mail/quiet.ts';
import { Pim } from './pim.ts';
import { registerRoutes } from './routes.ts';
import { SecretBox } from './secrets.ts';
import { SettingsStore } from './settings.ts';
import { Updater, type UpdateOptions } from './update.ts';

/** The name of the version, with four parts; npm and the file names only know the first three. */
export const VERSION = pkg.displayVersion;

export interface StartOptions {
  dataDir: string; port?: number; host?: string; token?: string; secretKey?: Buffer; webDir: string; demo?: boolean;
  openExternal?: (url: string) => void;
  /** Languages of the system, best first. They decide what the language setting 'system' means. */
  languages?: string[];
  /** Called at the start and whenever the language setting changes. */
  onLanguage?: (wanted: Settings['language']) => void;
  /** Likewise for light and dark. */
  onTheme?: (wanted: Settings['theme'], accent: Settings['accent']) => void;
  /** Additional page address allowed to call the API (Vite during development). */
  devOrigin?: string;
  updates?: UpdateOptions;
  /** For tests. */
  chatgpt?: { issuer: string; apiBase: string };
  feeds?: FeedOptions;
}

/** Error texts are written for the user; programming errors and system messages are not. */
const isReadable = (e: Error) => !(e instanceof TypeError || e instanceof RangeError || e instanceof SyntaxError || e instanceof ReferenceError || 'code' in e);

export async function startServer(opts: StartOptions): Promise<{ url: string; port: number; token: string; updater: Updater; close(): Promise<void> }> {
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const token = opts.token ?? randomBytes(32).toString('base64url');
  const host = opts.host ?? '127.0.0.1';
  const openExternal = opts.openExternal ?? (() => {});

  const db = new Db(join(opts.dataDir, 'chatlook.db'));
  const box = opts.secretKey ? new SecretBox(opts.secretKey) : SecretBox.fromFile(opts.dataDir);
  const bus = new EventBus();
  const settings = new SettingsStore(db, box);
  const applyLanguage = async () => {
    const wanted = settings.get().language;
    await setLanguage(wanted, opts.languages ?? [Intl.DateTimeFormat().resolvedOptions().locale]);
    opts.onLanguage?.(wanted);
  };
  await applyLanguage();
  const applyTheme = () => { const { theme, accent } = settings.get(); opts.onTheme?.(theme, accent); };
  applyTheme();
  const store = new MailStore(db);
  store.sortOld();
  const mail = new MailService(db, box, settings, bus, store);
  const outbox = new Outbox(db, mail, bus, settings);
  const drafts = new Drafts(db, mail, outbox, bus);
  const calendar = new CalendarService(db, mail, outbox, bus);
  const pim = new Pim(db, mail, bus);
  const automation = new Automation(db, mail, outbox);
  const tools = new MailTools(db, mail, bus);
  const knowledge = new Knowledge(db);
  const claude = new ClaudeEngine(settings, opts.dataDir);
  const engines: Record<'chatgpt' | 'claude', AiEngine> = { chatgpt: new ChatGptEngine(settings, { openExternal, ...opts.chatgpt }), claude };
  const files = new AttachmentReader(db, mail);
  const mailbox = new Mailbox(db, mail, calendar, pim, settings, files, knowledge);
  const suggestions = new Suggestions(db, mail, bus);
  const ai = new AiPipeline(db, mail, settings, bus, knowledge, files, mailbox, suggestions, engines);
  const followUps = new FollowUps(db, mail, settings, bus, ai);
  const day = new DayView(db, mail, calendar, pim, settings, followUps, mailbox, ai);
  const assistant = new Assistant(db, mail, mailbox, ai, knowledge, pim, settings);
  const helper = new Helper(db, mail, settings, ai);
  const reading = new Reading(db, mail, settings, ai, files, mailbox), writing = new Writing(mail, settings, ai), topics = new Topics(db, mail, settings, ai);
  automation.topics = (m, list) => topics.judge(m, list);
  ai.topics = { wanted: () => automation.wantedTopics(), found: async (id, list, hits) => { topics.remember(id, list, hits); await automation.recognized(id, hits); } };
  const certificates = new Certificates(db, box, mail);
  if (opts.feeds) calendar.feeds = opts.feeds;
  calendar.birthdays = () => settings.get().showBirthdays;
  const planner = new Planner(db, mail, calendar, pim, settings, followUps, mailbox, knowledge, ai);
  ai.busy = (from, to) => calendar.busy(from, to);
  outbox.protection = (p, sender) => certificates.protection(p, sender);
  outbox.unsealed = async (m) => (await certificates.open(m.id)).inner;

  const updater = new Updater(VERSION, opts.dataDir, settings, bus, { ...opts.updates, auto: !!opts.updates?.auto && !opts.demo });

  mail.onArrival = async (ids, first) => {
    if (!first) { const gone = await tools.arrived(ids); ids = ids.filter((i) => !gone.has(i)); }
    calendar.processIncoming(ids);
    // Rules and automatic answers only concern mail that arrives while ChatLook is in use, not the initial import.
    // Answers go first: a rule may move the mail out of reach.
    if (!first) await automation.autoReply(ids);
    const noAi = first ? new Set<number>() : await automation.applyRules(ids);
    if (!first) suggestions.arrived(ids);
    ai.enqueueArrived(ids.filter((i) => !noAi.has(i)));
    if (first) return;
    followUps.arrived();
    const { notifyMail, quietFrom, quietUntil } = settings.get();
    if (notifyMail === 'none' || isQuiet(quietFrom, quietUntil)) return;
    const fresh = ids.map((i) => store.row(i)).filter((m) => m && !m.seen && store.folderRow(m.folder_id)?.role === 'inbox' && (notifyMail === 'all' || !store.isOther(m.id)));
    for (const m of fresh.slice(0, fresh.length > 3 ? 0 : 3)) bus.emit({ type: 'notify', kind: 'mail', title: m!.from_name || m!.from_addr, body: m!.subject || t('(No subject)'), messageId: m!.id });
    if (fresh.length > 3) bus.emit({ type: 'notify', kind: 'mail', title: t('New messages'), body: t('{n} new messages', { n: fresh.length }) });
  };
  mail.onSent = (ids) => followUps.sent(ids);
  outbox.onDelivered = (p, m) => {
    if (p.remindDays) followUps.add({ accountId: p.accountId, rfcId: m.messageId, person: m.to.map((a) => a.name || a.address).join(', '), subject: m.subject, sentAt: Date.now() }, 'waiting', '', remindAt(p.remindDays));
  };
  mail.onFullSync = async (accountId) => {
    if (mail.davPaused(accountId)) return;
    const results = await Promise.allSettled([calendar.syncRemote(accountId), pim.syncRemote(accountId)]);
    const failed = results.find((r) => r.status === 'rejected');
    if (mail.account(accountId).dav) mail.setDavError(accountId, failed ? failed.reason as Error : null);
    if (failed) throw failed.reason;
  };

  const app = Fastify({ bodyLimit: 80 * 1024 * 1024, logger: false });
  let port = 0;
  const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
  const cookie = `chatlook=${token}`;

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    // Other websites must not reach this server, not even through a DNS name pointing to this computer.
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, ...(host === '127.0.0.1' ? [] : [`${host}:${port}`])];
    if (!allowed.includes(req.headers.host ?? '')) return reply.code(403).send({ error: t('Unknown address.') });
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/api/oauth/callback') return;
    if (req.method !== 'GET' && (!req.headers.origin || ![`http://${req.headers.host}`, opts.devOrigin].includes(req.headers.origin))) return reply.code(403).send({ error: t('Unknown origin.') });
    if (req.method === 'GET' && same(url.searchParams.get('token') ?? '', token)) {
      url.searchParams.delete('token');
      // Never a protocol-relative target such as "//example.org".
      return reply.header('set-cookie', `${cookie}; Path=/; HttpOnly; SameSite=Strict`).redirect(`/${url.pathname.replace(/^\/+/, '')}${url.search}`);
    }
    const sent = (req.headers.cookie ?? '').split(/;\s*/).some((c) => same(c, cookie));
    if (!sent) return reply.code(401).type('text/plain; charset=utf-8').send(t('Please open ChatLook with the address shown at the start.'));
  });
  app.setErrorHandler((e: FastifyError, _req, reply) => {
    if (e instanceof ZodError) return reply.code(400).send({ error: t('Invalid input ({field}).', { field: e.issues[0]?.path.join('.') || '?' }) });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.statusCode === 413 ? t('The file is too large.') : t('Invalid request.') });
    if (isReadable(e)) return reply.code(400).send({ error: e.message });
    console.error(e);
    return reply.code(500).send({ error: t('Unexpected error. The log has the details.') });
  });
  registerRoutes(app, { db, bus, settings, mail, outbox, drafts, calendar, pim, knowledge, ai, assistant, suggestions, followUps, day, helper, planner, reading, writing, certificates, claude, automation, tools, updater, applyLanguage, applyTheme, demo: !!opts.demo, version: VERSION, port: () => port, openExternal });
  if (existsSync(opts.webDir)) {
    await app.register(fastifyStatic, {
      root: opts.webDir, cacheControl: false,
      setHeaders: (res) => { res.header('content-security-policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"); },
    });
  }

  await app.listen({ port: opts.port ?? 0, host });
  port = (app.server.address() as AddressInfo).port;

  if (opts.demo) fillDemo(db, store, settings);
  mail.start(); outbox.start(); drafts.start(); ai.start(); updater.start();
  const tick = () => {
    try {
      for (const m of mail.wakeSnoozed()) bus.emit({ type: 'notify', kind: 'snooze', title: t('Snoozed message'), body: m.subject || t('(No subject)'), messageId: m.id });
      calendar.checkReminders(); pim.checkReminders();
      if (!opts.demo) calendar.checkFeeds();
      followUps.check();
      void day.morning().then((b) => { if (b) { bus.emit({ type: 'tasks' }); bus.emit({ type: 'notify', kind: 'ai', title: t('Your day'), body: b.text.replace(/\s*\[M\d+\]/g, '').split('\n')[0]!.slice(0, 200) }); } }, (e: Error) => console.error('Overview:', e.message));
    } catch (e) { console.error('Reminders:', (e as Error).message); }
  };
  const timer = setInterval(tick, 30_000);
  tick();

  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}/`, port, token, updater,
    close: () => (closing ??= (async () => {
      clearInterval(timer);
      ai.stop(); followUps.stop(); claude.close();
      app.server.closeAllConnections();
      await app.close();
      await updater.stop();
      await outbox.stop();
      await drafts.stop();
      await mail.stop();
      db.close();
    })()),
  };
}
