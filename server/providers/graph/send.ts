import { t } from '../../../shared/i18n.ts';
import { buildMime } from '../../mail/mime.ts';
import { AuthError, NotSentError, type OutgoingMail } from '../types.ts';
import { GraphError, seg, type GraphClient } from './client.ts';
import { remove } from './messages.ts';

/** Graph takes requests of about 4 MB, and base64 adds a third. */
const MAX_REQUEST = 3_000_000;
/** Upload sessions expect multiples of 320 KiB and recommend less than 4 MB. */
const CHUNK = 10 * 320 * 1024;
const MAX_ATTACHMENT = 150 * 1024 * 1024;

const mimeBody = (mime: Buffer) => ({ type: 'text/plain', data: mime.toString('base64') });

/** Only for errors after which the mail has certainly not left. */
function notSent(error: unknown): NotSentError {
  if (error instanceof NotSentError) return error;
  const permanent = error instanceof GraphError && error.status >= 400 && error.status < 500 && ![401, 404, 408, 409, 429].includes(error.status);
  const result = new NotSentError(error instanceof Error ? error.message : t('The message could not be sent.'), permanent);
  result.cause = error;
  return result;
}

async function submit(work: Promise<unknown>): Promise<void> {
  try { await work; } catch (error) {
    if (error instanceof AuthError || (error instanceof GraphError && error.notExecuted)) throw notSent(error);
    throw new Error(`${t('It is unclear whether the message was sent. Please look in the “Sent” folder.')} ${error instanceof Error ? error.message : ''}`.trim());
  }
}

/**
 * Transport passes submitted MIME on "more or less intact" (Graph docs), so a Bcc
 * header could reach the recipients. MIME therefore never contains one; mail with
 * Bcc goes through a draft whose blind recipients are set as a message property.
 */
export async function sendMail(client: GraphClient, mail: OutgoingMail): Promise<void> {
  let mime: Buffer;
  let draftId: string | null = null;
  try {
    mime = await buildMime(mail);
    if (mail.bcc.length || mime.length > MAX_REQUEST) draftId = await createDraft(client, mail, mime);
  } catch (error) {
    throw notSent(error);
  }
  if (!draftId) return submit(client.send('POST', '/me/sendMail', { body: mimeBody(mime), timeoutMs: 180_000 }));
  try {
    await submit(client.send('POST', `/me/messages/${seg(draftId)}/send`, { timeoutMs: 180_000 }));
  } catch (error) {
    // After an unclear outcome the draft stays: it is the evidence that nothing was sent.
    if (error instanceof NotSentError) await discard(client, draftId);
    throw error;
  }
}

/** Creates a complete draft in the drafts folder and returns its id. */
export async function createDraft(client: GraphClient, mail: OutgoingMail, wholeMime?: Buffer): Promise<string> {
  const tooBig = mail.attachments.find((a) => a.content.length > MAX_ATTACHMENT);
  if (tooBig) throw new NotSentError(t('An attachment is larger than 150 MB. Microsoft 365 does not accept files of that size.'), true);

  const mime = wholeMime ?? await buildMime(mail);
  if (mail.smime && mime.length > MAX_REQUEST) throw new NotSentError(t('Signed or encrypted messages must not be larger than 3 MB with Microsoft 365.'), true);
  const separate = mime.length > MAX_REQUEST ? mail.attachments : [];
  const body = mimeBody(separate.length ? await buildMime({ ...mail, attachments: [] }) : mime);
  const draft = await client.send('POST', '/me/messages', { body, timeoutMs: 180_000 });
  const id = String(draft?.id ?? '');
  if (!id) throw new Error(t('Microsoft 365 did not create the draft.'));
  try {
    for (const a of separate) await attach(client, id, a);
    if (mail.bcc.length) await setBcc(client, id, mail);
  } catch (error) {
    await discard(client, id);
    throw error;
  }
  return id;
}

async function setBcc(client: GraphClient, id: string, mail: OutgoingMail): Promise<void> {
  const bccRecipients = mail.bcc.map((a) => ({ emailAddress: { address: a.address, ...(a.name && { name: a.name }) } }));
  const saved = await client.send('PATCH', `/me/messages/${seg(id)}`, { json: { bccRecipients } });
  if ((saved?.bccRecipients?.length ?? 0) < bccRecipients.length) throw new Error(t('The Bcc recipients could not be set.'));
}

async function attach(client: GraphClient, messageId: string, a: OutgoingMail['attachments'][number]): Promise<void> {
  const path = `/me/messages/${seg(messageId)}/attachments`;
  const inline = a.cid ? { isInline: true, contentId: a.cid } : {};
  if (a.content.length < MAX_REQUEST * 0.9) {
    await client.send('POST', path, {
      json: { '@odata.type': '#microsoft.graph.fileAttachment', name: a.filename, contentType: a.contentType, contentBytes: a.content.toString('base64'), ...inline },
      timeoutMs: 180_000,
    });
    return;
  }
  const size = a.content.length;
  const session = await client.send('POST', `${path}/createUploadSession`, {
    json: { AttachmentItem: { attachmentType: 'file', name: a.filename, size, contentType: a.contentType, ...inline } },
  });
  if (typeof session?.uploadUrl !== 'string') throw new Error(t('Microsoft 365 rejected the upload of the attachment.'));
  for (let start = 0; start < size;) {
    const end = Math.min(start + CHUNK, size);
    const answer = await client.upload(session.uploadUrl, a.content.subarray(start, end), `bytes ${start}-${end - 1}/${size}`);
    const expected = parseInt(answer?.nextExpectedRanges?.[0] ?? answer?.NextExpectedRanges?.[0] ?? '', 10);
    start = expected > start && expected < end ? expected : end;
  }
}

async function discard(client: GraphClient, id: string): Promise<void> {
  await remove(client, [id]).catch(() => {});
}

/** The previous version is removed only once the new one is complete. */
export async function saveDraft(client: GraphClient, mail: OutgoingMail, previousId: string | null): Promise<string> {
  const id = await createDraft(client, mail);
  if (previousId && previousId !== id) await discard(client, previousId);
  return id;
}
