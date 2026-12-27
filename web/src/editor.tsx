import { Extension } from '@tiptap/core';
import Image from '@tiptap/extension-image';
import { TableKit } from '@tiptap/extension-table';
import TextAlign from '@tiptap/extension-text-align';
import { BackgroundColor, Color, FontSize, TextStyle } from '@tiptap/extension-text-style';
import { EditorContent, useEditorState, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { AlignCenter, AlignLeft, AlignRight, Ban, Bold, CalendarClock, CalendarPlus, Highlighter, ImagePlus, Italic, Link2, List, ListOrdered, Palette, Quote, Smile, Strikethrough, Table2, TextAlignStart, Type, Underline } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { locale, msg, t } from '../../shared/i18n.ts';
import type { Address, Availability } from '../../shared/types.ts';
import { api, readBase64, validAddress } from './api.ts';
import { Button, Dialog, Failed, Field, IconButton, Menu, useUi } from './ui.tsx';

/** Only pictures that are part of the text: those on foreign servers would tell their owner who reads along. */
const Picture = Image.extend({ parseHTML: () => [{ tag: 'img[src^="data:image/"]' }] })
  .configure({ inline: true, allowBase64: true, resize: { enabled: true, directions: ['bottom-right', 'bottom-left'], minWidth: 24, minHeight: 24, alwaysPreserveAspectRatio: true } });
/** Many mail programs only know what stands at the element itself, so tables carry their lines with them. */
const CELL = 'border:1px solid #c8c4cc;padding:5px 9px;vertical-align:top';
const Tables = TableKit.configure({ table: { resizable: false, HTMLAttributes: { class: 'tbl', style: 'border-collapse:collapse' } }, tableCell: { HTMLAttributes: { style: CELL } }, tableHeader: { HTMLAttributes: { style: `${CELL};text-align:start` } } });
/** What can stand in a mail, a template or a signature. */
export const EXTENSIONS: Extension[] = [
  StarterKit.configure({ link: { openOnClick: false, defaultProtocol: 'https' } }), TextStyle, Color, BackgroundColor, FontSize,
  TextAlign.configure({ types: ['heading', 'paragraph'] }), Tables, Picture,
] as Extension[];

export const isPicture = (f: { type: string }) => /^image\/(png|jpe?g|gif|webp|bmp)$/.test(f.type);
const WIDEST = 1600, SHOWN = 600;
/** Photos from a phone have many times the size anyone sees in a mail. */
async function readPicture(f: File): Promise<{ src: string; alt: string; width: number; height: number }> {
  let src = `data:${f.type};base64,${await readBase64(f)}`;
  const img = document.createElement('img');
  img.src = src;
  await img.decode();
  const { naturalWidth: w, naturalHeight: h } = img, small = Math.min(1, WIDEST / w);
  if (f.type === 'image/bmp' || (f.type !== 'image/gif' && small < 1)) {
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(w * small), height: Math.round(h * small) });
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    src = canvas.toDataURL(f.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.88);
  }
  const shown = Math.min(1, SHOWN / w);
  return { src, alt: f.name.replace(/\.\w+$/, ''), width: Math.round(w * shown), height: Math.round(h * shown) };
}
/** An attached picture at the size of a large screen. The same file if that would save nothing. Place and camera are lost on the way, which few miss. */
export async function smaller<F extends { filename: string; contentType: string; contentBase64: string }>(f: F): Promise<F> {
  if (!heavy(f)) return f;
  const img = document.createElement('img');
  img.src = `data:${f.contentType};base64,${f.contentBase64}`;
  // A damaged one goes along as it is and does not hold up the others.
  if (!await img.decode().then(() => true, () => false)) return f;
  const scale = Math.min(1, 1920 / Math.max(img.naturalWidth, img.naturalHeight)), canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(img.naturalWidth * scale)), height: Math.max(1, Math.round(img.naturalHeight * scale)) });
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  const contentBase64 = canvas.toDataURL(f.contentType, 0.85).split(',')[1];
  return contentBase64 && contentBase64.length < f.contentBase64.length * 0.9 ? { ...f, contentBase64 } : f;
}
/** More than 1 MB, and of a kind that can be written again. */
export const heavy = (f: { contentType: string; contentBase64: string }) => /^image\/(jpeg|png|webp)$/.test(f.contentType) && f.contentBase64.length > 1_400_000;
export async function insertPictures(editor: Editor, files: File[], at?: number) {
  const nodes = (await Promise.all(files.map(readPicture))).map((attrs) => ({ type: 'image', attrs }));
  // Behind what is selected, never in its place; and the next word goes behind the picture.
  const from = at ?? editor.state.selection.to;
  editor.chain().focus().insertContentAt(from, nodes).setTextSelection(from + nodes.length).run();
}

