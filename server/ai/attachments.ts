import { extname } from 'node:path';
import { t } from '../../shared/i18n.ts';
import type { Db } from '../db.ts';
import type { MailService } from '../mail/service.ts';
import { extractText, SUPPORTED } from './knowledge.ts';

const MAX_BYTES = 20 * 1024 * 1024, MAX_CHARS = 400_000;
/** Enough for that many characters, with all that office programs write around them. More would only hold up everything else. */
const LOOK = 8 * 1024 * 1024;
const BY_TYPE: Record<string, string> = {
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/csv': '.csv', 'text/html': '.html', 'message/rfc822': '.eml',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
};

export interface FileText { id: number; name: string; text: string; error: string | null }

/** Text of attachments. Each file is loaded from the server once; afterwards its text is kept. */
export class AttachmentReader {
  #db: Db; #mail: MailService;
  constructor(db: Db, mail: MailService) { this.#db = db; this.#mail = mail; }

  async read(id: number): Promise<FileText> {
    const a = this.#db.get('SELECT * FROM attachments WHERE id = ?', id);
    if (!a) throw new Error(t('The attachment no longer exists.'));
    const known = this.#db.get('SELECT * FROM attachment_texts WHERE attachment_id = ?', id);
    if (known) return { id, name: a.filename, text: known.text, error: known.error };
    const ext = SUPPORTED.includes(extname(a.filename).toLowerCase()) ? extname(a.filename).toLowerCase() : BY_TYPE[a.content_type];
    let text = '', error: string | null = null;
    if (!ext) error = 'No text can be read from this type of file.';
    else if (a.size > MAX_BYTES) error = 'The file is too large to be read.';
    else {
      const { content } = await this.#mail.attachment(id); // a failed connection is not remembered
      try { text = (await extractText(`x${ext}`, content, LOOK)).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_CHARS); } catch { error = 'The file could not be read.'; }
      if (!text && !error) error = 'The file contains no text; it is probably a scan.';
    }
    if (this.#db.get('SELECT 1 FROM attachments WHERE id = ?', id)) this.#db.run('INSERT OR REPLACE INTO attachment_texts VALUES (?, ?, ?)', id, text, error);
    return { id, name: a.filename, text, error };
  }

  /** The readable files of a mail, for a prompt. Whatever cannot be loaded is left out. */
  async ofMessage(messageId: number, max = 3): Promise<FileText[]> {
    const out: FileText[] = [];
    for (const a of this.#db.all('SELECT id FROM attachments WHERE message_id = ? AND inline = 0 ORDER BY id LIMIT 12', messageId)) {
      if (out.length >= max) break;
      const f = await this.read(a.id).catch(() => null);
      if (f?.text) out.push(f);
    }
    return out;
  }
}
