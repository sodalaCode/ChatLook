import type { AiConnection, AiInfo, AiProvider, AiSource } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { isAutomated } from '../mail/automation.ts';
import { htmlToText } from '../mail/html.ts';
import type { MailService } from '../mail/service.ts';
import type { SettingsStore } from '../settings.ts';
import { AiError, type AiEngine, type AiTool } from './engine.ts';
import type { Knowledge } from './knowledge.ts';
import { mcpTools } from './mcp.ts';
import { describe, draftSchema, draftShape, draftSystem, fence, triageSchema, triageShape, triageSystem, type Persona } from './prompts.ts';

const PARALLEL = 2, MAX_ATTEMPTS = 4, MAIL_CHARS = 24_000, HISTORY_CHARS = 4_000, HISTORY = 5;

interface DraftResult { reply: string; confidence: AiInfo['confidence']; openQuestions: string[]; sources: AiSource[]; model: string; tokensIn: number; tokensOut: number }

export class AiPipeline {
  #db: Db; #mail: MailService; #settings: SettingsStore; #bus: EventBus; #knowledge: Knowledge;
  readonly engines: Record<AiProvider, AiEngine>;
  #active = new Set<number>();
  #pausedUntil = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  pauseReason: string | null = null;
  /** Busy intervals of the calendar, without titles. */
  busy: (from: number, to: number) => { start: number; end: number }[] = () => [];

  constructor(db: Db, mail: MailService, settings: SettingsStore, bus: EventBus, knowledge: Knowledge, engines: Record<AiProvider, AiEngine>) {
    this.#db = db; this.#mail = mail; this.#settings = settings; this.#bus = bus; this.#knowledge = knowledge; this.engines = engines;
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

  #excluded(m: Row): boolean {
    const addr = String(m.from_addr).toLowerCase();
    return this.#settings.get().aiExcluded.map((e) => e.trim().toLowerCase()).filter(Boolean)
      .some((e) => (e.includes('@') && !e.startsWith('@') ? addr === e : addr.endsWith(`@${e.replace(/^@/, '')}`) || addr.endsWith(`.${e.replace(/^@/, '')}`)));
  }

