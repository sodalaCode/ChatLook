import { extname } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { t } from '../../shared/i18n.ts';
import type { AiSource, KnowledgeDoc } from '../../shared/types.ts';
import type { Db } from '../db.ts';
import { dropBetween, htmlToText } from '../mail/html.ts';
import { parseMime } from '../mail/mime.ts';

const CHUNK = 1400, OVERLAP = 200, MAX_BYTES = 50 * 1024 * 1024;
const TEXT_TYPES = ['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.yml', '.yaml', '.xml', '.rtf'];
export const SUPPORTED = [...TEXT_TYPES, '.html', '.htm', '.pdf', '.docx', '.pptx', '.xlsx', '.eml'];

const decode = (b: Uint8Array) => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
};
const xmlText = (xml: string) => htmlToText(xml);

/** Attributes and content of elements that do not contain each other. One pattern for it all takes quadratic time if an end is missing. */
function* elements(xml: string, name: string): Generator<[attrs: string, body: string]> {
  const open = new RegExp(`<${name}(\\s[^<>]*)?/?>`, 'g'), close = `</${name}>`;
  for (let hit = open.exec(xml); hit; hit = open.exec(xml)) {
    const attrs = hit[1] ?? '';
    if (hit[0].endsWith('/>')) { yield [attrs, '']; continue; }
    const end = xml.indexOf(close, open.lastIndex);
    if (end < 0) return;
    yield [attrs, xml.slice(open.lastIndex, end)];
    open.lastIndex = end + close.length;
  }
}

/** A small file can unpack to far more than fits into memory. */
const MAX_UNPACKED = 160 * 1024 * 1024, MAX_CHARS = 20_000_000;
/** The parts with text, of which `most` bytes in all are looked at. */
const PARTS = /^(word\/document|xl\/sharedStrings|xl\/worksheets\/sheet\d+|ppt\/slides\/slide\d+)\.xml$/;
function office(ext: string, data: Uint8Array, most: number): string {
  let unpacked = 0, open = most;
  const files = unzipSync(data, { filter: (f) => PARTS.test(f.name) && f.originalSize < 80 * 1024 * 1024 && (unpacked += f.originalSize) < MAX_UNPACKED });
  const read = (name: string) => {
    const part = files[name]?.subarray(0, open);
    if (!part) return '';
    open -= part.length;
    return strFromU8(part);
  };
  const numbered = (re: RegExp) => Object.keys(files).filter((n) => re.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (ext === '.docx') return xmlText(read('word/document.xml').replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '<br>').replace(/<\/w:tc>/g, ' | '));
  if (ext === '.pptx') return numbered(/^ppt\/slides\/slide\d+\.xml$/).map((n) => xmlText(read(n).replace(/<\/a:p>/g, '<br>'))).join('\n\n');
  // Each text is only unpacked when a cell uses it, and once.
  const strings = Array.from(elements(read('xl/sharedStrings.xml'), 'si'), ([, body]) => body), ready = new Map<string, string>();
  const shared = (v: string) => { let text = ready.get(v); if (text === undefined) ready.set(v, text = xmlText(dropBetween(strings[Number(v)] ?? '', /<rPh\b/, /<\/rPh>/))); return text; };
  open = most; // the texts and the cells that use them
  let left = Math.min(MAX_CHARS, most); // one long text can be used in any number of cells
  const cell = ([attrs, body]: [string, string]) => {
    const v = [...elements(body, 'v')][0]?.[1] ?? '';
    const text = (/t="s"/.test(attrs) ? shared(v) : v || xmlText(body)).slice(0, left);
    left -= text.length;
    return text;
  };
  return numbered(/^xl\/worksheets\/sheet\d+\.xml$/).map((n) => Array.from(elements(read(n), 'row'), ([, row]) => Array.from(elements(row, 'c'), cell).join(' | ')).join('\n')).join('\n\n');
}

/** How long the pages of a PDF that others have sent may take. */
const PDF_TIME = 10_000;
/** `most`: how much of a file is looked at, for those that others have sent. */
export async function extractText(name: string, data: Buffer, most = Infinity): Promise<string> {
  const ext = extname(name).toLowerCase();
  if (ext === '.pdf') {
    const { extractText: pdf, getDocumentProxy } = await import('unpdf'), doc = await getDocumentProxy(new Uint8Array(data)), pages: string[] = [];
    // Page by page, so that everything else gets its turn in between.
    try {
      for (let n = 1, left = most / 16, end = Date.now() + PDF_TIME; n <= doc.numPages && left > 0 && (most === Infinity || Date.now() < end); n++) {
        const { text } = await pdf(doc, { pages: [n], mergePages: true });
        pages.push(text); left -= text.length;
        await new Promise((next) => setImmediate(next));
      }
    } finally { await doc.loadingTask.destroy(); }
    return pages.join('\n');
  }
  if (['.docx', '.pptx', '.xlsx'].includes(ext)) return office(ext, new Uint8Array(data), most);
  if (ext === '.eml') { const m = await parseMime(data); return `${m.subject}\n${m.from.name} ${m.from.address}\n\n${m.text}`; }
  if (['.html', '.htm'].includes(ext)) return htmlToText(decode(data).slice(0, most));
  if (TEXT_TYPES.includes(ext)) return decode(data).slice(0, most);
  throw new Error(t('Files of the type {type} are not supported. Possible are: {list}', { type: ext || '?', list: SUPPORTED.join(', ') }));
}

