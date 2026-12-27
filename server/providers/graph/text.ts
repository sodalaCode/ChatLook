// Small HTML <-> plain text converters. The text is for reading, searching and the AI, not for display as HTML.

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', zwnj: '', zwj: '', lrm: '', rlm: '',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', copy: '©', reg: '®', trade: '™', deg: '°', middot: '·', bull: '•', hellip: '…',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»',
  times: '×', frac12: '½', plusmn: '±', rarr: '→', larr: '←', ensp: ' ', emsp: ' ', thinsp: ' ',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z][a-z\d]{1,30}));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    if (code === 160) return ' ';
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}

export const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Drops an element including its content; an unclosed one swallows the rest, as in a browser. */
function dropElement(html: string, name: string): string {
  const open = new RegExp(`<${name}\\b`, 'gi');
  const close = new RegExp(`</${name}\\s*>`, 'gi');
  let out = ''; let from = 0;
  for (let hit = open.exec(html); hit; hit = open.exec(html)) {
    out += html.slice(from, hit.index);
    close.lastIndex = hit.index;
    const end = close.exec(html);
    if (!end) return out;
    from = open.lastIndex = close.lastIndex;
  }
  return out + html.slice(from);
}

interface Tag { name: string; closing: boolean; attrs: string; start: number; end: number }

/** Finds tags by hand: a regex that honours quoted ">" can be driven into quadratic time by a crafted mail. */
function* tags(html: string): Generator<Tag> {
  let quotes = true;
  for (let start = html.indexOf('<'); start >= 0;) {
    if (html.startsWith('<!--', start)) {
      const close = html.indexOf('-->', start + 4);
      const end = close < 0 ? html.length : close + 3;
      yield { name: '', closing: false, attrs: '', start, end };
      start = html.indexOf('<', end);
      continue;
    }
    const head = /^<(\/?)([a-z][a-z\d:]{0,40})/i.exec(html.slice(start, start + 44));
    const special = html[start + 1] === '!' || html[start + 1] === '?';
    if (!head && !special) { start = html.indexOf('<', start + 1); continue; }
    const from = start + (head ? head[0].length : 1);
    let end = quotes ? unquotedEnd(html, from) : -1;
    if (end < 0) { quotes = false; end = html.indexOf('>', from); } // broken quoting: stop honouring it
    if (end < 0) return;
    yield { name: head?.[2]!.toLowerCase() ?? '', closing: head?.[1] === '/', attrs: html.slice(from, end), start, end: end + 1 };
    start = html.indexOf('<', end + 1);
  }
}

function unquotedEnd(html: string, from: number): number {
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (c === '>') return i;
    if (c === '"' || c === "'") {
      i = html.indexOf(c, i + 1);
      if (i < 0) return -1;
    }
  }
  return -1;
}

const BLOCKS = new Set(['div', 'tr', 'section', 'article', 'header', 'footer', 'dt', 'dd', 'address', 'form', 'blockquote', 'ul', 'ol', 'table']);
const PARAGRAPHS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

export function htmlToText(html: string): string {
  let source = html;
  for (const name of ['head', 'style', 'script', 'title', 'template']) source = dropElement(source, name);

  const lines: string[] = [];
  // `line` only ever grows by +=; looking into it on every tag would make long lines quadratic. Hence `gap`.
  let line = ''; let gap = true; let pre = 0; let from = 0;
  let link: { href: string; label: string } | null = null;

  const text = (raw: string) => {
    if (!raw) return;
    if (pre) {
      const parts = decodeEntities(raw).split(/\r?\n/);
      line += parts[0]!;
      for (const part of parts.slice(1)) { lines.push(line); line = part; }
      gap = false;
      return;
    }
    let t = raw.replace(/[ \t\r\n\f]+/g, ' ');
    if (gap && t[0] === ' ') t = t.slice(1);
    if (!t) return;
    gap = t.endsWith(' ');
    t = decodeEntities(t);
    line += t;
    if (link) link.label += t;
  };
  /** Ends the current line; `blank` asks for an empty line before whatever follows. */
  const endLine = (blank = false) => {
    if (line.trim()) lines.push(line);
    line = ''; gap = true;
    if (blank && lines.length && lines.at(-1) !== '') lines.push('');
  };

  for (const tag of tags(source)) {
    text(source.slice(from, tag.start));
    from = tag.end;
    if (tag.name === 'br') { lines.push(line); line = ''; gap = true; }
    else if (tag.name === 'hr') { endLine(); lines.push('-----'); }
    else if (tag.name === 'pre') { endLine(); pre = Math.max(0, pre + (tag.closing ? -1 : 1)); }
    else if (tag.name === 'li') { endLine(); if (!tag.closing) line = '- '; }
    else if (tag.name === 'td' || tag.name === 'th') { if (tag.closing && !gap) { line += ' '; gap = true; } }
    else if (PARAGRAPHS.has(tag.name)) endLine(true);
    else if (BLOCKS.has(tag.name)) endLine();
    else if (tag.name === 'a' && !tag.closing) {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i.exec(tag.attrs);
      link = { href: decodeEntities((href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim()), label: '' };
    } else if (tag.name === 'a' && link) {
      const bare = (s: string) => s.trim().replace(/^(?:mailto:|https?:\/\/)/i, '').replace(/\/$/, '');
      if (/^(?:https?:|mailto:)/i.test(link.href) && link.label.trim() && bare(link.label) !== bare(link.href)) { line += `${gap ? '' : ' '}<${link.href}>`; gap = false; }
      link = null;
    }
  }
  text(source.slice(from));
  lines.push(line);
  return lines.map((l) => l.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function textToHtml(text: string): string {
  return `<div>${escapeHtml(text.replace(/\r\n?/g, '\n')).replace(/^ | (?= )/gm, '&nbsp;').replace(/\n/g, '<br>\n')}</div>`;
}