// Dark enough on white; styles.css has the lighter ones for the dark theme.
const COLORS: [string, string][] = [['#c62828', msg('Red')], ['#b4500a', msg('Orange')], ['#2e7d32', msg('Green')], ['#1565c0', msg('Blue')], ['#7b1fa2', msg('Purple')], ['#6b6470', msg('Gray')]];
const MARKERS: [string, string][] = [['#fff3a3', msg('Yellow')], ['#ffd9b0', msg('Orange')], ['#c9f2cf', msg('Green')], ['#cfe4ff', msg('Blue')], ['#ecd7fb', msg('Purple')], ['#ffd3da', msg('Red')]];
const SIZES: [string, string | null][] = [[msg('Small'), '13px'], [msg('Normal'), null], [msg('Large'), '19px'], [msg('Very large'), '26px']];
const EMOJI = '😀 😄 😉 😊 🙂 😅 😂 😍 🤔 😮 😢 🙈 👍 👎 👏 🙏 👋 🤝 💪 ✌️ ❤️ 🎉 🎂 🎁 ⭐ ✨ 🔥 💡 ✅ ❌ ⚠️ ❓ 📎 📅 📞 📷 ⏰ 🚗 ✈️ ☕'.split(' ');

function Swatches({ list, now, onPick }: { list: [string, string][]; now: string; onPick: (color: string | null) => void }) {
  return <div className="swatches"><button type="button" title={t('None')} aria-label={t('None')} aria-pressed={!now} onClick={() => onPick(null)}><Ban size={17} /></button>
    {list.map(([c, name]) => <button key={c} type="button" title={t(name)} aria-label={t(name)} aria-pressed={now === c} style={{ '--c': c } as React.CSSProperties} onClick={() => onPick(c)} />)}</div>;
}
/** Point at the size, as everywhere else. */
function Grid({ onPick }: { onPick: (rows: number, cols: number) => void }) {
  const [at, setAt] = useState([0, 0]);
  return <div className="cells" onPointerLeave={() => setAt([0, 0])}>{Array.from({ length: 30 }, (_, i) => { const r = Math.floor(i / 6) + 1, c = i % 6 + 1, on = () => setAt([r, c]);
    return <button key={i} type="button" className={r <= at[0]! && c <= at[1]! ? 'on' : ''} aria-label={`${c} × ${r}`} onPointerEnter={on} onFocus={on} onClick={() => onPick(r, c)} />; })}<small aria-hidden>{at[0] ? `${at[1]} × ${at[0]}` : t('Table')}</small></div>;
}

/** A field with its own bar for colours, links and pictures: signatures and templates. */
export function RichField({ editor, label, hint }: { editor: Editor | null; label: string; hint?: string }) {
  return <div className="field rich"><span>{label}</span><div>{editor && <Toolbar editor={editor} />}<EditorContent editor={editor} /></div>{hint && <small>{hint}</small>}</div>;
}

