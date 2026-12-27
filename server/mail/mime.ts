import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { t } from '../../shared/i18n.ts';
import type { Address } from '../../shared/types.ts';
import type { OutgoingMail, RemoteMessage } from '../providers/types.ts';
import { protectMail } from './smime.ts';

export const KEPT_HEADERS = ['list-unsubscribe', 'list-unsubscribe-post', 'list-id', 'precedence', 'auto-submitted', 'x-auto-response-suppress', 'return-path', 'authentication-results'];

const fmt = (a: Address) => ({ name: a.name, address: a.address });

/** Renders an outgoing mail as RFC 5322 bytes. Bcc is kept only when asked for (drafts, server-side submission). */
export function buildMime(mail: OutgoingMail, opts: { keepBcc?: boolean } = {}): Promise<Buffer> {
  const headers: Record<string, string> = { ...mail.headers };
  if (mail.requestReadReceipt) headers['Disposition-Notification-To'] = mail.from.address;
  if (mail.importance !== 'normal') { // MailComposer itself ignores its `priority` option
    headers['Importance'] = mail.importance;
    headers['X-Priority'] = mail.importance === 'high' ? '1 (Highest)' : '5 (Lowest)';
  }
  const node = new MailComposer({
    from: fmt(mail.from),
    to: mail.to.map(fmt), cc: mail.cc.map(fmt), bcc: mail.bcc.map(fmt),
    replyTo: mail.replyTo?.map(fmt),
    subject: mail.subject, html: mail.html, text: mail.text,
    messageId: mail.messageId,
    inReplyTo: mail.inReplyTo || undefined,
    references: mail.references.length ? mail.references : undefined,
    headers,
    attachments: mail.attachments.map((a) => ({
      filename: a.filename, contentType: a.contentType, content: a.content, cid: a.cid,
      // Otherwise the text of an attached message would be mixed with the own one at the other end.
      ...(/^message\//i.test(a.contentType) && { contentDisposition: 'attachment' as const }),
    })),
    icalEvent: mail.ics ? { method: mail.ics.method, content: mail.ics.content, filename: 'invite.ics' } : undefined,
    // Content comes from the user or the mail store, never from paths or URLs.
    disableFileAccess: true, disableUrlAccess: true,
  }).compile();
  (node as unknown as { keepBcc: boolean }).keepBcc = !!opts.keepBcc;
  return new Promise((resolve, reject) => node.build((err, buf) => (err ? reject(err) : resolve(mail.smime ? protectMail(buf, mail.smime) : buf))));
}

function addresses(value: AddressObject | AddressObject[] | undefined): Address[] {
  const list = value ? (Array.isArray(value) ? value : [value]) : [];
  return list.flatMap((o) => o.value).flatMap((a) => a.group ?? [a])
    .filter((a) => a.address).map((a) => ({ name: a.name || '', address: a.address! }));
}

function headerText(mail: ParsedMail, name: string): string {
  const line = mail.headerLines.find((h) => h.key === name)?.line ?? '';
  return line.slice(line.indexOf(':') + 1).replace(/\r?\n\s+/g, ' ').trim();
}

export type ParsedContent = Omit<RemoteMessage, 'remoteId' | 'seen' | 'flagged' | 'answered' | 'isDraft' | 'categories'>;

/** Parses raw RFC 5322 bytes. Attachment remoteIds are the attachment's index in the parsed mail. */
export async function parseMime(source: Buffer, fallbackDate = 0): Promise<ParsedContent> {
  const mail = await simpleParser(source);
  const refs = mail.references ? (Array.isArray(mail.references) ? mail.references : [mail.references]) : [];
  const headers: Record<string, string> = {};
  for (const h of KEPT_HEADERS) { const v = headerText(mail, h); if (v) headers[h] = v; }
  const calendar = mail.attachments.find((a) => a.contentType === 'text/calendar');
  const importance = (headerText(mail, 'importance') || headerText(mail, 'x-priority')).toLowerCase();
  return {
    messageId: mail.messageId ?? '', inReplyTo: mail.inReplyTo ?? '', references: refs,
    from: addresses(mail.from)[0] ?? { name: '', address: '' },
    to: addresses(mail.to), cc: addresses(mail.cc), bcc: addresses(mail.bcc), replyTo: addresses(mail.replyTo),
    subject: mail.subject ?? '', date: mail.date?.getTime() || fallbackDate || Date.now(),
    html: mail.html || null, text: mail.text ?? '',
    importance: /^(high|[12])/.test(importance) ? 'high' : /^(low|[45])/.test(importance) ? 'low' : 'normal',
    attachments: mail.attachments.map((a, i) => ({
      remoteId: String(i), filename: a.filename || (a.contentType === 'message/rfc822' ? t('Message.eml') : `${t('Attachment')}-${i + 1}`),
      contentType: a.contentType, size: a.size, inline: !!a.related || /pkcs7-signature/i.test(a.contentType) || (a.contentDisposition === 'inline' && !a.filename),
    })),
    ics: calendar ? calendar.content.toString('utf8') : null,
    headers,
  };
}

export async function attachmentFromMime(source: Buffer, index: number): Promise<Buffer> {
  const mail = await simpleParser(source, { skipTextToHtml: true, skipHtmlToText: true, skipImageLinks: true });
  const part = mail.attachments[index];
  if (!part) throw new Error(t('The attachment was not found on the server.'));
  return part.content;
}
