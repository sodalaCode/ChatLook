import { t } from '../../shared/i18n.ts';

/** A subject as a file name, ready for a Content-Disposition header. */
export const attachmentName = (subject: string) => encodeURIComponent(`${subject.replace(/[\x00-\x1f\\/:*?"<>|]+/g, ' ').trim().slice(0, 100).replace(/\p{Cs}/gu, '') || t('(No subject)')}.eml`).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
