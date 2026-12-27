// Minimal XML writing and reading for SOAP. No DTDs, no external entities, no namespaces beyond prefixes.

import { t } from '../../../shared/i18n.ts';
/** Finished markup. Plain strings passed to `el` are always escaped, so the two cannot be mixed up. */
export interface Xml { readonly xml: string }
/** No booleans: `condition && el(…)` would silently write "false" into the document. */
type Child = Xml | string | number | null | undefined | Child[];
type Attrs = Record<string, string | number | boolean | null | undefined>;

// Everything XML 1.0 forbids, including lone surrogates. Exchange rejects the whole request otherwise.
// eslint-disable-next-line no-control-regex
const ILLEGAL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const ESCAPES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#xD;', '\n': '&#xA;', '\t': '&#x9;',
};

const escapeText = (s: string) => s.replace(ILLEGAL, '').replace(/[&<>\r]/g, (c) => ESCAPES[c]!);
const escapeAttr = (s: string) => s.replace(ILLEGAL, '').replace(/[&<>"\r\n\t]/g, (c) => ESCAPES[c]!);

function render(child: Child): string {
  if (child === null || child === undefined) return '';
  if (Array.isArray(child)) return child.map(render).join('');
  if (typeof child === 'object') return child.xml;
  return escapeText(String(child));
}

/** Builds `<name attrs>children</name>`. null/undefined children and attributes are left out. */
export function el(name: string, attrs: Attrs | null, ...children: Child[]): Xml {
  let open = `<${name}`;
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v !== null && v !== undefined) open += ` ${k}="${escapeAttr(String(v))}"`;
  }
  const inner = render(children);
  return { xml: inner ? `${open}>${inner}</${name}>` : `${open}/>` };
}

export interface XmlNode {
  /** Local name, prefix removed. */
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#x([0-9a-f]{1,8})|#(\d{1,8})|(\w+));/gi, (all, hex, dec, name) => {
    if (name) return NAMED[name] ?? all;
    const code = parseInt(hex ?? dec, hex ? 16 : 10);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
    return String.fromCodePoint(code).replace(ILLEGAL, ''); // Exchange does emit things like &#x1F;
  });
}

const local = (name: string) => name.slice(name.indexOf(':') + 1);
const MAX_DEPTH = 200;

/** Parses a document and returns its root element. Throws on malformed input and on any DOCTYPE. */
export function parseXml(source: string): XmlNode {
  const root: XmlNode = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  const open: string[] = [];
  const bad = (): never => { throw new Error(t('The server returned invalid XML.')); };
  let pos = 0;
  for (;;) {
    const lt = source.indexOf('<', pos);
    const top = stack[stack.length - 1]!;
    const text = source.slice(pos, lt < 0 ? undefined : lt);
    if (stack.length > 1) top.text += decode(text);
    else if (text.replace('\ufeff', '').trim()) bad();
    if (lt < 0) break;

    const skipTo = (end: string, from: number) => {
      const at = source.indexOf(end, from);
      if (at < 0) bad();
      return at;
    };
    if (source.startsWith('<!--', lt)) { pos = skipTo('-->', lt + 4) + 3; continue; }
    if (source.startsWith('<?', lt)) { pos = skipTo('?>', lt + 2) + 2; continue; }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = skipTo(']]>', lt + 9);
      top.text += source.slice(lt + 9, end);
      pos = end + 3;
      continue;
    }
    if (source[lt + 1] === '!') bad();

    // ">" may appear inside quoted attribute values, so tags are matched rather than searched for.
    const tag = /<(\/?)([^\s/>"'=<]+)((?:\s+[^\s/>"'=<]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
    tag.lastIndex = lt;
    const m = tag.exec(source) ?? bad();
    const [, closing, name, attrs, selfClosing] = m as unknown as [string, string, string, string, string];
    pos = tag.lastIndex;
    if (closing) {
      if (attrs || selfClosing || open.pop() !== name) bad();
      stack.pop();
      continue;
    }
    const node: XmlNode = { name: local(name), attrs: {}, children: [], text: '' };
    for (const a of attrs.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      node.attrs[local(a[1]!)] = decode(a[2] ?? a[3] ?? '');
    }
    top.children.push(node);
    if (!selfClosing) {
      if (stack.length > MAX_DEPTH) bad();
      stack.push(node);
      open.push(name);
    }
  }
  if (open.length || root.children.length !== 1) bad();
  return root.children[0]!;
}

/** Follows a path of child names; undefined as soon as one is missing. */
export function find(node: XmlNode | undefined, ...path: string[]): XmlNode | undefined {
  let at = node;
  for (const name of path) at = at?.children.find((c) => c.name === name);
  return at;
}
export const textAt = (node: XmlNode | undefined, ...path: string[]): string => find(node, ...path)?.text ?? '';
export const isTrue = (node: XmlNode | undefined, ...path: string[]): boolean => /^(true|1)$/.test(textAt(node, ...path).trim());

/** First descendant with that name, in document order. */
export function descendant(node: XmlNode, name: string): XmlNode | undefined {
  for (const c of node.children) {
    const hit = c.name === name ? c : descendant(c, name);
    if (hit) return hit;
  }
  return undefined;
}