/** Without people and an account there are no times to offer. */
export function Toolbar({ editor, people = [], accountId }: { editor: Editor; people?: Address[]; accountId?: number }) {
  const ui = useUi();
  const s = useEditorState({ editor, selector: ({ editor: e }) => ({ bold: e.isActive('bold'), italic: e.isActive('italic'), underline: e.isActive('underline'), strike: e.isActive('strike'), ul: e.isActive('bulletList'), ol: e.isActive('orderedList'), quote: e.isActive('blockquote'), link: e.isActive('link'), table: e.isActive('table'),
    align: ['center', 'right', 'left'].find((a) => e.isActive({ textAlign: a })) ?? '', ...(e.getAttributes('textStyle') as { color?: string; backgroundColor?: string; fontSize?: string }) }) });
  const c = () => editor.chain().focus();
  const [asking, setAsking] = useState<'link' | 'times' | null>(null);
  const pictures = useRef<HTMLInputElement>(null);
  const setLink = (href: string) => {
    setAsking(null);
    if (editor.state.selection.empty) c().insertContent({ type: 'text', text: href.replace(/^mailto:/, ''), marks: [{ type: 'link', attrs: { href } }] }).run();
    else c().setLink({ href }).run();
  };
  const i = { size: 16 };
  const AlignIcon = { center: AlignCenter, right: AlignRight, left: AlignLeft, '': TextAlignStart }[s.align]!;
  return (
    <div className="toolbar" role="toolbar" aria-label={t('Formatting')}>
      <Menu label={t('Text size')} icon={<Type {...i} />}>{(done) => SIZES.map(([name, px]) => <button key={name} type="button" aria-pressed={(s.fontSize ?? null) === px} style={px ? { fontSize: px } : undefined} onClick={() => { done(); if (px) c().setFontSize(px).run(); else c().unsetFontSize().run(); }}>{t(name)}</button>)}</Menu>
      <IconButton label={t('Bold')} on={s.bold} onClick={() => c().toggleBold().run()}><Bold {...i} /></IconButton><IconButton label={t('Italic')} on={s.italic} onClick={() => c().toggleItalic().run()}><Italic {...i} /></IconButton>
      <IconButton label={t('Underline')} on={s.underline} onClick={() => c().toggleUnderline().run()}><Underline {...i} /></IconButton><IconButton label={t('Strikethrough')} on={s.strike} onClick={() => c().toggleStrike().run()}><Strikethrough {...i} /></IconButton>
      <Menu label={t('Text color')} icon={<span className="inked" style={{ '--c': s.color ?? 'currentColor' } as React.CSSProperties}><Palette {...i} /></span>}>{(done) => <Swatches list={COLORS} now={s.color ?? ''} onPick={(x) => { done(); if (x) c().setColor(x).run(); else c().unsetColor().run(); }} />}</Menu>
      <Menu label={t('Highlight')} icon={<span className="inked" style={{ '--c': s.backgroundColor ?? 'transparent' } as React.CSSProperties}><Highlighter {...i} /></span>}>{(done) => <Swatches list={MARKERS} now={s.backgroundColor ?? ''} onPick={(x) => { done(); if (x) c().setBackgroundColor(x).run(); else c().unsetBackgroundColor().run(); }} />}</Menu>
      <i className="gap" />
      <IconButton label={t('Bulleted list')} on={s.ul} onClick={() => c().toggleBulletList().run()}><List {...i} /></IconButton><IconButton label={t('Numbered list')} on={s.ol} onClick={() => c().toggleOrderedList().run()}><ListOrdered {...i} /></IconButton>
      <Menu label={t('Alignment')} icon={<AlignIcon {...i} />}>{(done) => <div className="swatches">{([['left', t('Left'), AlignLeft], ['center', t('Centered'), AlignCenter], ['right', t('Right'), AlignRight]] as const).map(([a, name, Icon]) => <button key={a} type="button" className="plain" title={name} aria-label={name} aria-pressed={s.align === a} onClick={() => { done(); if (s.align === a) c().unsetTextAlign().run(); else c().setTextAlign(a).run(); }}><Icon size={17} /></button>)}</div>}</Menu>
      <IconButton label={t('Quote')} on={s.quote} onClick={() => c().toggleBlockquote().run()}><Quote {...i} /></IconButton>
      <i className="gap" />
      <IconButton label={t('Link')} on={s.link} onClick={() => { if (s.link) c().extendMarkRange('link').unsetLink().run(); else setAsking('link'); }}><Link2 {...i} /></IconButton>
      <IconButton label={t('Insert picture')} onClick={() => pictures.current?.click()}><ImagePlus {...i} /></IconButton>
      <input ref={pictures} type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/bmp" multiple hidden onChange={(e) => { void ui.attempt(insertPictures(editor, [...e.target.files ?? []].filter(isPicture))); e.target.value = ''; }} />
      <Menu key={String(s.table)} label={t('Table')} icon={<Table2 {...i} />}>{(done) => s.table ? <>
        <button type="button" onClick={() => { done(); c().addRowAfter().run(); }}>{t('Row below')}</button><button type="button" onClick={() => { done(); c().addColumnAfter().run(); }}>{t('Column after this one')}</button><hr />
        <button type="button" onClick={() => { done(); c().deleteRow().run(); }}>{t('Delete row')}</button><button type="button" onClick={() => { done(); c().deleteColumn().run(); }}>{t('Delete column')}</button><button type="button" onClick={() => { done(); c().deleteTable().run(); }}>{t('Delete table')}</button></>
        : <Grid onPick={(rows, cols) => { done(); c().insertTable({ rows, cols, withHeaderRow: false }).run(); }} />}</Menu>
      <Menu label={t('Emoji')} icon={<Smile {...i} />}>{(done) => <div className="emoji">{EMOJI.map((x) => <button key={x} type="button" onClick={() => { done(); c().insertContent(x).run(); }}>{x}</button>)}</div>}</Menu>
      {accountId !== undefined && <Menu label={t('Insert time')} icon={<CalendarClock {...i} />}>{(done) => <>
        <button type="button" onClick={() => { done(); c().insertContent(new Date().toLocaleString(locale(), { dateStyle: 'long', timeStyle: 'short' })).run(); }}><CalendarClock size={16} />{t('Date and time')}</button>
        <button type="button" onClick={() => { done(); setAsking('times'); }}><CalendarPlus size={16} />{t('Free times …')}</button></>}</Menu>}
      {asking === 'link' && <LinkDialog onClose={() => setAsking(null)} onPick={setLink} />}
      {asking === 'times' && accountId !== undefined && <FreeTimes people={people} accountId={accountId} onClose={() => setAsking(null)} onPick={(lines) => { setAsking(null); c().insertContent({ type: 'bulletList', content: lines.map((text) => ({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })) }).run(); }} />}
    </div>
  );
}