/** Splits at paragraph or sentence borders, with a little overlap so that no statement is cut in half. */
export function chunk(text: string): string[] {
  const t = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const out: string[] = [];
  for (let pos = 0; pos < t.length;) {
    let end = Math.min(pos + CHUNK, t.length);
    if (end < t.length) {
      const window = t.slice(pos + CHUNK / 2, end);
      const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. ') + 1, window.lastIndexOf('\n'));
      if (cut > 0) end = pos + CHUNK / 2 + cut;
    }
    out.push(t.slice(pos, end).trim());
    pos = end >= t.length ? t.length : Math.max(end - OVERLAP, pos + 1);
  }
  return out.filter(Boolean);
}

const STOP = new Set('aber alle als am an auch auf aus bei bin bis bitte da dann das dass dem den der des die dies diese dieser doch ein eine einem einen einer eines er es für haben hallo hat ich ihr ihre ihnen im in ist ja kann können mein mit nach nicht noch nur oder sehr sich sie sind so über um und uns unser unsere vom von vor war was wenn wer wie wir wird zu zum zur the and for with that this you your our are have has from will can please'.split(' '));

/** Any of the words, for a full text index; null if nothing is left to look for. Prefixes instead of stemming: "Lieferzeiten" also finds "Lieferzeit". */
export function anyWord(q: string): string | null {
  const words = [...new Set((q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w)))].slice(0, 24);
  return words.map((w) => (w.length > 5 ? `"${w.slice(0, Math.max(5, w.length - 2))}"*` : `"${w}"`)).join(' OR ') || null;
}

export class Knowledge {
  #db: Db;
  constructor(db: Db) { this.#db = db; }

  docs(): KnowledgeDoc[] {
    return this.#db.all('SELECT d.*, COUNT(c.id) AS chunks FROM docs d LEFT JOIN chunks c ON c.doc_id = d.id GROUP BY d.id ORDER BY d.name COLLATE NOCASE')
      .map((r) => ({ id: r.id, name: r.name, bytes: r.bytes, chunks: r.chunks, addedAt: r.added_at }));
  }
  async add(name: string, data: Buffer): Promise<void> {
    if (data.length > MAX_BYTES) throw new Error(t('The file is larger than 50 MB.'));
    const parts = chunk(await extractText(name, data));
    if (!parts.length) throw new Error(t('No text was found in the file. Scanned PDFs need text recognition first.'));
    this.#db.tx(() => {
      this.#db.run('DELETE FROM docs WHERE name = ?', name); // a new version replaces the old one
      const { id } = this.#db.run('INSERT INTO docs (name, bytes, added_at) VALUES (?, ?, ?)', name, data.length, Date.now());
      parts.forEach((text, seq) => {
        const c = this.#db.run('INSERT INTO chunks (doc_id, seq, text) VALUES (?, ?, ?)', id, seq, text);
        this.#db.run('INSERT INTO chunks_fts (rowid, name, text) VALUES (?, ?, ?)', c.id, name.replace(/[_\-.]/g, ' '), text);
      });
    });
  }
  remove(id: number) { this.#db.run('DELETE FROM docs WHERE id = ?', id); }

  search(queries: string[], limit = 8): (AiSource & { text: string })[] {
    const best = new Map<number, { score: number; name: string; text: string }>();
    for (const q of queries) {
      const match = anyWord(q);
      if (!match) continue;
      const rows = this.#db.all(`SELECT c.id, c.text, d.name, bm25(chunks_fts, 2.0, 1.0) AS rank FROM chunks_fts
        JOIN chunks c ON c.id = chunks_fts.rowid JOIN docs d ON d.id = c.doc_id WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?`, match, limit);
      rows.forEach((r, i) => { // reciprocal rank fusion across the queries
        const prev = best.get(r.id);
        best.set(r.id, { score: (prev?.score ?? 0) + 1 / (10 + i), name: r.name, text: r.text });
      });
    }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit)
      .map((b) => ({ kind: 'local', title: b.name, snippet: b.text.replace(/\s+/g, ' ').slice(0, 400), score: null, text: b.text }));
  }
}
