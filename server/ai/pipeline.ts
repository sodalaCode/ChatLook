import { t } from '../../shared/i18n.ts';
import type { AiConnection, AiInfo, AiProvider, AiSource } from '../../shared/types.ts';
import { replySignature } from '../../shared/signature.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { isAutomated } from '../mail/automation.ts';
import { htmlToText, stripQuoted } from '../mail/html.ts';
import type { MailService } from '../mail/service.ts';
import type { SettingsStore } from '../settings.ts';
import { isExcluded, isHidden } from './access.ts';
import type { AttachmentReader } from './attachments.ts';
import { AiError, type AiEngine, type AiRequest, type AiResult, type AiTool } from './engine.ts';
import type { Knowledge } from './knowledge.ts';
import type { Mailbox, Mark } from './mailbox.ts';
import { mcpTools } from './mcp.ts';
import type { Suggestions } from './suggestions.ts';
import { describe, draftSchema, draftShape, draftSystem, fence, limit, triageSchema, triageShape, triageSystem, type Persona } from './prompts.ts';

const PARALLEL = 2, MAX_ATTEMPTS = 4, MAIL_CHARS = 24_000, HISTORY_CHARS = 4_000, HISTORY = 5;
/** Characters per attachment: enough to sort a mail, and enough to answer it. */
const FILE_GLANCE = 1_500, FILE_CHARS = 12_000, RELATED = 4, RELATED_CHARS = 1_200, EXAMPLES = 3, EXAMPLE_CHARS = 700;
/** Value of `forced` for “only look for appointments, tasks and contacts”. */
const SORT_ONLY = 2;

interface DraftResult { reply: string; confidence: AiInfo['confidence']; openQuestions: string[]; sources: AiSource[]; model: string; tokensIn: number; tokensOut: number }

export class AiPipeline {
  #db: Db; #mail: MailService; #settings: SettingsStore; #bus: EventBus; #knowledge: Knowledge; #files: AttachmentReader; #mailbox: Mailbox; #suggestions: Suggestions;
  readonly engines: Record<AiProvider, AiEngine>;
  #active = new Set<number>();
  #pausedUntil = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  pauseReason: string | null = null;
  /** What the rules of the user want to know about new mail; answered along with the sorting, without another request. */
  topics: { wanted: () => string[]; found: (id: number, topics: string[], hits: Set<string>) => Promise<void> } = { wanted: () => [], found: async () => {} };
  /** Busy intervals of the calendar, without titles. */
  busy: (from: number, to: number) => { start: number; end: number }[] = () => [];

  constructor(db: Db, mail: MailService, settings: SettingsStore, bus: EventBus, knowledge: Knowledge, files: AttachmentReader, mailbox: Mailbox, suggestions: Suggestions, engines: Record<AiProvider, AiEngine>) {
    this.#db = db; this.#mail = mail; this.#settings = settings; this.#bus = bus; this.#knowledge = knowledge; this.#files = files; this.#mailbox = mailbox; this.#suggestions = suggestions; this.engines = engines;
  }