/** Suggests times without anyone having to look into the calendar. */
function FreeTimes({ people, accountId, onPick, onClose }: { people: Address[]; accountId: number; onPick: (lines: string[]) => void; onClose: () => void }) {
  const [minutes, setMinutes] = useState(30);
  const [found, setFound] = useState<Availability | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [off, setOff] = useState<Set<number>>(new Set());
  const addresses = people.map((p) => p.address).filter(validAddress).join('\n');
  const load = () => {
    let current = true;
    setFound(null); setError(null); setOff(new Set());
    api<Availability>('POST', '/calendar/availability', { accountId, addresses: addresses ? addresses.split('\n') : [], start: Math.ceil(Date.now() / 3_600_000) * 3_600_000, minutes, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, eventId: null })
      .then((r) => { if (current) setFound(r); }, (e: Error) => { if (current) setError(e); });
    return () => { current = false; };
  };
  useEffect(load, [accountId, addresses, minutes]);
  const line = (s: { start: number; end: number }) => new Intl.DateTimeFormat(locale(), { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).formatRange(s.start, s.end);
  const chosen = found?.slots.filter((s) => !off.has(s.start)) ?? [];
  return (
    <Dialog title={t('Insert free times')} onClose={onClose} footer={<><Button onClick={onClose}>{t('Cancel')}</Button><Button kind="main" disabled={!chosen.length} onClick={() => onPick(chosen.map(line))}>{t('Insert')}</Button></>}>
      <Field label={t('Duration')}><select autoFocus value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>{[15, 30, 45, 60, 90, 120].map((m) => <option key={m} value={m}>{new Intl.NumberFormat(locale(), { style: 'unit', unit: 'minute', unitDisplay: 'long' }).format(m)}</option>)}</select></Field>
      {error ? <Failed error={error} refetch={load} /> : !found ? <p className="soft">{t('Looking for free times …')}</p> : found.slots.length ? <>
        <p className="soft">{!found.people.some((p) => p.address) ? t('You are free:') : found.people.some((p) => p.busy === null) ? t('Free, as far as known:') : t('Everyone is free:')}</p>
        <ul className="slots">{found.slots.map((s) => <li key={s.start}><label className="check inline"><input type="checkbox" checked={!off.has(s.start)} onChange={() => setOff((o) => { const n = new Set(o); if (!n.delete(s.start)) n.add(s.start); return n; })} /><span>{line(s)}</span></label></li>)}</ul></>
        : <p className="soft">{t('There is no free time in the next two weeks.')}</p>}
    </Dialog>
  );
}

/** Own dialog, because window.prompt does not exist in the desktop app. */
function LinkDialog({ onClose, onPick }: { onClose: () => void; onPick: (href: string) => void }) {
  const [value, setValue] = useState('');
  const text = value.trim();
  const href = !text || /\s/.test(text) ? '' : /^(https?:\/\/|mailto:)./i.test(text) ? text : validAddress(text) ? `mailto:${text}` : /^[^:/]+\.[^:/]+(:\d+)?(\/|$)/.test(text) ? `https://${text}` : '';
  return (
    <Dialog title={t('Insert link')} onClose={onClose} footer={<><Button onClick={onClose}>{t('Cancel')}</Button><Button kind="main" disabled={!href} onClick={() => onPick(href)}>{t('Insert')}</Button></>}>
      <Field label={t('Address')}><input autoFocus value={value} placeholder="https://" onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && href) { e.preventDefault(); onPick(href); } }} /></Field>
    </Dialog>
  );
}
