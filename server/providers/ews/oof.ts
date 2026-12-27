import { t } from '../../../shared/i18n.ts';
import type { AutoReply } from '../../../shared/types.ts';
import { EwsError } from './errors.ts';
import { htmlToText, textToHtml } from './html.ts';
import { descendant, el, find, textAt, type XmlNode } from './xml.ts';
import { formatDate, parseDate, type EwsClient } from './client.ts';

const YEAR = 365 * 86_400_000;

export class EwsAutoReply {
  readonly #client: EwsClient;
  constructor(client: EwsClient) { this.#client = client; }

  async #settings(): Promise<XmlNode> {
    const body = await this.#client.request(el('m:GetUserOofSettingsRequest', null, this.#mailbox()), { idempotent: true });
    this.#check(body);
    const settings = find(body, 'OofSettings');
    if (!settings) throw new EwsError('INVALID_RESPONSE');
    return settings;
  }
  #mailbox() { return el('t:Mailbox', null, el('t:Address', null, this.#client.email)); }
  #check(body: XmlNode): void {
    const message = descendant(body, 'ResponseMessage');
    if (message?.attrs.ResponseClass === 'Error') throw new EwsError(textAt(message, 'ResponseCode'));
  }

  async get(): Promise<AutoReply> {
    const s = await this.#settings();
    const state = textAt(s, 'OofState');
    const scheduled = state === 'Scheduled';
    const until = scheduled ? parseDate(textAt(s, 'Duration', 'EndTime')) || null : null;
    return {
      // Exchange leaves the state on "Scheduled" after the period has passed.
      enabled: state === 'Enabled' || (scheduled && (until ?? Infinity) > Date.now()),
      from: scheduled ? parseDate(textAt(s, 'Duration', 'StartTime')) || null : null, until,
      text: htmlToText(textAt(s, 'InternalReply', 'Message') || textAt(s, 'ExternalReply', 'Message')),
    };
  }

  async set(value: AutoReply): Promise<void> {
    const old = await this.#settings();
    const scheduled = value.enabled && (value.from !== null || value.until !== null);
    const from = value.from ?? Date.now();
    const until = value.until ?? from + 10 * YEAR;
    if (scheduled && until <= from) throw new Error(t('The automatic replies have to end after they start.'));
    // Keeps formatting done in Outlook as long as the text itself is the same.
    const reply = (name: string) => {
      const html = textAt(old, name, 'Message');
      return el(`t:${name}`, null, el('t:Message', null, htmlToText(html) === value.text.trim() ? html : textToHtml(value.text)));
    };
    this.#check(await this.#client.request(el('m:SetUserOofSettingsRequest', null,
      this.#mailbox(),
      el('t:UserOofSettings', null,
        el('t:OofState', null, scheduled ? 'Scheduled' : value.enabled ? 'Enabled' : 'Disabled'),
        // Who outside the company gets an answer stays as configured in Outlook; the app has no setting for it.
        el('t:ExternalAudience', null, textAt(old, 'ExternalAudience') || 'All'),
        scheduled ? el('t:Duration', null, el('t:StartTime', null, formatDate(from)), el('t:EndTime', null, formatDate(until))) : null,
        reply('InternalReply'), reply('ExternalReply'))), { idempotent: true }));
  }
}
