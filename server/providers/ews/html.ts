// Small conversions between the HTML Exchange stores and the plain text the app shows for replies and notes.

import { dropBetween, dropElements, replaceTag } from '../../mail/html.ts';

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  euro: '€', ndash: '–', mdash: '—', hellip: '…', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', bull: '•',
};

export function htmlToText(html: string): string {
  const source = dropElements(dropBetween(html, /<!--/, /-->/), ['style', 'script', 'head', 'title']).replace(/\s+/g, ' ');
  return replaceTag(replaceTag(source, /<br\b[^>]*>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n'), /<[^>]*>/g, '')
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
      if (name) return ENTITIES[name] ?? all;
      const code = parseInt(hex ?? dec, hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/(?<![ \t\u00a0])[ \t\u00a0]*\n[ \t\u00a0]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export const textToHtml = (text: string): string => '<html><body><div>'
  + text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>')
  + '</div></body></html>';

/** Text bodies come with CRLF and trailing blank lines. */
export const cleanText = (text: string): string => text.replace(/\r\n?/g, '\n').trimEnd();