  start() {
    this.#db.run(`UPDATE ai SET status = 'queued' WHERE status IN ('triaging', 'drafting')`);
    this.#pump();
  }
  stop() { this.#stopped = true; clearTimeout(this.#timer); }
  /** After a new sign-in or changed settings: try again right away. */
  resume() { this.#pausedUntil = 0; this.pauseReason = null; this.#pump(); }

  async connections(): Promise<AiConnection[]> { return Promise.all([this.engines.chatgpt.connection(), this.engines.claude.connection()]); }
  get #engine(): AiEngine { return this.engines[this.#settings.get().aiProvider]; }

  /** Why the AI must not see a message, or null. The one check for every way into the pipeline. */
  #refusal(m: Row): string | null {
    const list = this.#settings.get().aiExcluded;
    if (this.#mail.store.smime(m) === 'sealed') return t('Encrypted messages are not given to the AI.');
    if (m.no_ai) return t('A rule keeps this message from the AI.');
    if (isExcluded(m.from_addr, list)) return t('This sender is excluded from the AI in the settings.');
    return isHidden(m, list) ? t('Someone in this message is excluded from the AI in the settings.') : null;
  }
  /** Numbers of deleted mail are given out again, so what the AI wrote belongs to a message only if it is still the same one. */
  #same(m: Row): boolean { const now = this.#mail.store.row(m.id); return !!now && now.message_id === m.message_id && now.date === m.date; }
  #status(id: number): string | undefined { return this.#db.get('SELECT status FROM ai WHERE message_id = ?', id)?.status as string | undefined; }

  /** For everything the user triggers and waits for. */
  async run<T>(req: AiRequest<T>): Promise<AiResult<T>> {
    if (!this.#settings.get().aiEnabled) throw new Error(t('The AI is switched off. You can turn it on in the settings.'));
    return this.#engine.run(req);
  }

  /** Called for new mail in an inbox. Decides locally what is worth sending to the provider at all. */
  enqueueArrived(ids: number[]) {
    const s = this.#settings.get();
    if (!s.aiEnabled || !s.aiAuto) return;
    for (const id of ids) {
      const m = this.#mail.store.row(id);
      if (!m || this.#mail.isOwn(m.account_id, m.from_addr)) continue;
      const skip = this.#refusal(m) ?? (isAutomated(m) ? t('Automatically sent message.') : null);
      this.#put(id, skip ? 'skipped' : 'queued', skip, null, 0);
    }
    this.#pump();
  }
  /** The user asked for a (new) draft; `instruction` refines the existing one. `sortOnly` looks for appointments and the like without writing anything. */
  request(id: number, instruction: string | null, sortOnly = false) {
    const m = this.#mail.store.row(id);
    if (!m) throw new Error(t('The message no longer exists.'));
    if (!this.#settings.get().aiEnabled) throw new Error(t('The AI is switched off. You can turn it on in the settings.'));
    const refusal = this.#refusal(m);
    if (refusal) throw new Error(refusal);
    if (this.#active.has(id)) throw new Error(t('A draft for this message is already being written.'));
    this.#put(id, 'queued', null, instruction, sortOnly ? SORT_ONLY : 1);
    this.#pump();
  }
  discard(id: number) { this.#set(id, { status: 'discarded' }); }
  edit(id: number, draft: string) { this.#db.run('UPDATE ai SET draft = ? WHERE message_id = ?', draft, id); }

  #put(id: number, status: string, reason: string | null, instruction: string | null, forced: number) {
    this.#db.run(`INSERT INTO ai (message_id, status, reason, instruction, forced, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT (message_id) DO UPDATE SET status = ?2, reason = COALESCE(?3, reason), instruction = ?4, forced = ?5, error = NULL, attempts = 0, next_at = 0, updated_at = ?6`,
      id, status, reason, instruction, forced, Date.now());
    this.#bus.emit({ type: 'ai', messageId: id });
  }
  #set(id: number, values: Record<string, string | number | null>) {
    const keys = Object.keys(values);
    this.#db.run(`UPDATE ai SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE message_id = ?`, ...keys.map((k) => values[k]!), Date.now(), id);
    this.#bus.emit({ type: 'ai', messageId: id });
  }

  #pump() {
    clearTimeout(this.#timer);
    if (this.#stopped || !this.#settings.get().aiEnabled) return;
    const now = Date.now();
    if (now >= this.#pausedUntil) {
      while (this.#active.size < PARALLEL) {
        // Requests by hand first, then the newest mail: that is what the user will open next.
        const next = this.#db.all(`SELECT ai.message_id AS id FROM ai JOIN messages m ON m.id = ai.message_id
          WHERE ai.status = 'queued' AND ai.next_at <= ? ORDER BY ai.forced DESC, m.date DESC LIMIT ?`, now, PARALLEL + 1).find((r) => !this.#active.has(r.id));
        if (!next) break;
        this.#active.add(next.id);
        void this.#process(next.id).finally(() => { this.#active.delete(next.id); this.#pump(); });
      }
    }
    if (this.#db.get(`SELECT 1 FROM ai WHERE status = 'queued'`)) this.#timer = setTimeout(() => this.#pump(), 5_000);
  }

  #draftsToday(add = 0): number {
    const day = new Date().toLocaleDateString('sv-SE');
    if (add) this.#db.run('INSERT INTO ai_usage VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET drafts = drafts + excluded.drafts', day, add);
    return this.#db.get('SELECT drafts FROM ai_usage WHERE day = ?', day)?.drafts ?? 0;
  }

  async #process(id: number) {
    const m = this.#mail.store.row(id), job = this.#db.get('SELECT * FROM ai WHERE message_id = ?', id);
    if (!m || !job) return;
    // It may have waited for hours, and the user may have excluded someone since.
    const refusal = this.#refusal(m), revise = !!(job.instruction && job.draft);
    if (refusal) return this.#set(id, revise ? { status: 'ready', instruction: null, error: refusal } : { status: 'skipped', reason: refusal, instruction: null, error: null });
    if (!job.forced && this.#draftsToday() >= this.#settings.get().aiDailyLimit) {
      return this.#set(id, { status: 'skipped', reason: t('The daily limit for automatic drafts has been reached.') });
    }
    try {
      let queries: string[];
      if (!revise) {
        this.#set(id, { status: 'triaging' });
        const suggest = this.#settings.get().aiSuggestions || job.forced === SORT_ONLY;
        const topics = job.forced ? [] : this.topics.wanted();
        const t = await this.#engine.run({ purpose: 'triage', system: triageSystem(suggest, topics.length > 0), user: await this.#triageInput(m, suggest, topics), schema: triageSchema(suggest, topics.length > 0), validate: triageShape });
        if (!this.#same(m)) return;
        this.#set(id, { priority: t.value.priority, topic: t.value.topic.slice(0, 60), summary: t.value.summary, reason: t.value.reason, warning: t.value.warning.trim().slice(0, 300) || null, model: t.model, tokens_in: job.tokens_in + t.tokensIn, tokens_out: job.tokens_out + t.tokensOut });
        if (suggest) this.#suggestions.found(m, t.value);
        if (topics.length) await this.topics.found(id, topics, new Set(topics.filter((_, i) => t.value.topics.includes(i + 1))));
        if (this.#status(id) !== 'triaging' || !this.#same(m)) return; // discarded or answered meanwhile
        if ((!t.value.needsReply && !job.forced) || job.forced === SORT_ONLY) return this.#set(id, { status: 'not-needed' });
        queries = t.value.searchQueries;
      } else queries = [m.subject, job.instruction, job.summary ?? ''];
      this.#set(id, { status: 'drafting' });
      this.#draftsToday(1);
      const d = await this.#draftReply(m, queries, revise ? { previous: job.draft, instruction: job.instruction } : null, job.instruction);
      if (this.#status(id) !== 'drafting' || !this.#same(m)) return;
      this.#set(id, {
        status: 'ready', draft: d.reply, confidence: d.confidence, open_questions: JSON.stringify(d.openQuestions), sources: JSON.stringify(d.sources),
        model: d.model, error: null, instruction: null, is_example: 0, tokens_in: job.tokens_in + d.tokensIn, tokens_out: job.tokens_out + d.tokensOut,
      });
    } catch (e) { this.#failed(m, job, revise, e); }
  }

  #failed(m: Row, job: Row, revise: boolean, e: unknown) {
    const id = m.id as number, still = this.#same(m) && ['triaging', 'drafting'].includes(this.#status(id) ?? '');
    // A draft that only was to be changed stays as it is, together with what the user wrote into it.
    const keep = (error: string) => this.#set(id, { status: 'ready', instruction: null, error });
    const kind = e instanceof AiError ? e.kind : 'fatal';
    const message = e instanceof AiError ? e.message : t('Unexpected error while writing the draft.');
    if (!(e instanceof AiError)) console.error('AI:', (e as Error).message);
    if (kind === 'login' || kind === 'limit') {
      // Applies to every mail alike: keep the queue and wait instead of failing one by one.
      const isNew = this.pauseReason !== message;
      this.pauseReason = message;
      this.#pausedUntil = Date.now() + (kind === 'login' ? 24 * 3_600_000 : 30 * 60_000);
      if (still) { if (revise) keep(message); else this.#set(id, { status: 'queued', error: message }); }
      if (isNew) this.#bus.emit({ type: 'notify', kind: 'ai', title: t('AI paused'), body: message });
      return;
    }
    if (!still) return;
    const attempts = job.attempts + 1;
    if (kind === 'retry' && attempts < MAX_ATTEMPTS) this.#set(id, { status: 'queued', attempts, next_at: Date.now() + 10_000 * 3 ** job.attempts, error: message });
    else if (revise) keep(message);
    else this.#set(id, { status: 'error', attempts, error: message });
  }

  #persona(accountId: number): Persona {
    const a = this.#mail.account(accountId), s = this.#settings.get();
    return { name: a.name, email: a.email, aboutMe: s.aiAboutMe, style: s.aiStyle, learned: s.aiLearnedStyle, signature: htmlToText(replySignature(a)) };
  }
  #attachmentNames(id: number) { return this.#db.all('SELECT filename FROM attachments WHERE message_id = ? AND inline = 0', id).map((r) => r.filename as string); }

  /** Text of the attachments as part of a prompt; empty if there is nothing to read or the user does not want it. */
  async #fileTexts(m: Row, mark: Mark, chars: number): Promise<string> {
    if (!m.has_attachments || !this.#settings.get().aiAttachments) return '';
    return (await this.#files.ofMessage(m.id)).map((f) => mark(`Attachment ${f.name.replace(/[<>\n]/g, ' ')}`, limit(f.text, chars))).join('\n\n');
  }
  async #triageInput(m: Row, suggest: boolean, topics: string[]): Promise<string> {
    const mark = fence(), files = await this.#fileTexts(m, mark, FILE_GLANCE);
    const folders = suggest ? this.#suggestions.folders(m.account_id) : [];
    const matters = this.#settings.get().aiImportant.trim();
    return [`Mailbox owner: ${this.#mail.account(m.account_id).email}`, matters && `What matters to the mailbox owner, in their own words: ${matters}`, folders.length ? `Folders:\n${folders.map((f) => f.path).join('\n')}` : '', topics.length ? `Topics:\n${topics.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : '', mark('Message', describe(m, MAIL_CHARS, this.#attachmentNames(m.id), !!files)), files].filter(Boolean).join('\n\n');
  }
  /** Earlier mail with the same people and nobody else, so that a letter cannot ask for the contents of another. */
  #related(accountId: number, people: string[], queries: string[], exceptThread: string | undefined, mark: Mark): string {
    const rows = people.slice(0, 3).flatMap((person) => this.#mailbox.find(queries, { accountId, person, exceptThread }, RELATED)).slice(0, RELATED);
    return rows.length ? `Earlier messages with ${people.length > 1 ? 'these people' : 'this person'} that may help:\n${rows.map((r) => mark('Earlier message', describe(r, RELATED_CHARS))).join('\n\n')}` : '';
  }

  /** What the user wrote to this person before shows how the two talk to each other. Nobody else's mail is used for this. */
  #examples(accountId: number, person: string | undefined, exceptThread: string | undefined, mark: Mark): string {
    if (!person) return '';
    const excluded = this.#settings.get().aiExcluded;
    const rows = this.#db.all(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.role = 'sent' AND m.account_id = ? AND m.thread_id <> ?
      AND EXISTS (SELECT 1 FROM json_each(m.to_json) x WHERE json_extract(x.value, '$.address') = ? COLLATE NOCASE) ORDER BY m.date DESC LIMIT 12`, accountId, exceptThread ?? '', person)
      .filter((r) => !isHidden(r, excluded)).map((r) => (stripQuoted(r.text) || String(r.text)).trim()).filter((x) => x.length > 40).slice(0, EXAMPLES);
    return rows.length ? `Earlier messages of the person to this recipient. Take over salutation, closing and tone from them, not their contents:\n${rows.map((r) => mark('Own message', limit(r, EXAMPLE_CHARS))).join('\n\n')}` : '';
  }

  #calendar(): string {
    if (!this.#settings.get().aiCalendarContext) return '';
    const from = Date.now(), slots = this.busy(from, from + 14 * 86_400_000);
    const f = (t: number) => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return `Busy times in the next 14 days (only for suggesting appointments; do not mention reasons):\n${slots.length ? slots.slice(0, 60).map((s) => `${f(s.start)} – ${f(s.end)}`).join('\n') : 'no entries'}`;
  }

  async #generate(accountId: number, queries: string[], mark: Mark, parts: string[]): Promise<DraftResult> {
    const excerpts = this.#knowledge.search(queries.filter(Boolean));
    // Claude Code talks to the MCP servers itself.
    const tools: AiTool[] = this.#settings.get().aiProvider === 'chatgpt' ? await mcpTools(this.#settings) : [];
    if (tools.length && this.#knowledge.docs().length) tools.push({
      name: 'search_knowledge_base', description: 'Searches the person’s local documents. Pass a short query of keywords.',
      schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
      run: async (i) => {
        const hits = this.#knowledge.search([String(i['query'] ?? '')]);
        return { text: hits.map((h) => `[${h.title}]\n${h.text}`).join('\n\n') || 'No matches.', sources: [] };
      },
    });
    const s = this.#settings.get();
    const hasTools = tools.length > 0 || (s.aiProvider === 'claude' && (s.claudeTools.length > 0 || s.mcpServers.some((x) => x.enabled && x.allowedTools.length)));
    const user = [
      `Today is ${new Date().toLocaleDateString('en-GB', { dateStyle: 'full' })}.`, this.#calendar(),
      excerpts.length ? `Excerpts from the person’s knowledge base:\n${excerpts.map((e, i) => mark(`Q${i + 1}: ${e.title.replace(/[<>\n]/g, ' ')}`, e.text)).join('\n\n')}` : 'Nothing about this message was found in the knowledge base.',
      ...parts,
    ].filter(Boolean).join('\n\n');
    const r = await this.#engine.run({ purpose: 'draft', system: draftSystem(this.#persona(accountId), hasTools), user, schema: draftSchema, validate: draftShape, tools });
    const used = excerpts.filter((_, i) => r.value.usedSources.some((u) => new RegExp(`\\bQ${i + 1}\\b`).test(u))).map(({ text: _text, ...source }) => source);
    return { reply: r.value.reply.trim(), confidence: r.value.confidence, openQuestions: r.value.openQuestions, sources: [...used, ...r.sources].slice(0, 12), model: r.model, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
  }

  async #draftReply(m: Row, queries: string[], revise: { previous: string; instruction: string } | null, wish: string | null): Promise<DraftResult> {
    const excluded = this.#settings.get().aiExcluded, addresses = (r: Row): string[] => [...JSON.parse(r.to_json), ...JSON.parse(r.cc_json)].map((a: { address: string }) => a.address.toLowerCase());
    // Only what the other person wrote or received: a conversation may contain a mail to colleagues that is not meant for them.
    const others = new Set(this.#mail.isOwn(m.account_id, m.from_addr) ? addresses(m) : [String(m.from_addr).toLowerCase()]);
    const earlier = this.#mail.store.thread(m.id).filter((r) => r.id !== m.id && r.date <= m.date && !isHidden(r, excluded) && [String(r.from_addr).toLowerCase(), ...addresses(r)].some((a) => others.has(a))).slice(-HISTORY);
    const mark = fence(), files = await this.#fileTexts(m, mark, FILE_CHARS);
    return this.#generate(m.account_id, [m.subject, ...queries], mark, [
      this.#related(m.account_id, [m.from_addr], [m.subject, ...queries], m.thread_id, mark), this.#examples(m.account_id, m.from_addr, m.thread_id, mark),
      earlier.length ? `Conversation so far, oldest first:\n${earlier.map((r) => mark('Earlier message', describe(r, HISTORY_CHARS))).join('\n\n')}` : '',
      `Reply to this message:\n${mark('Message', describe(m, MAIL_CHARS, this.#attachmentNames(m.id), !!files))}`, files,
      revise ? `Current draft:\n<draft>\n${revise.previous}\n</draft>\nRevise it according to this request of the person: ${revise.instruction}` : wish ? `Request of the person for the reply: ${wish}` : '',
    ]);
  }

  /** Help in the compose window: writes or reworks text on request. */
  async compose(accountId: number, prompt: string, current: string, relatedMessageId: number | null, recipients: string[] = [], encrypt = false, /** In Bcc: the others must not learn of them. */ hidden: string[] = []): Promise<DraftResult> {
    const m = relatedMessageId ? this.#mail.store.row(relatedMessageId) : undefined, excluded = this.#settings.get().aiExcluded;
    if (!this.#settings.get().aiEnabled) throw new Error(t('The AI is switched off. You can turn it on in the settings.'));
    const refusal = encrypt ? t('Encrypted messages are not given to the AI.') : [...recipients, ...hidden].some((r) => isExcluded(r, excluded)) ? t('Someone in this message is excluded from the AI in the settings.') : m && this.#refusal(m);
    if (refusal) throw new Error(refusal);
    const mark = fence(), files = m ? await this.#fileTexts(m, mark, FILE_CHARS) : '';
    return this.#generate(accountId, [prompt, m?.subject ?? ''], mark, [
      this.#related(accountId, recipients, [prompt, m?.subject ?? ''], m?.thread_id, mark), this.#examples(accountId, recipients[0], m?.thread_id, mark),
      m ? `It refers to this message:\n${mark('Message', describe(m, MAIL_CHARS, this.#attachmentNames(m.id), !!files))}` : 'This is a new email, not a reply.', files,
      current.trim() ? `Current text:\n<draft>\n${current}\n</draft>` : '',
      `Instruction of the person: ${prompt}`,
    ]);
  }
}
