import { t } from '../../shared/i18n.ts';
import type { Address, AutoReply, ComposePayload, Rule } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import { textToHtml } from './html.ts';
import type { Outbox } from './outbox.ts';
import type { MailService } from './service.ts';

export function ruleFromRow(r: Row): Rule {
  return { id: r.id, name: r.name, enabled: !!r.enabled, match: r.match, conditions: JSON.parse(r.conditions), actions: JSON.parse(r.actions), stop: !!r.stop };
}

const PREVIEW = 12, NOW = 30, MAX_TOPICS = 20;
type Condition = Rule['conditions'][number];
export const topicsOf = (rule: Pick<Rule, 'conditions'>) => rule.conditions.filter((c) => c.field === 'topic' && c.value.trim()).map((c) => c.value.trim());

/** `topics`: what the AI recognized. As long as it was not asked, conditions about a topic do not apply. */
export function matches(rule: Rule, m: Row, topics?: Set<string>, own: (address: string) => boolean = () => false): boolean {
  if (!rule.conditions.length) return false; // an empty rule must not swallow all mail
  // A condition that is not filled in never applies, not even turned around.
  const empty = (c: Condition) => !['attachment', 'bulk', 'important', 'cc'].includes(c.field) && !c.value.trim();
  const test = (c: Condition) => !empty(c) && (c.field !== 'topic' || !!topics) && plain(c) !== !!c.not;
  const plain = ({ field, value }: Condition): boolean => {
    const needle = value.trim().toLowerCase();
    if (field === 'topic') return topics!.has(value.trim());
    if (field === 'attachment') return !!m.has_attachments;
    if (field === 'bulk') return isAutomated(m);
    if (field === 'important') return m.importance === 'high';
    if (field === 'cc') { const mine = (json: string) => (JSON.parse(json) as Address[]).some((a) => own(a.address)); return !mine(m.to_json) && mine(m.cc_json); }
    // A whole address means this address, not one that ends or goes on like it: info@shop.example is not newsinfo@shop.example.
    if (field === 'from' && /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/.test(needle)) {
      const address = String(m.from_addr).toLowerCase(), at = address.indexOf(needle);
      return (at >= 0 && !/[\w.+-]$/.test(address.slice(0, at)) && address[at + needle.length] !== '.') || String(m.from_name).toLowerCase().includes(needle);
    }
    const hay = field === 'from' ? `${m.from_name} ${m.from_addr}` : field === 'to' ? `${m.to_json} ${m.cc_json}` : field === 'subject' ? m.subject : m.text;
    return String(hay).toLowerCase().includes(needle);
  };
  return rule.match === 'all' ? rule.conditions.every(test) : rule.conditions.some(test);
}

/** Automated senders: never auto-reply, never draft. */
export function isAutomated(m: Row | { headers: string; from_addr: string }): boolean {
  const h = JSON.parse(m.headers) as Record<string, string>;
  return !!h['list-unsubscribe'] || !!h['list-id'] || /^(bulk|list|junk)/i.test(h['precedence'] ?? '')
    || (!!h['auto-submitted'] && !/^no\b/i.test(h['auto-submitted'])) || h['return-path'] === '<>'
    || /(^|[._+-])(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?)([._+@-]|$)/i.test(m.from_addr);
}

