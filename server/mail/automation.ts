import { t } from '../../shared/i18n.ts';
import type { AutoReply, ComposePayload, Rule } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import { textToHtml } from './html.ts';
import type { Outbox } from './outbox.ts';
import type { MailService } from './service.ts';

export function ruleFromRow(r: Row): Rule {
  return { id: r.id, name: r.name, enabled: !!r.enabled, match: r.match, conditions: JSON.parse(r.conditions), actions: JSON.parse(r.actions), stop: !!r.stop };
}

export function matches(rule: Rule, m: Row): boolean {
  if (!rule.conditions.length) return false; // an empty rule must not swallow all mail
  const test = ({ field, value }: Rule['conditions'][number]) => {
    const needle = value.trim().toLowerCase();
    if (field === 'attachment') return !!m.has_attachments;
    if (!needle) return false;
    const hay = field === 'from' ? `${m.from_name} ${m.from_addr}` : field === 'to' ? `${m.to_json} ${m.cc_json}` : field === 'subject' ? m.subject : m.text;
    return String(hay).toLowerCase().includes(needle);
  };
  return rule.match === 'all' ? rule.conditions.every(test) : rule.conditions.some(test);
}

/** Automated senders: never auto-reply, never draft. */
export function isAutomated(m: Row): boolean {
  const h = JSON.parse(m.headers) as Record<string, string>;
  return !!h['list-unsubscribe'] || !!h['list-id'] || /^(bulk|list|junk)/i.test(h['precedence'] ?? '')
    || (!!h['auto-submitted'] && !/^no\b/i.test(h['auto-submitted'])) || h['return-path'] === '<>'
    || /(^|[._+-])(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?)([._+@-]|$)/i.test(m.from_addr);
}

export class Automation {
  #db: Db; #mail: MailService; #outbox: Outbox;
  constructor(db: Db, mail: MailService, outbox: Outbox) { this.#db = db; this.#mail = mail; this.#outbox = outbox; }

  rules(): Rule[] { return this.#db.all('SELECT * FROM rules ORDER BY position, id').map(ruleFromRow); }

  /** Returns the ids that must not be handed to the AI. */
  async applyRules(ids: number[]): Promise<Set<number>> {
    const noAi = new Set<number>();
    const rules = this.rules().filter((r) => r.enabled);
    for (const id of ids) {
      for (const rule of rules) {
        const m = this.#mail.store.row(id);
        if (!m) { noAi.add(id); break; }
        if (!matches(rule, m)) continue;
        // Moving changes the location, so it goes last.
        const order = ['noAi', 'category', 'markRead', 'flag', 'move', 'delete'];
        for (const a of [...rule.actions].sort((x, y) => order.indexOf(x.type) - order.indexOf(y.type))) {
          try {
            if (a.type === 'noAi') { noAi.add(id); this.#db.run('UPDATE messages SET no_ai = 1 WHERE id = ?', id); }
            if (a.type === 'category') await this.#mail.act([id], { type: 'category', categoryId: this.#mail.store.categoryId(a.value) });
            if (a.type === 'markRead') await this.#mail.act([id], { type: 'read' });
            if (a.type === 'flag') await this.#mail.act([id], { type: 'flag' });
            if (a.type === 'move') {
              const target = this.#db.get('SELECT id FROM folders WHERE account_id = ? AND path = ?', m.account_id, a.value);
              if (target) await this.#mail.act([id], { type: 'move', folderId: target.id });
            }
            if (a.type === 'delete') { noAi.add(id); await this.#mail.act([id], { type: 'delete' }); }
          } catch (e) { console.error(`Rule “${rule.name}”:`, (e as Error).message); }
        }
        if (rule.stop) break;
      }
    }
    return noAi;
  }

  /** Which mail in the inboxes a rule would catch, before it is stored. */
  preview(rule: Omit<Rule, 'id'>): { total: number; found: number; examples: string[] } {
    const rows = this.#db.all(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.role = 'inbox' ORDER BY m.date DESC LIMIT 2000`), found = rows.filter((m) => matches({ id: 0, ...rule }, m));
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
