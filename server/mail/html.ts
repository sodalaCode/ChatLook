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

export const hasRemoteImages = (html: string) =>
  /<img[^>]+src\s*=\s*["']?https?:|\bbackground\s*=\s*["']?https?:|url\(\s*["']?https?:/i.test(html);

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function textToHtml(text: string): string {
  return text.trim().split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Small HTML to text conversion for bodies the user typed in the editor. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/\r?\n/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<li[^>]*>/gi, '\n- ').replace(/<\/(p|div|h[1-6]|tr|ul|ol|blockquote)>/gi, '\n')
    .replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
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
    /^\s*-{2,}\s*(Ursprüngliche Nachricht|Original Message|Weitergeleitete Nachricht)/i.test(l) ||
    /^\s*(Am|On)\b.{5,200}\b(schrieb|wrote)\b.*:?\s*$/i.test(l) ||
    (/^\s*(Von|From):\s/.test(l) && lines.slice(i + 1, i + 5).some((x) => /^\s*(Gesendet|Sent|Datum|Date|An|To):\s/.test(x)))
  ));
  return (cut > 0 ? lines.slice(0, cut) : lines).filter((l) => !/^\s*>/.test(l)).join('\n').trim();
}