  /** Called for new mail in an inbox. Decides locally what is worth sending to the provider at all. */
  enqueueArrived(ids: number[]) {
    const s = this.#settings.get();
    if (!s.aiEnabled || !s.aiAuto) return;
    for (const id of ids) {
      const m = this.#mail.store.row(id);
      if (!m || m.from_addr.toLowerCase() === this.#mail.account(m.account_id).email.toLowerCase()) continue;
      const skip = this.#excluded(m) ? 'Absender ist von der KI ausgeschlossen.' : isAutomated(m) ? 'Automatisch versendete Nachricht.' : null;
      this.#put(id, skip ? 'skipped' : 'queued', skip, null, false);
    }
    this.#pump();
  }
  /** The user asked for a (new) draft; `instruction` refines the existing one. */
  request(id: number, instruction: string | null) {
    const m = this.#mail.store.row(id);
    if (!m) throw new Error('Die Nachricht gibt es nicht mehr.');
    if (!this.#settings.get().aiEnabled) throw new Error('Die KI ist ausgeschaltet. Sie lässt sich in den Einstellungen aktivieren.');
    if (this.#excluded(m)) throw new Error('Dieser Absender ist in den Einstellungen von der KI ausgeschlossen.');
    if (this.#active.has(id)) throw new Error('Für diese Nachricht wird gerade ein Entwurf erstellt.');
    this.#put(id, 'queued', null, instruction, true);
    this.#pump();
  }
  discard(id: number) { this.#set(id, { status: 'discarded' }); }
  edit(id: number, draft: string) { this.#db.run('UPDATE ai SET draft = ? WHERE message_id = ?', draft, id); }

  #put(id: number, status: string, reason: string | null, instruction: string | null, forced: boolean) {
    this.#db.run(`INSERT INTO ai (message_id, status, reason, instruction, forced, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT (message_id) DO UPDATE SET status = ?2, reason = COALESCE(?3, reason), instruction = ?4, forced = ?5, error = NULL, attempts = 0, next_at = 0, updated_at = ?6`,
      id, status, reason, instruction, Number(forced), Date.now());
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
    if (!job.forced && this.#draftsToday() >= this.#settings.get().aiDailyLimit) {
      return this.#set(id, { status: 'skipped', reason: 'Das Tageslimit für automatische Entwürfe ist erreicht.' });
    }
    try {
      let queries: string[];
      if (!job.instruction || !job.draft) {
        this.#set(id, { status: 'triaging' });
        const t = await this.#engine.run({ purpose: 'triage', system: triageSystem, user: this.#triageInput(m), schema: triageSchema, validate: triageShape });
        if (!this.#mail.store.row(id)) return;
        this.#set(id, { priority: t.value.priority, topic: t.value.topic.slice(0, 60), summary: t.value.summary, reason: t.value.reason, model: t.model, tokens_in: job.tokens_in + t.tokensIn, tokens_out: job.tokens_out + t.tokensOut });
        if (!t.value.needsReply && !job.forced) return this.#set(id, { status: 'not-needed' });
        queries = t.value.searchQueries;
      } else queries = [m.subject, job.instruction, job.summary ?? ''];
      this.#set(id, { status: 'drafting' });
      this.#draftsToday(1);
      const d = await this.#draftReply(m, queries, job.instruction && job.draft ? { previous: job.draft, instruction: job.instruction } : null, job.instruction);
      if (this.#db.get('SELECT status FROM ai WHERE message_id = ?', id)?.status !== 'drafting') return; // discarded or answered meanwhile
      this.#set(id, {
        status: 'ready', draft: d.reply, confidence: d.confidence, open_questions: JSON.stringify(d.openQuestions), sources: JSON.stringify(d.sources),
        model: d.model, error: null, instruction: null, is_example: 0, tokens_in: job.tokens_in + d.tokensIn, tokens_out: job.tokens_out + d.tokensOut,
      });
    } catch (e) { this.#failed(id, job, e); }
  }

  #failed(id: number, job: Row, e: unknown) {
    const kind = e instanceof AiError ? e.kind : 'fatal';
    const message = e instanceof AiError ? e.message : 'Unerwarteter Fehler beim Erstellen des Entwurfs.';
    if (!(e instanceof AiError)) console.error('KI:', (e as Error).message);
    if (kind === 'login' || kind === 'limit') {
      // Applies to every mail alike: keep the queue and wait instead of failing one by one.
      const isNew = this.pauseReason !== message;
      this.pauseReason = message;
      this.#pausedUntil = Date.now() + (kind === 'login' ? 24 * 3_600_000 : 30 * 60_000);
      this.#set(id, { status: 'queued', error: message });
      if (isNew) this.#bus.emit({ type: 'notify', kind: 'ai', title: 'KI pausiert', body: message });
      return;
    }
    const attempts = job.attempts + 1;
    if (kind === 'retry' && attempts < MAX_ATTEMPTS) this.#set(id, { status: 'queued', attempts, next_at: Date.now() + 10_000 * 3 ** job.attempts, error: message });
    else this.#set(id, { status: 'error', attempts, error: message });
  }

  #persona(accountId: number): Persona {
    const a = this.#mail.account(accountId), s = this.#settings.get();
    return { name: a.name, email: a.email, aboutMe: s.aiAboutMe, style: s.aiStyle, signature: htmlToText(a.signature) };
  }
  #attachmentNames(id: number) { return this.#db.all('SELECT filename FROM attachments WHERE message_id = ? AND inline = 0', id).map((r) => r.filename as string); }

  #triageInput(m: Row): string {
    return `Postfachinhaber: ${this.#mail.account(m.account_id).email}\n\n${fence()('E-Mail', describe(m, MAIL_CHARS, this.#attachmentNames(m.id)))}`;
  }

  #calendar(): string {
    if (!this.#settings.get().aiCalendarContext) return '';
    const from = Date.now(), slots = this.busy(from, from + 14 * 86_400_000);
    const f = (t: number) => new Date(t).toLocaleString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    return `Belegte Zeiten in den nächsten 14 Tagen (nur für Terminvorschläge; Gründe nicht nennen):\n${slots.length ? slots.slice(0, 60).map((s) => `${f(s.start)} – ${f(s.end)}`).join('\n') : 'keine Einträge'}`;
  }

  async #generate(accountId: number, queries: string[], parts: (mark: (label: string, body: string) => string) => string[]): Promise<DraftResult> {
    const mark = fence();
    const excerpts = this.#knowledge.search(queries.filter(Boolean));
    // Claude Code talks to the MCP servers itself.
    const tools: AiTool[] = this.#settings.get().aiProvider === 'chatgpt' ? await mcpTools(this.#settings) : [];
    if (tools.length && this.#knowledge.docs().length) tools.push({
      name: 'wissensdatenbank_suchen', description: 'Durchsucht die lokalen Dokumente der Person. Kurze Schlagwort-Anfrage angeben.',
      schema: { type: 'object', properties: { anfrage: { type: 'string' } }, required: ['anfrage'], additionalProperties: false },
      run: async (i) => {
        const hits = this.#knowledge.search([String(i['anfrage'] ?? '')]);
        return { text: hits.map((h) => `[${h.title}]\n${h.text}`).join('\n\n') || 'Keine Treffer.', sources: [] };
      },
    });
    const s = this.#settings.get();
    const hasTools = tools.length > 0 || (s.aiProvider === 'claude' && (s.claudeTools.length > 0 || s.mcpServers.some((x) => x.enabled && x.allowedTools.length)));
    const user = [
      `Heute ist ${new Date().toLocaleDateString('de-DE', { dateStyle: 'full' })}.`, this.#calendar(),
      excerpts.length ? `Auszüge aus der Wissensdatenbank der Person:\n${excerpts.map((e, i) => mark(`Q${i + 1}: ${e.title.replace(/[<>\n]/g, ' ')}`, e.text)).join('\n\n')}` : 'Zu dieser Mail wurde in der Wissensdatenbank nichts gefunden.',
      ...parts(mark),
    ].filter(Boolean).join('\n\n');
    const r = await this.#engine.run({ purpose: 'draft', system: draftSystem(this.#persona(accountId), hasTools), user, schema: draftSchema, validate: draftShape, tools });
    const used = excerpts.filter((_, i) => r.value.usedSources.some((u) => new RegExp(`\\bQ${i + 1}\\b`).test(u))).map(({ text: _text, ...source }) => source);
    return { reply: r.value.reply.trim(), confidence: r.value.confidence, openQuestions: r.value.openQuestions, sources: [...used, ...r.sources].slice(0, 12), model: r.model, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
  }

  #draftReply(m: Row, queries: string[], revise: { previous: string; instruction: string } | null, wish: string | null): Promise<DraftResult> {
    const earlier = this.#mail.store.thread(m.id).filter((r) => r.id !== m.id && r.date <= m.date).slice(-HISTORY);
    return this.#generate(m.account_id, [m.subject, ...queries], (mark) => [
      earlier.length ? `Bisheriger Verlauf, älteste zuerst:\n${earlier.map((r) => mark('Verlauf', describe(r, HISTORY_CHARS))).join('\n\n')}` : '',
      `Auf diese Mail soll geantwortet werden:\n${mark('E-Mail', describe(m, MAIL_CHARS, this.#attachmentNames(m.id)))}`,
      revise ? `Bisheriger Entwurf:\n<entwurf>\n${revise.previous}\n</entwurf>\nÜberarbeite ihn nach diesem Wunsch der Person: ${revise.instruction}` : wish ? `Wunsch der Person zur Antwort: ${wish}` : '',
    ]);
  }

  /** Help in the compose window: writes or reworks text on request. */
  compose(accountId: number, prompt: string, current: string, relatedMessageId: number | null): Promise<DraftResult> {
    const m = relatedMessageId ? this.#mail.store.row(relatedMessageId) : undefined;
    if (!this.#settings.get().aiEnabled) throw new Error('Die KI ist ausgeschaltet. Sie lässt sich in den Einstellungen aktivieren.');
    if (m && this.#excluded(m)) throw new Error('Dieser Absender ist in den Einstellungen von der KI ausgeschlossen.');
    return this.#generate(accountId, [prompt, m?.subject ?? ''], (mark) => [
      m ? `Bezug ist diese Mail:\n${mark('E-Mail', describe(m, MAIL_CHARS))}` : 'Es geht um eine neue E-Mail, nicht um eine Antwort.',
      current.trim() ? `Bisheriger Text:\n<entwurf>\n${current}\n</entwurf>` : '',
      `Auftrag der Person: ${prompt}`,
    ]);
  }
}
