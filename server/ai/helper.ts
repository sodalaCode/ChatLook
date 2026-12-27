import { t } from '../../shared/i18n.ts';
import type { ComposePayload, Rule } from '../../shared/types.ts';
import type { Db } from '../db.ts';
import { isAutomated } from '../mail/automation.ts';
import { ownText } from '../mail/check.ts';
import { stripQuoted } from '../mail/html.ts';
import type { MailService } from '../mail/service.ts';
import type { SettingsStore } from '../settings.ts';
import { isExcluded, isHidden } from './access.ts';
import type { AiPipeline } from './pipeline.ts';
import { checkSchema, checkShape, checkSystem, describe, fence, limit, ruleDraftShape, ruleSchema, ruleSystem, styleSchema, styleShape, styleSystem, who } from './prompts.ts';

const SAMPLES = { most: 30, least: 5, chars: 1_200 };

/** Smaller jobs the user starts by hand and whose result they see before it counts. */
export class Helper {
  #db: Db; #mail: MailService; #settings: SettingsStore; #ai: AiPipeline;
  constructor(db: Db, mail: MailService, settings: SettingsStore, ai: AiPipeline) { this.#db = db; this.#mail = mail; this.#settings = settings; this.#ai = ai; }

  /** Learns from sent mail how the user writes. */
  async style(): Promise<string> {
    const excluded = this.#settings.get().aiExcluded, perPerson = new Map<string, number>();
    const texts = this.#db.all(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.role = 'sent' ORDER BY m.date DESC LIMIT 600`)
      .filter((m) => !isHidden(m, excluded) && !isAutomated(m) && this.#mail.store.smime(m) !== 'sealed').map((m) => ({ to: String(m.to_json).toLowerCase(), text: (stripQuoted(m.text) || String(m.text)).trim() }))
      // Many different recipients say more than one long exchange.
      .filter((x) => { const n = perPerson.get(x.to) ?? 0; if (x.text.length < 60 || n >= 3) return false; perPerson.set(x.to, n + 1); return true; }).slice(0, SAMPLES.most);
    if (texts.length < SAMPLES.least) throw new Error(t('There are not enough sent messages yet to learn from.'));
    const mark = fence();
    // 'ask' keeps online sources out: these are messages to all kinds of people.
    const { value } = await this.#ai.run({ purpose: 'ask', system: styleSystem(), user: texts.map((x) => mark('Sent message', limit(x.text, SAMPLES.chars))).join('\n\n'), schema: styleSchema, validate: styleShape });
    return value.style.trim().slice(0, 4_000);
  }

  /** Turns a sentence into a rule. The user sees and stores it themself. */
  async rule(wish: string): Promise<{ rule: Omit<Rule, 'id'>; problem: string }> {
    const folders = [...new Set(this.#mail.store.folders().filter((f) => f.role !== 'outbox' && f.role !== 'drafts').map((f) => f.path))], categories = this.#mail.store.categories().map((c) => c.name);
    const { value } = await this.#ai.run({ purpose: 'triage', system: ruleSystem(), user: `Folders:\n${folders.join('\n')}\n\nCategories:\n${categories.join('\n') || 'none'}\n\nWish of the person: ${wish}`, schema: ruleSchema, validate: ruleDraftShape });
    const { problem, ...rule } = value, exact = (list: string[], v: string) => list.find((x) => x.toLowerCase() === v.trim().toLowerCase()) ?? '';
    return {
      problem: problem.trim(),
      rule: {
        ...rule, name: rule.name.trim() || t('Rule'), enabled: true, conditions: rule.conditions.map(({ field, value, not }) => ({ field, value: ['attachment', 'bulk', 'important', 'cc'].includes(field) ? '' : value.trim(), ...(not ? { not } : {}) })),
        // What does not exist stays empty, so that the user has to choose.
        actions: rule.actions.map((a) => ({ ...a, value: a.type === 'move' ? exact(folders, a.value) : a.type === 'category' ? exact(categories, a.value) : '' })),
      },
    };
  }

  /** Reads a mail once more before it is sent. Returns null if the AI must not see it. */
  async check(p: ComposePayload): Promise<string[] | null> {
    const excluded = this.#settings.get().aiExcluded, people = [...p.to, ...p.cc, ...p.bcc], source = p.relatedMessageId ? this.#mail.store.row(p.relatedMessageId) : undefined;
    if (p.encrypt || people.some((a) => isExcluded(a.address, excluded)) || (source && (isHidden(source, excluded) || this.#mail.store.smime(source) === 'sealed'))) return null;
    const mark = fence(), account = this.#mail.account(p.accountId);
    const files = [...p.attachments.map((a) => a.filename), ...p.forwardAttachmentIds.map((id) => this.#db.get('SELECT filename FROM attachments WHERE id = ?', id)?.filename as string)].filter(Boolean);
    const { value } = await this.#ai.run({
      purpose: 'triage', system: checkSystem(), schema: checkSchema, validate: checkShape,
      user: [
        `Today is ${new Date().toLocaleDateString('en-GB', { dateStyle: 'full' })}.`,
        mark('Message to be sent', `From: ${who({ name: account.name, address: p.from ?? account.email })}\nTo: ${p.to.map(who).join('; ')}\nCc: ${p.cc.map(who).join('; ') || 'nobody'}\nSubject: ${p.subject}\nAttached files: ${files.join(', ') || 'none'}\n\n${limit(ownText(p, this.#mail), 12_000)}`),
        source ? `${p.mode === 'forward' ? 'It forwards' : 'It answers'} this message${p.includeQuote ? ', which is quoted below it' : ''}:\n${mark('Message', describe(source, 12_000))}` : '',
      ].filter(Boolean).join('\n\n'),
    });
    return value.problems.map((x) => x.trim()).filter(Boolean).slice(0, 4);
  }
}
