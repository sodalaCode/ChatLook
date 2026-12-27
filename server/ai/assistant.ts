import type { Address, ChatInfo, ChatTurn, MailRef, Proposal } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { MailService } from '../mail/service.ts';
import type { Knowledge } from './knowledge.ts';
import { mailRef, type Mailbox } from './mailbox.ts';
import type { AiPipeline } from './pipeline.ts';
import { period, real, short } from './planning.ts';
import { assistSchema, assistShape, askSystem, fence } from './prompts.ts';
import { isExcluded } from './access.ts';
import type { SettingsStore } from '../settings.ts';
import type { Pim } from '../pim.ts';
import type { z } from 'zod';

const HISTORY = 6;
const turn = (r: Row): ChatTurn => ({ id: r.id, chatId: r.chat_id, question: r.question, answer: r.answer, refs: JSON.parse(r.refs) as MailRef[], proposals: JSON.parse(r.proposals) as Proposal[], model: r.model, createdAt: r.created_at });

/** References are only worth something if the mail was really shown to the AI. */
export function cite(answer: string, seen: Map<number, MailRef>): { text: string; refs: MailRef[] } {
  const cited = new Set<number>();
  const text = answer.trim().replace(/\[M\d+(?:\s*[,;]\s*M?\d+)*\]/g, (group) => [...group.matchAll(/\d+/g)].map((x) => Number(x[0])).filter((id) => seen.has(id)).map((id) => { cited.add(id); return `[M${id}]`; }).join(' '));
  return { text, refs: [...cited].map((c) => seen.get(c)!) };
}

