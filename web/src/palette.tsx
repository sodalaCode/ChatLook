import { BookOpen, Keyboard, CalendarDays, CalendarPlus, CheckSquare, Cog, Columns2, Mail, MessageCircleQuestion, Moon, Paperclip, PenLine, RefreshCw, Rows3, Search, SlidersHorizontal, Sparkles, Sun, SunMoon, Sunrise, UserPlus, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { t } from '../../shared/i18n.ts';
import type { Address, MessageSummary, Settings } from '../../shared/types.ts';
import { api, emptyMail, nameOf, refresh, useGet, when, mainAccount } from './api.ts';
import { useApp } from './app.tsx';
import { SearchForm, useWish } from './organize.tsx';
import { IconButton, Avatar, Dialog, keysOf, useUi } from './ui.tsx';

interface Item { id: string; group: string; icon: ReactNode; title: string; note?: string; side?: string; keys?: string; run: () => void }
const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** Every word typed begins a word of the text. */
const fits = (text: string, query: string) => { const words = plain(text).split(/[^\p{L}\p{N}]+/u); return plain(query).split(/\s+/).filter(Boolean).every((q) => words.some((w) => w.startsWith(q))); };

export const Keys = () => <dl className="keys">{[[t('Ctrl+N'), t('New message')], [t('Ctrl+R'), t('Reply')], [t('Ctrl+Shift+R'), t('Reply all')], [t('Ctrl+Shift+F'), t('Forward')], [t('Ctrl+Enter'), t('Send')], [t('Ctrl+K or /'), t('Search')], [t('Ctrl+F'), t('Find in this message')], ['↑ ↓', t('Previous or next message')], ['E', t('Archive')], [t('Del'), t('Delete')], [t('Ctrl+Shift+1 to 9'), t('Quick steps')], ['M', t('Flag')], ['U', t('Mark as unread')]].map(([k, l]) => <div key={k}><dt>{keysOf(k).map((x) => <kbd key={x}>{x}</kbd>)}</dt><dd>{l}</dd></div>)}</dl>;

/** Search in the title bar: finds messages, people and everything ChatLook can do. */
export function Find({ onMail }: { onMail: boolean }) {
  const { boot, go, compose, want, query, setQuery } = useApp();
  const ui = useUi();
  const wish = useWish();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0), [form, setForm] = useState(false), [keys, setKeys] = useState(false);
  const [asked, setAsked] = useState('');
  const q = query.trim();
  useEffect(() => { const timer = setTimeout(() => setAsked(q), 160); return () => clearTimeout(timer); }, [q]);
  useEffect(() => setActive(0), [q, open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable], dialog, .compose:not(.folded)')) return;
      if (e.key === '?' && !mod && !e.altKey) { e.preventDefault(); return setKeys(true); }
      if (mod ? !['f', 'k'].includes(e.key.toLowerCase()) || e.shiftKey || e.altKey : e.key !== '/' || e.altKey) return;
      // With a message open, Ctrl+F looks in there.
      if (e.key.toLowerCase() === 'f' && document.querySelector('article.reader') && !document.querySelector('.compose-desk')) return;
      e.preventDefault(); input.current?.focus(); input.current?.select();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const look = open && asked.length > 1 && asked === q;
  const mails = useGet<MessageSummary[]>('list', look ? `/messages?limit=5&q=${encodeURIComponent(asked)}` : null).data;
  const people = useGet<Address[]>('suggest', look && !asked.includes(':') ? `/suggest?q=${encodeURIComponent(asked)}` : null).data;

  const commands = useMemo<Item[]>(() => {
    const account = boot.accounts.length ? mainAccount(boot) : undefined, save = async (patch: Partial<Settings>) => { await ui.attempt(api('PATCH', '/settings', patch)); refresh('boot'); }, theme = (value: Settings['theme']) => save({ theme: value });
    const make = (id: string, icon: ReactNode, title: string, run: () => void, keys?: string): Item => ({ id, group: '', icon, title, run, keys });
    return [
      ...(account ? [make('new', <PenLine size={17} />, t('New message'), () => compose(emptyMail(account.id, account.signature)), t('Ctrl+N'))] : []),
      make('event', <CalendarPlus size={17} />, t('New event'), () => go('calendar', 'new')),
      make('contact', <UserPlus size={17} />, t('New contact'), () => go('contacts', 'new')),
      make('form', <SlidersHorizontal size={17} />, t('Search with a form'), () => setForm(true)),
      make('sync', <RefreshCw size={17} />, t('Send and receive'), () => void ui.attempt(api('POST', '/sync')).then(() => refresh('boot', 'list'))),
      make('mail', <Mail size={17} />, t('Mail'), () => go('mail')),
      make('today', <Sunrise size={17} />, t('Today'), () => go('today')),
      ...(boot.settings.aiEnabled ? [make('ask', <MessageCircleQuestion size={17} />, t('Ask'), () => go('ask'))] : []),
      make('calendar', <CalendarDays size={17} />, t('Calendar'), () => go('calendar')),
      make('contacts', <Users size={17} />, t('Contacts'), () => go('contacts')),
      make('tasks', <CheckSquare size={17} />, t('Tasks'), () => go('tasks')),
      make('files', <Paperclip size={17} />, t('Files from messages'), () => go('knowledge', 'files')),
      make('knowledge', <BookOpen size={17} />, t('Knowledge'), () => go('knowledge')),
      ...([['accounts', t('Accounts')], ['mail', t('Mail')], ['ai', t('AI')], ['rules', t('Rules')], ['templates', t('Templates')], ['categories', t('Categories')], ['look', t('Appearance')], ['general', t('General')]] as const).map(([k, l]) => make(`settings-${k}`, <Cog size={17} />, `${t('Settings')} › ${l}`, () => go('settings', k))),
      make('keys', <Keyboard size={17} />, t('Keyboard shortcuts'), () => setKeys(true), '?'),
      make('light', <Sun size={17} />, `${t('Appearance')} › ${t('Light')}`, () => void theme('light')),
      make('dark', <Moon size={17} />, `${t('Appearance')} › ${t('Dark')}`, () => void theme('dark')),
      make('system', <SunMoon size={17} />, `${t('Appearance')} › ${t('Same as the system')}`, () => void theme('system')),
      ...([['right', t('Right')], ['bottom', t('Bottom')], ['off', t('Off')]] as const).map(([k, l]) => make(`pane-${k}`, <Columns2 size={17} />, `${t('Reading pane')} › ${l}`, () => void save({ readingPane: k }))),
      make('rows', <Rows3 size={17} />, `${t('Message list')} › ${boot.settings.compactList ? t('With preview') : t('Compact')}`, () => void save({ compactList: !boot.settings.compactList })),
    ];
  }, [boot, compose, go, ui]);

  const items: Item[] = !q ? commands.slice(0, 5) : [
    { id: 'search', group: '', icon: <Search size={17} />, title: t('“{text}”', { text: q }), side: t('Mail'), run: () => { if (!onMail) go('mail'); } },
    ...commands.filter((c) => fits(c.title, q)).slice(0, 4),
    ...(look ? people ?? [] : []).slice(0, 3).map((a): Item => ({ id: `p${a.address}`, group: t('Contacts'), icon: <Avatar {...a} />, title: nameOf(a), note: a.name ? a.address : '', side: t('Write email'), run: () => { const from = boot.accounts.length ? mainAccount(boot) : undefined; if (from) compose({ ...emptyMail(from.id, from.signature), to: [a] }); } })),
    ...(look ? mails ?? [] : []).slice(0, 5).map((m): Item => {
      const sent = boot.folders.find((f) => f.id === m.folderId)?.role === 'sent';
      return { id: `m${m.id}`, group: t('Messages'), icon: <Avatar {...(sent && m.to[0]) || m.from} />, title: m.subject || t('(No subject)'), note: sent ? t('To {names}', { names: m.to.map(nameOf).join(', ') }) : nameOf(m.from), side: when(m.date), run: () => { want(m.id); go('mail'); } };
    }),
    ...(boot.settings.aiEnabled && q.length > 2 ? [{ id: 'question', group: t('AI'), icon: <MessageCircleQuestion size={17} />, title: t('“{text}”', { text: q }), side: t('Ask'), run: () => go('ask', q) }, { id: 'wish', group: t('AI'), icon: <Sparkles size={17} />, title: t('“{text}”', { text: q }), side: t('Search in your own words'), run: () => void wish.ask(q) }] : []),
  ];
  const at = Math.min(active, items.length - 1);
  const pick = (item: Item) => {
    // Only the search itself leaves its text behind; everything else has done its job.
    if (item.id !== 'search') setQuery('');
    input.current?.blur(); setOpen(false); item.run();
  };
  return <>
    <div className={`find${open ? ' open' : ''}`} role="search" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <Search size={16} />
      <input ref={input} type="search" role="combobox" aria-expanded={open} aria-controls="found" aria-activedescendant={open && items[at] ? `found-${at}` : undefined} autoComplete="off"
        placeholder={t('Search, e.g. from:smith has:attachment')} aria-label={t('Search')} value={query}
        title={open ? undefined : t('from: to: subject: text: has:attachment is:unread is:flagged\nbefore:2026-01-31 after:2026-01-01 "exact phrase"')}
        onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!open) setOpen(true); else setActive((at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length); }
          else if (e.key === 'Enter' && items[at]) { e.preventDefault(); pick(items[at]); }
          else if (e.key === 'Escape') { e.preventDefault(); if (query) setQuery(''); else { input.current?.blur(); setOpen(false); } }
        }} />
      <kbd aria-hidden>/</kbd>
      <IconButton label={t('Search with a form')} onClick={() => { setOpen(false); setForm(true); }}><SlidersHorizontal size={16} /></IconButton>
      {open && <div className="found" id="found" role="listbox" aria-label={t('Suggestions')}>{items.map((item, i) => (
        <div key={item.id} role="presentation">{item.group && item.group !== items[i - 1]?.group && <h3 role="presentation">{item.group}</h3>}
          <button type="button" id={`found-${i}`} role="option" aria-selected={i === at} tabIndex={-1} onPointerMove={() => { if (i !== at) setActive(i); }} onPointerDown={(e) => e.preventDefault()} onClick={() => pick(item)}>
            <i>{item.icon}</i><span><b dir="auto">{item.title}</b>{item.note && <small dir="auto">{item.note}</small>}</span>{item.side && <em>{item.side}</em>}{item.keys && <em className="keyed">{keysOf(item.keys).map((k) => <kbd key={k}>{k}</kbd>)}</em>}</button></div>))}</div>}
    </div>
    {keys && <Dialog title={t('Keyboard shortcuts')} wide onClose={() => setKeys(false)}><Keys /></Dialog>}
    {form && <SearchForm onSearch={(text) => { setQuery(text); if (!onMail) go('mail'); }} onClose={() => setForm(false)} />}
  </>;
}
