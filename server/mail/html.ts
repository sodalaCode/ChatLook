import { createHash } from 'node:crypto';
import sanitizeHtml from 'sanitize-html';

/** Second line of defence; the UI additionally renders mail in a scriptless sandbox with a strict CSP. */
export function cleanHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags, 'img', 'center', 'font', 'style', 'del', 'ins', 'u', 's', 'strike', 'map', 'area', 'details', 'summary',
    ],
    allowedAttributes: {
      '*': ['style', 'class', 'id', 'dir', 'lang', 'align', 'valign', 'title', 'width', 'height', 'bgcolor', 'color', 'background'],
      a: ['href', 'name', 'target', 'rel'], img: ['src', 'alt', 'border', 'usemap'], font: ['face', 'size'],
      table: ['border', 'cellpadding', 'cellspacing', 'role'], td: ['colspan', 'rowspan', 'nowrap'], th: ['colspan', 'rowspan', 'nowrap'],
      area: ['shape', 'coords', 'href', 'target'], ol: ['start', 'type'], blockquote: ['cite', 'type'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['http', 'https', 'data', 'cid'] },
    allowProtocolRelative: false,
    allowVulnerableTags: true, // <style>; harmless without scripts and with the CSP
    parseStyleAttributes: false,
    transformTags: { a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }) },
  });
}

/** Pictures in the text go along as parts of the mail, because most programs do not show data: addresses. */
export function takePictures(html: string): { html: string; pictures: { filename: string; contentType: string; content: Buffer; cid: string }[] } {
  const start = /<img\b[^<>]{0,4000}?\ssrc="data:(image\/(png|jpe?g|gif|webp|bmp));base64,/gi, pictures = new Map<string, { filename: string; contentType: string; content: Buffer; cid: string }>();
  let out = '', at = 0;
  for (let hit = start.exec(html); hit; hit = start.exec(html)) {
    const end = html.indexOf('"', start.lastIndex);
    if (end < 0) break;
    const content = Buffer.from(html.slice(start.lastIndex, end), 'base64'), cid = `${createHash('sha256').update(content).digest('hex').slice(0, 32)}@localhost`;
    if (!pictures.has(cid)) pictures.set(cid, { filename: `image${pictures.size + 1}.${hit[2]!.toLowerCase().replace('jpeg', 'jpg')}`, contentType: hit[1]!.toLowerCase(), content, cid });
    out += `${html.slice(at, start.lastIndex - `data:${hit[1]};base64,`.length)}cid:${cid}`;
    at = start.lastIndex = end;
  }
  return { html: out + html.slice(at), pictures: [...pictures.values()] };
}

/** Two simple questions instead of one pattern across the tag: that takes far too long for a crafted mail. */
export const hasRemoteImages = (html: string) =>
  (/<img\b/i.test(html) && /\bsrc\s*=\s*["']?https?:/i.test(html)) || /\bbackground\s*=\s*["']?https?:|url\(\s*["']?https?:/i.test(html);

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function textToHtml(text: string): string {
  return text.trim().split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Removes everything from one mark to the other. As a single pattern this takes quadratic time if the end is missing. */
export function dropBetween(html: string, open: RegExp, close: RegExp): string {
  const from = new RegExp(open, 'gi'), to = new RegExp(close, 'gi');
  let out = '', at = 0;
  for (let hit = from.exec(html); hit; hit = from.exec(html)) {
    to.lastIndex = from.lastIndex;
    if (!to.exec(html)) break;
    out += html.slice(at, hit.index);
    at = from.lastIndex = to.lastIndex;
  }
  return out + html.slice(at);
}
export const dropElements = (html: string, names: string[]) => names.reduce((s, n) => dropBetween(s, new RegExp(`<${n}\\b`), new RegExp(`</${n}\\s*>`)), html);
/** Replaces tags. What follows the last ">" cannot contain one, and looking there takes quadratic time. */
export function replaceTag(html: string, tag: RegExp, by: string): string {
  const end = html.lastIndexOf('>') + 1;
  return html.slice(0, end).replace(tag, by) + html.slice(end);
}

/** Small HTML to text conversion for bodies the user typed in the editor. */
export function htmlToText(html: string): string {
  const lines = replaceTag(dropElements(html, ['style', 'script', 'head']).replace(/\r?\n/g, ' ').replace(/<br(?:[\s/][^<>]{0,200})?>/gi, '\n'), /<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|tr|ul|ol|blockquote)>/gi, '\n');
  return replaceTag(lines, /<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => {
      if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
      const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Drops the quoted history below a reply so that it is not analysed twice. */
export function stripQuoted(text: string): string {
  const lines = text.split(/\r?\n/);
  const cut = lines.findIndex((l, i) => i > 0 && (
    // "-----Original message-----" in whatever language
    /^\s*-{4,}\s*[^-\s][^-]{2,60}-{4,}\s*$/.test(l) || /^\s*-{2,}\s*(Ursprüngliche Nachricht|Original Message|Weitergeleitete Nachricht|Forwarded message)/i.test(l) ||
    /^\s*(Am|On|Le|El|Il|Em)\b.{5,200}(schrieb|wrote|a écrit|escribió|ha scritto|escreveu)\b.*:?\s*$/i.test(l) ||
    (/^\s*(Von|From|De|Da|От|Kimden|Từ|Dari|จาก|发件人|寄件者|差出人|보낸 사람|من)\s?[:：]/.test(l) && lines.slice(i + 1, i + 5).filter((x) => /^\s*[^:：]{2,20}[:：]\s?\S/.test(x)).length > 1)
  ));
  return (cut > 0 ? lines.slice(0, cut) : lines).filter((l) => !/^\s*>/.test(l)).join('\n').trim();
}