/** Questions to the whole mailbox. Runs only when the user asks, reads only, and has no way out: online sources are not available here. */
export class Assistant {
  #db: Db; #mail: MailService; #mailbox: Mailbox; #ai: AiPipeline; #knowledge: Knowledge; #pim: Pim; #settings: SettingsStore;
  constructor(db: Db, mail: MailService, mailbox: Mailbox, ai: AiPipeline, knowledge: Knowledge, pim: Pim, settings: SettingsStore) { this.#db = db; this.#mail = mail; this.#mailbox = mailbox; this.#ai = ai; this.#knowledge = knowledge; this.#pim = pim; this.#settings = settings; }

  chats(): ChatInfo[] {
    return this.#db.all(`SELECT chat_id AS id, MAX(created_at) AS at, (SELECT question FROM chat_turns f WHERE f.chat_id = t.chat_id ORDER BY id LIMIT 1) AS title
      FROM chat_turns t GROUP BY chat_id ORDER BY at DESC LIMIT 100`).map((r) => ({ id: r.id, title: r.title, updatedAt: r.at }));
  }
  /** Numbers of deleted mail are given out again, so a reference counts only if it still means the same mail. */
  #current(t: ChatTurn): ChatTurn { return { ...t, refs: t.refs.map((r) => { const m = this.#mail.store.row(r.id); return m && m.date === r.date && m.subject === r.subject ? r : { ...r, gone: true }; }) }; }
  turns(chatId: number): ChatTurn[] { return this.#db.all('SELECT * FROM chat_turns WHERE chat_id = ? ORDER BY id', chatId).map((r) => this.#current(turn(r))); }
  remove(chatId: number) { this.#db.run('DELETE FROM chat_turns WHERE chat_id = ?', chatId); }

  /** Only people the user knows or named get into a form: an address that merely stands in the text of a message does not. */
  #proposals(list: z.infer<typeof assistShape>['proposals'], seen: Map<number, MailRef>, asked: string): Proposal[] {
    const known = new Map<string, Address>(), excluded = this.#settings.get().aiExcluded;
    for (const id of seen.keys()) { const m = this.#mail.store.row(id); if (m) for (const a of [{ name: m.from_name, address: m.from_addr }, ...JSON.parse(m.to_json), ...JSON.parse(m.cc_json)] as Address[]) known.set(a.address.toLowerCase(), { name: a.name, address: a.address }); }
    for (const c of this.#pim.contacts()) if (c.email) known.set(c.email.toLowerCase(), { name: c.name, address: c.email });
    for (const [a] of asked.slice(0, 20_000).matchAll(/[^\s@<>,;()"]{1,64}@[^\s@<>,;()"]{1,190}/g)) { const address = a.replace(/[.?!:]+$/, ''); if (!known.has(address.toLowerCase())) known.set(address.toLowerCase(), { name: '', address }); }
    const people = (of: string[]) => [...new Map(of.slice(0, 50).flatMap((p) => { const a = known.get(p.trim().toLowerCase()); return a && !isExcluded(a.address, excluded) ? [[a.address.toLowerCase(), a] as const] : []; })).values()];
    return list.slice(0, 5).flatMap((p): Proposal[] => {
      const title = short(p.title), text = p.text.trim().slice(0, 20_000);
      if (p.kind === 'mail') {
        const id = Number(/^\[?M(\d+)\]?$/.exec(p.replyTo.trim())?.[1] ?? 0);
        return text ? [{ kind: 'mail', to: people(p.people), subject: title, text, replyTo: seen.has(id) ? id : null }] : [];
      }
      if (!title) return [];
      if (p.kind === 'event') return real(p.start) ? [{ kind: 'event', title, ...period(p.start, p.end), location: short(p.place), attendees: people(p.people) }] : [];
      return [{ kind: 'task', title, due: real(p.due) ? p.due.slice(0, 10) : null, notes: text.slice(0, 2_000) }];
    });
  }

  async ask(question: string, chatId: number | null): Promise<ChatTurn> {
    const earlier = chatId ? this.turns(chatId) : [];
    const mark = fence(), seen = new Map<number, MailRef>();
    for (const t of earlier) for (const r of t.refs) if (!r.gone) seen.set(r.id, r);
    const tools = this.#mailbox.tools(mark, seen);
    // A first search of our own: some plans do not let the model call tools at all.
    const hits = this.#mailbox.find([question, ...earlier.slice(-1).map((t) => `${t.question} ${question}`)], {}, 8);
    for (const h of hits) seen.set(h.id, mailRef(h));
    const docs = this.#knowledge.search([question], 3), now = Date.now();
    const user = [
      `Now it is ${new Date().toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' })}.`,
      earlier.length ? `Conversation so far:\n${earlier.slice(-HISTORY).map((t) => `Question: ${t.question}\nAnswer: ${t.answer}`).join('\n\n')}` : '',
      hits.length ? `First matches in the mailbox:\n${mark('Matches', hits.map((h) => this.#mailbox.line(h, 900)).join('\n\n'))}` : 'A first search of the mailbox found nothing.',
      docs.length ? `Excerpts from the person’s own documents:\n${mark('Documents', docs.map((d) => `[${d.title}]\n${d.text}`).join('\n\n'))}` : '',
      `Appointments of the next 14 days:\n${mark('Calendar', this.#mailbox.events(now - 86_400_000, now + 14 * 86_400_000))}`,
      `Question: ${question}`,
    ].filter(Boolean).join('\n\n');
    const owner = this.#mail.accounts()[0];
    const r = await this.#ai.run({ purpose: 'ask', system: askSystem(owner?.name || owner?.email || 'the person'), user, schema: assistSchema, validate: assistShape, tools });
    const { text: answer, refs } = cite(r.value.answer, seen), proposals = this.#proposals(r.value.proposals, seen, [question, ...earlier.map((t) => t.question)].join(' '));
    const id = chatId && earlier.length ? chatId : (this.#db.get('SELECT COALESCE(MAX(chat_id), 0) + 1 AS n FROM chat_turns')!.n as number);
    const saved = this.#db.run('INSERT INTO chat_turns (chat_id, question, answer, refs, proposals, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, question, answer, JSON.stringify(refs), JSON.stringify(proposals), r.model, now);
    return turn(this.#db.get('SELECT * FROM chat_turns WHERE id = ?', saved.id)!);
  }
}