export class Automation {
  #db: Db; #mail: MailService; #outbox: Outbox;
  /** Asks the AI which of these topics a message is about, for trying out rules. Null: it must not or cannot read it. */
  topics: (m: Row, topics: string[]) => Promise<Set<string> | null> = async () => null;
  /** Messages a rule has finished with: nothing further applies to them. */
  #stopped = new Set<number>();
  constructor(db: Db, mail: MailService, outbox: Outbox) { this.#db = db; this.#mail = mail; this.#outbox = outbox; }

  rules(): Rule[] { return this.#db.all('SELECT * FROM rules ORDER BY position, id').map(ruleFromRow); }

  #own = (m: Row) => (address: string) => this.#mail.isOwn(m.account_id, address);
  #enabled(): Rule[] { return this.rules().filter((r) => r.enabled); }
  /** Topics the AI is to look for while it sorts new mail. */
  wantedTopics(): string[] { return [...new Set(this.#enabled().flatMap(topicsOf))].slice(0, MAX_TOPICS); }

  /** Returns the ids that must not be handed to the AI. */
  async applyRules(ids: number[], spared = new Set<number>()): Promise<Set<number>> {
    const noAi = new Set<number>(), rules = this.#enabled();
    for (const id of ids) {
      for (const rule of rules) {
        const m = this.#mail.store.row(id);
        if (!m || this.#trashed(m)) { noAi.add(id); break; }
        if (!matches(rule, m, undefined, this.#own(m))) continue;
        if (await this.#carryOut(rule, m, spared.has(id))) noAi.add(id);
        if (rule.stop) { this.#stopped.add(id); if (this.#stopped.size > 1_000) this.#stopped.delete(this.#stopped.values().next().value!); break; }
      }
    }
    return noAi;
  }
  /** The AI has read a message in the inbox: now the rules about topics can apply, too. */
  async recognized(id: number, topics: Set<string>, spared = false) {
    if (this.#stopped.delete(id)) return;
    for (const rule of this.#enabled().filter((r) => topicsOf(r).length)) {
      const m = this.#mail.store.row(id);
      // Whoever has filed it by now does not want it moved again.
      if (!m || this.#mail.store.folderRow(m.folder_id)?.role !== 'inbox') return;
      if (matches(rule, m, undefined, this.#own(m)) || !matches(rule, m, topics, this.#own(m))) continue;
      await this.#carryOut(rule, m, spared);
      if (rule.stop) return;
    }
  }
  /** What a rule has put into the trash stays there; deleting it once more would be for good. */
  #trashed(m: Row) { return this.#mail.store.folderRow(m.folder_id)?.role === 'trash'; }
  /** Applies the rules to what is there already. What the user has flagged stays where it is. The AI only looks at the newest messages for which the other conditions leave it open. */
  async applyNow(ids: number[]) {
    const flagged = new Set(ids.filter((id) => this.#mail.store.row(id)?.flagged));
    await this.applyRules(ids, flagged);
    const rules = this.#enabled().filter((r) => topicsOf(r).length), topics = this.wantedTopics();
    let left = NOW;
    for (const id of rules.length ? ids : []) {
      const m = this.#mail.store.row(id);
      if (!m || this.#mail.store.folderRow(m.folder_id)?.role !== 'inbox' || !rules.some((r) => this.#undecided(r, m))) continue;
      if (left-- <= 0) return;
      const hits = await this.topics(m, topics);
      if (hits) await this.recognized(id, hits, flagged.has(id));
    }
  }
  /** Whether it takes the AI to tell if a rule applies. */
  #undecided(rule: Rule, m: Row): boolean {
    const others = rule.conditions.filter((c) => c.field !== 'topic'), local = others.length > 0 && matches({ ...rule, conditions: others }, m, undefined, this.#own(m));
    return rule.match === 'any' ? !local : !others.length || local;
  }

  /** Returns true if the message must not go to the AI afterwards. */
  async #carryOut(rule: Rule, m: Row, stays = false): Promise<boolean> {
    const id = m.id as number;
    let noAi = false;
    // Moving changes the location, so it goes last.
    const order = ['noAi', 'category', 'markRead', 'flag', 'move', 'archive', 'delete'];
    for (const a of [...rule.actions].sort((x, y) => order.indexOf(x.type) - order.indexOf(y.type))) {
      if (stays && ['move', 'archive', 'delete'].includes(a.type)) continue;
      try {
        if (a.type === 'noAi') { noAi = true; this.#db.run('UPDATE messages SET no_ai = 1 WHERE id = ?', id); }
        if (a.type === 'category') await this.#mail.act([id], { type: 'category', categoryId: this.#mail.store.categoryId(a.value) });
        if (a.type === 'markRead') await this.#mail.act([id], { type: 'read' });
        if (a.type === 'flag') await this.#mail.act([id], { type: 'flag' });
        if (a.type === 'move') {
          const target = this.#db.get('SELECT id FROM folders WHERE account_id = ? AND path = ?', m.account_id, a.value);
          if (target) await this.#mail.act([id], { type: 'move', folderId: target.id });
        }
        if (a.type === 'archive') await this.#mail.act([id], { type: 'archive' });
        // The text of a message can influence what the AI recognizes, so that alone never deletes anything.
        if (a.type === 'delete' && !topicsOf(rule).length && !this.#trashed(this.#mail.store.row(id) ?? m)) { noAi = true; await this.#mail.act([id], { type: 'delete' }); }
      } catch (e) { console.error(`Rule “${rule.name}”:`, (e as Error).message); }
    }
    return noAi;
  }

  /** Which mail in the inboxes a rule would catch, before it is stored. With the AI only the newest candidates are looked at. */
  async preview(input: Omit<Rule, 'id'>): Promise<{ total: number; found: number; examples: string[] }> {
    const rule = { id: 0, ...input }, asks = topicsOf(rule).length > 0;
    let rows = this.#db.all(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.role = 'inbox' ORDER BY m.date DESC LIMIT 2000`), found: Row[] = [];
    if (asks) {
      rows = rows.slice(0, PREVIEW);
      for (const m of rows) if (matches(rule, m, this.#undecided(rule, m) ? await this.topics(m, topicsOf(rule)) ?? undefined : undefined, this.#own(m))) found.push(m);
    } else found = rows.filter((m) => matches(rule, m, undefined, this.#own(m)));
    return { total: rows.length, found: found.length, examples: found.slice(0, 4).map((m) => `${m.from_name || m.from_addr}: ${m.subject || t('(No subject)')}`) };
  }

  /** Out-of-office answers for accounts whose server cannot do it (IMAP). Works while the app is running. */
  async autoReply(ids: number[]) {
    for (const id of ids) {
      const m = this.#mail.store.row(id);
      if (!m) continue;
      const account = this.#mail.account(m.account_id);
      if (account.capabilities.autoReply || !m.from_addr || isAutomated(m)) continue;
      const config: AutoReply = await this.#mail.getAutoReply(account.id);
      const now = Date.now();
      if (!config.enabled || !config.text.trim() || (config.from && now < config.from) || (config.until && now > config.until) || (config.from && m.date < config.from)) continue;
      const own = [account.email, ...account.aliases.map((a) => a.address)].map((a) => a.toLowerCase()), sender = String(m.from_addr).toLowerCase();
      const suppress = (JSON.parse(m.headers) as Record<string, string>)['x-auto-response-suppress'] ?? '';
      const people = `${m.to_json} ${m.cc_json}`.toLowerCase();
      if (own.includes(sender) || /all|oof|autoreply/i.test(suppress) || !own.some((a) => people.includes(a))) continue;
      // Once per sender: this also ends any loop between two auto-responders.
      if (!this.#db.run('INSERT OR IGNORE INTO auto_replied VALUES (?, ?, ?)', account.id, sender, now).changes) continue;
      const payload: ComposePayload = {
        accountId: account.id, mode: 'new', to: [{ name: m.from_name, address: m.from_addr }], cc: [], bcc: [],
        subject: t('Automatic reply: {subject}', { subject: m.subject }), html: textToHtml(config.text), relatedMessageId: null, includeQuote: false,
        forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false,
      };
      this.#outbox.enqueue(payload, now, { headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' } });
    }
  }
}
