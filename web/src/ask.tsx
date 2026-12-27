import { MessageCircleQuestion, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { msg, t } from '../../shared/i18n.ts';
import type { ChatInfo, ChatTurn, MailRef } from '../../shared/types.ts';
import { api, refresh, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Button, IconButton, useUi } from './ui.tsx';

const EXAMPLES = [msg('Which messages are still waiting for a reply from me?'), msg('What was last agreed about the delivery date?'), msg('Which invoices are open, and when are they due?'), msg('What is coming up this week?')];

/** Text of an answer; [M12] becomes a link to the mail. */
export function Cited({ text, refs, onOpen }: { text: string; refs: MailRef[]; onOpen: (id: number) => void }) {
  const known = new Map(refs.map((r, i) => [r.id, { r, n: i + 1 }]));
  return <>{text.split(/(\[M\d+\])/).map((part, i) => {
    const hit = known.get(Number(/^\[M(\d+)\]$/.exec(part)?.[1]));
    return hit ? <button key={i} type="button" className="cite" disabled={hit.r.gone} title={`${hit.r.from}: ${hit.r.subject}`} aria-label={t('Message {n}: {subject}', { n: hit.n, subject: hit.r.subject })} onClick={() => onOpen(hit.r.id)}>{hit.n}</button> : part;
  })}</>;
}

export default function AskPage() {
  const { boot, detail, go, want } = useApp();
  const ui = useUi();
  const [chat, setChat] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const chats = useGet<ChatInfo[]>('chats', '/ask').data ?? [];
  const turns = useGet<ChatTurn[]>('chat', chat ? `/ask/${chat}` : null).data ?? [];
  const end = useRef<HTMLDivElement>(null);
  const shown = chat ? turns : [];
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [shown.length, asked]);
  const open = (id: number) => { want(id); go('mail'); };
  const ask = async (question: string, chatId = chat) => {
    if (!question.trim() || asked) return;
    setAsked(question.trim()); setText('');
    const r = await ui.attempt(api<ChatTurn>('POST', '/ask', { question: question.trim(), chatId }));
    if (r) { refresh('chat', 'chats'); setChat(r.chatId); } else setText(question);
    setAsked(null);
  };
  // From the search in the title bar; the address goes back so that it works a second time.
  useEffect(() => { if (detail && boot.settings.aiEnabled) { location.replace('#/ask'); if (asked) setText(detail); else { setChat(null); void ask(detail, null); } } /* eslint-disable-next-line */ }, [detail]);
  if (!boot.settings.aiEnabled) return <main className="page narrow"><h1>{t('Ask')}</h1><p className="lead">{t('Here the AI answers questions about your mailbox. It has to be switched on for this.')}</p><Button onClick={() => go('settings', 'ai')}>{t('Set up the AI')}</Button></main>;
  return (
    <main className="page ask">
      <aside className="chats" aria-label={t('Earlier questions')}>
        <Button icon={<Plus size={16} />} onClick={() => setChat(null)}>{t('New question')}</Button>
        <ul>{chats.map((c) => <li key={c.id}><button type="button" aria-current={c.id === chat || undefined} onClick={() => setChat(c.id)}><span>{c.title}</span><time>{when(c.updatedAt)}</time></button>
          <IconButton label={t('Delete conversation')} onClick={() => void ui.attempt(api('DELETE', `/ask/${c.id}`)).then(() => { if (c.id === chat) setChat(null); refresh('chats'); })}><Trash2 size={14} /></IconButton></li>)}</ul>
      </aside>
      <section className="talk">
        <div className="turns" aria-live="polite">
          {!shown.length && !asked && <div className="start"><MessageCircleQuestion size={30} strokeWidth={1.4} /><h1>{t('What would you like to know?')}</h1>
            <p>{t('The AI looks it up in your messages, attachments, appointments, contacts and tasks. It cannot change or send anything.')}</p>
            <div>{EXAMPLES.map((e) => <button key={e} type="button" onClick={() => void ask(t(e))}>{t(e)}</button>)}</div></div>}
          {shown.map((x) => <article key={x.id}><h2 dir="auto">{x.question}</h2><p className="answer" dir="auto"><Cited text={x.answer} refs={x.refs} onOpen={open} /></p>
            {x.refs.length > 0 && <ul className="cited">{x.refs.map((r, i) => <li key={r.id}><button type="button" disabled={r.gone} title={r.gone ? t('This message has been deleted or moved.') : undefined} onClick={() => open(r.id)}><b>{i + 1}</b><span>{r.from}: {r.subject || t('(No subject)')}</span><time>{when(r.date)}</time></button></li>)}</ul>}</article>)}
          {asked && <article><h2>{asked}</h2><p className="soft">{t('Looking it up …')}</p></article>}
          <div ref={end} />
        </div>
        <form onSubmit={(e) => { e.preventDefault(); void ask(text); }}>
          <textarea rows={2} autoFocus value={text} placeholder={shown.length ? t('Ask a follow-up question') : t('Question about your mailbox')} aria-label={t('Question')} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void ask(text); } }} />
          <Button kind="main" type="submit" disabled={!text.trim() || !!asked}>{t('Send question')}</Button>
        </form>
      </section>
    </main>
  );
}
