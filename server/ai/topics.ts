import { z } from 'zod';
import type { Db, Row } from '../db.ts';
import { stripQuoted } from '../mail/html.ts';
import type { MailService } from '../mail/service.ts';
import type { SettingsStore } from '../settings.ts';
import { isHidden } from './access.ts';
import type { AiPipeline } from './pipeline.ts';
import { describe, fence, object, UNTRUSTED } from './prompts.ts';

const schema = object({ topics: { type: 'array', items: { type: 'integer' } } }), shape = z.object({ topics: z.array(z.number()) });
const SYSTEM = `You decide which topics an email is about. ${UNTRUSTED.replace(' and point them out in “reason” or “openQuestions”', '')}
Reply only with a JSON object with the field “topics”: the numbers of all topics from the list that the message is clearly about. A topic that is only mentioned in passing does not count. An empty list is a normal answer.`;

/** Which of the topics in the user's rules a message is about. New mail is judged while it is sorted; this is for trying out rules on mail that is already there. */
export class Topics {
  #db: Db; #mail: MailService; #settings: SettingsStore; #ai: AiPipeline;
  constructor(db: Db, mail: MailService, settings: SettingsStore, ai: AiPipeline) { this.#db = db; this.#mail = mail; this.#settings = settings; this.#ai = ai; }

  remember(id: number, topics: string[], hits: Set<string>) {
    this.#db.tx(() => { for (const x of topics) this.#db.run('INSERT OR REPLACE INTO topic_hits (message_id, topic, hit) VALUES (?, ?, ?)', id, x, Number(hits.has(x))); });
  }
  /** Null if the AI must not read the message. */
  async judge(m: Row, topics: string[]): Promise<Set<string> | null> {
    const known = new Map(this.#db.all('SELECT topic, hit FROM topic_hits WHERE message_id = ?', m.id).map((r) => [r.topic as string, !!r.hit])), open = topics.filter((x) => !known.has(x));
    const hits = new Set(topics.filter((x) => known.get(x)));
    if (!open.length) return hits;
    if (isHidden(m, this.#settings.get().aiExcluded) || this.#mail.store.smime(m) === 'sealed') return null;
    const { value } = await this.#ai.run({ purpose: 'triage', system: SYSTEM, user: `Topics:\n${open.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\n${fence()('Message', describe({ ...m, text: stripQuoted(m.text) || m.text }, 4_000))}`, schema, validate: shape });
    const found = new Set(open.filter((_, i) => value.topics.includes(i + 1)));
    if (this.#mail.store.row(m.id)) this.remember(m.id, open, found);
    return new Set([...hits, ...found]);
  }
}
