import { t } from '../../shared/i18n.ts';

/** A name that every system accepts, without folders in it. */
export const fileName = (name: string) => name.replace(/[\x00-\x1f\\/:*?"<>|]+/g, ' ').trim().replace(/^\.+/, '').slice(0, 100).replace(/\p{Cs}/gu, '');
/** A subject as a file name, ready for a Content-Disposition header. */
export const attachmentName = (subject: string, type = 'eml') => encodeURIComponent(`${fileName(subject) || t('(No subject)')}.${type}`).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
