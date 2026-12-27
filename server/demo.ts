import type { AiInfo } from '../shared/types.ts';
import type { Db } from './db.ts';
import type { MailStore } from './mail/store.ts';
import type { RemoteMessage } from './providers/types.ts';
import type { SettingsStore } from './settings.ts';
import { utcToLocal } from './calendar/time.ts';

const ME = { name: 'Alex Berger', address: 'alex@lindner-furniture.example' };
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

interface DemoMail {
  key: string; folder?: string; from: [string, string]; to?: [string, string]; subject: string; ago: number; text: string; html?: string; reply?: string;
  seen?: boolean; flagged?: boolean; category?: string; files?: [string, number][]; high?: boolean; list?: boolean; ics?: (now: number) => string; suggest?: (day: (n: number) => string) => object[];
  ai?: Partial<AiInfo> & { status: AiInfo['status'] };
}

const MAILS: DemoMail[] = [
  {
    key: 'quote', from: ['Miriam Vogt', 'm.vogt@lakeview-hotel.example'], subject: 'Question about quote 2417: delivery time and volume discount', ago: 12 * MIN, category: 'Customers', files: [['Room list.xlsx', 48_200]],
    text: 'Hello,\n\nthank you for quote 2417 for 40 “Fjord” bedside tables in oak.\n\nBefore we order, we have two more questions:\n1. What delivery time should we expect? We open the new wing on April 1.\n2. Is there a discount for this quantity?\n\nAn answer by noon tomorrow would be very helpful.\n\nKind regards\nMiriam Vogt\nLakeview Hotel',
    ai: {
      status: 'ready', priority: 'high', topic: 'Quote 2417', confidence: 'high', reason: 'The customer asks about delivery time and discount and needs the answer by noon tomorrow.',
      summary: 'Asks about delivery time and volume discount before ordering 40 bedside tables. Wants an answer by noon tomorrow.',
      draft: 'Hello Miriam Vogt,\n\nthank you for your questions about quote 2417.\n\nDelivery time: we make the “Fjord” series to order, which currently takes 6 to 8 weeks from the order confirmation. If you order by the end of January, we will deliver in good time before April 1.\n\nDiscount: from 25 pieces we give 8% off the list price, so this discount applies to your 40 bedside tables.\n\nIf you like, I will send you the updated quote right away.\n\nKind regards\nAlex Berger',
      openQuestions: [], sources: [
        { kind: 'local', title: 'Price list and terms.md', snippet: 'Volume discount: 5% from 10 pieces, 8% from 25 pieces, by arrangement from 50 pieces. Discounts apply to the list price.', score: null },
        { kind: 'local', title: 'Delivery and assembly.md', snippet: 'Fjord series: made to order, delivery time currently 6 to 8 weeks from the order confirmation.', score: null },
      ],
    },
  },
  {
    key: 'invitation', from: ['Jonas Keller', 'jonas@lindner-furniture.example'], subject: 'Spring trade fair planning', ago: 47 * MIN, category: 'Internal',
    text: 'Hi Alex,\n\nI have set up a meeting for us to plan the trade fair. Does that suit you?\n\nPlease bring the dimensions of the booth.\n\nBest\nJonas',
    ics: (now) => {
      const d = new Date(now + 2 * DAY).toISOString().slice(0, 10).replaceAll('-', '');
      return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:demo-fair\r\nDTSTART;TZID=Europe/Berlin:${d}T140000\r\nDTEND;TZID=Europe/Berlin:${d}T150000\r\nSUMMARY:Spring trade fair planning\r\nLOCATION:Meeting room 2\r\nORGANIZER;CN=Jonas Keller:mailto:jonas@lindner-furniture.example\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME.address}\r\nEND:VEVENT\r\nEND:VCALENDAR`;
    },
    ai: { status: 'not-needed', priority: 'normal', topic: 'Trade fair', summary: 'Invitation to plan the trade fair; please bring the booth dimensions.', reason: 'The invitation can be answered directly.' },
  },
  {
    key: 'complaint', from: ['Tarek Yilmaz', 'tarek.yilmaz@mail.example'], subject: 'Crack in the tabletop', ago: 3 * HOUR, category: 'Customers', files: [['Photo tabletop.jpg', 1_840_000]],
    suggest: (day) => [{ kind: 'task', title: 'Arrange the replacement of the tabletop (order 88120)', due: day(2) }],
    text: 'Hello,\n\nour “Holm” dining table was delivered three weeks ago (order 88120). Since yesterday there has been a crack in the top, about 15 cm long. I have attached a photo.\n\nWhat can we do about it?\n\nRegards\nTarek Yilmaz',
    ai: {
      status: 'ready', priority: 'high', topic: 'Complaint', confidence: 'medium', reason: 'The customer reports damage and expects a suggestion.',
      summary: 'Reports a crack in the three-week-old “Holm” tabletop (order 88120) and asks what happens next.',
      draft: 'Hello Tarek Yilmaz,\n\nwe are sorry that the top of your table has cracked. Thank you for the photo and the order number.\n\nThis is covered by the warranty: we will replace the top free of charge. Our assembly team will bring the new top and take the old one away.\n\nI suggest [appointment]. Does that suit you?\n\nKind regards\nAlex Berger',
      openQuestions: ['When does the assembly team have time for the replacement?'],
      sources: [{ kind: 'local', title: 'Complaints.md', snippet: 'Cracks in solid wood tops within 24 months: free replacement of the top by the assembly team.', score: null }],
    },
  },
  {
    key: 'invoice', from: ['Brandt Timber', 'accounts@brandt-timber.example'], subject: 'Invoice 10-3381', ago: 6 * HOUR, seen: true, category: 'Invoices', files: [['Invoice 10-3381.pdf', 96_300]],
    suggest: (day) => [{ kind: 'task', title: 'Pay invoice 10-3381 (4,812.30 euros)', due: day(14) }],
    text: 'Hello,\n\nplease find attached invoice 10-3381 for 4,812.30 euros. Payment term: 14 days.\n\nKind regards\nBrandt Timber',
    ai: { status: 'not-needed', priority: 'normal', topic: 'Invoice', summary: 'Invoice for 4,812.30 euros, payable within 14 days.', reason: 'For information, no question.' },
  },
  {
    key: 'internship', from: ['Lea Hoffmann', 'lea.hoffmann@mail.example'], subject: 'School internship in March', ago: 1 * DAY + 2 * HOUR,
    suggest: () => [{ kind: 'contact', name: 'Lea Hoffmann', email: 'lea.hoffmann@mail.example', phone: '+49 30 23125 064', company: '', jobTitle: '', address: '' }],
    text: 'Hello,\n\nI am in ninth grade and looking for an internship in a joinery from March 9 to 20. Would that be possible at your company?\n\nBest regards\nLea Hoffmann\nPhone +49 30 23125 064',
    ai: {
      status: 'ready', priority: 'normal', topic: 'Internship', confidence: 'low', reason: 'A specific request that needs a yes or no.',
      summary: 'Asks about a school internship from March 9 to 20.',
      draft: 'Hello Lea,\n\nit is great that you are interested in our workshop.\n\n[Yes or no for March 9 to 20]\n\nPlease also send me the internship form of your school, so that we can prepare everything.\n\nBest regards\nAlex Berger',
      openQuestions: ['Is there a free place for an intern in March?', 'Who would look after Lea in the workshop?'], sources: [],
    },
  },
  {
    key: 'news', from: ['Furniture Trade News', 'newsletter@furniture-news.example'], subject: 'Oak stays in demand: the trends of the week', ago: 1 * DAY + 5 * HOUR, list: true,
    text: 'Oak stays in demand. Also: new rules for packaging and a look at the spring trade fairs.',
    html: '<table width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;margin:auto;font-family:Georgia,serif"><tr><td style="background:#2d4a3e;color:#fff;padding:22px"><h1 style="margin:0;font-size:25px">Furniture Trade News</h1></td></tr><tr><td style="padding:22px"><img src="https://img.furniture-news.example/oak.jpg" alt="Oak boards" width="570" height="120"><h2>Oak stays in demand</h2><p>Demand for local timber is rising for the third year in a row.</p><p><a href="https://furniture-news.example/oak">Read more</a></p></td></tr></table>',
    ai: { status: 'skipped', reason: 'Automatically sent message.' },
  },
  {
    key: 'catalog', from: ['Sofia Lindner', 'sofia@lindner-furniture.example'], subject: 'Catalog proofs', ago: 2 * DAY, seen: true, flagged: true, category: 'Internal', files: [['Catalog proof 2.pdf', 7_420_000]],
    text: 'Hi Alex,\n\nthe second proof is here. Can you check pages 12 to 19 by Friday?\n\nThanks\nSofia',
    reply: 'Hi Sofia,\n\nwill do, you will get my comments on Thursday.\n\nBest\nAlex',
  },
  {
    key: 'showroom', from: ['Miriam Vogt', 'm.vogt@lakeview-hotel.example'], subject: 'Visit to your showroom', ago: 2 * DAY + 3 * HOUR, seen: true, category: 'Customers',
    text: 'Hello,\n\nwe would like to see the oak samples in person. Next week on Wednesday at 10 a.m. would suit us well; it will take about an hour.\n\nKind regards\nMiriam Vogt',
    suggest: (day) => { const n = 7 - (new Date(Date.now() - 2 * DAY - 3 * HOUR).getDay() + 6) % 7, wed = day(n); return [{ kind: 'event', title: 'Lakeview Hotel: oak samples', start: `${wed}T10:00`, end: `${wed}T11:00`, location: 'Showroom' }]; },
    ai: { status: 'not-needed', priority: 'normal', topic: 'Visit', summary: 'Wants to see the oak samples in the showroom next Wednesday at 10 a.m.', reason: 'The appointment only has to be entered.' },
  },
  {
    key: 'french', from: ['Camille Laurent', 'c.laurent@atelier-laurent.example'], subject: 'Trois tables pour notre atelier', ago: 1 * DAY + 8 * HOUR, seen: true, category: 'Customers',
    text: 'Bonjour,\n\nnous avons vu votre table « Holm » au salon et nous aimerions en commander trois pour notre atelier. Est-ce que vous livrez à Strasbourg, et quel est le délai de livraison ?\n\nMerci pour votre réponse.\n\nCordialement\nCamille Laurent',
    ai: { status: 'not-needed', priority: 'normal', topic: 'Order', summary: 'Would like to order three “Holm” tables and asks about delivery to Strasbourg.', reason: 'Question about an order; the answer is still open.' },
  },
  {
    key: 'tools', from: ['Workbench Weekly', 'news@workbench-weekly.example'], subject: 'New saw blades and a webinar on surface finishes', ago: 2 * DAY + 6 * HOUR, list: true, seen: true,
    text: 'This week: saw blades for hardwood at 15% off until Sunday, and a free webinar on oil finishes on Thursday at 5 p.m.',
    ai: { status: 'skipped', reason: 'Automatically sent message.' },
  },
  { key: 'thanks', from: ['Sommer Medical Practice', 'reception@sommer-practice.example'], subject: 'Thank you for the quick assembly', ago: 4 * DAY, seen: true, category: 'Customers', text: 'Hello,\n\nthe reception desk is in place and looks wonderful. Please pass on our thanks to the assembly team.\n\nWarm regards\nThe team of the Sommer practice' },
  { key: 'project', folder: 'Projects', from: ['North Architects', 'mail@north-architects.example'], subject: 'Library floor plan, version 3', ago: 6 * DAY, seen: true, files: [['Floor plan version 3.pdf', 2_210_000]], text: 'Hello,\n\nplease find attached the current floor plan for the shelf wall.\n\nKind regards\nNorth Architects' },
  {
    key: 'fraud', from: ['Sofia Lindner', 'sofia.lindner@office-desk.example'], subject: 'Quick request, please keep it to yourself', ago: 4 * DAY + 2 * HOUR, seen: true,
    text: 'Hi Alex,\n\nI am in a meeting and need a transfer of 4,860 euros today. Please log in here and confirm it: https://portal.office-desk.example\n\nThanks\nSofia',
    html: '<p>Hi Alex,</p><p>I am in a meeting and need a transfer of 4,860 euros today. Please log in here and confirm it: <a href="https://portal.office-desk.example">www.lindner-furniture.example</a></p><p>Thanks<br>Sofia</p>',
    ai: { status: 'not-needed', priority: 'normal', topic: 'Transfer', summary: 'Asks for an urgent transfer and to keep it confidential.', reason: 'The sender should first be checked by phone.' },
  },
  { key: 'spam', folder: 'Junk', from: ['Prize Center', 'info@prize.example'], subject: 'Your prize is waiting', ago: 3 * DAY, text: 'Click now.' },
];

const DOCS: Record<string, string> = {
  'Price list and terms.md': '# Terms\n\nVolume discount: 5% from 10 pieces, 8% from 25 pieces, by arrangement from 50 pieces. Discounts apply to the list price.\n\nPayment term: 14 days net. From 5,000 euros, 30% down payment.',
  'Delivery and assembly.md': '# Delivery times\n\nFjord series: made to order, delivery time currently 6 to 8 weeks from the order confirmation.\n\nHolm series: from stock, 5 to 10 working days.\n\nAssembly costs a flat 89 euros and is free for orders of 1,500 euros or more.',
  'Complaints.md': '# Complaints\n\nCracks in solid wood tops within 24 months: free replacement of the top by the assembly team. A photo and the order number are enough.',
};

/** Fills the demo with a small furniture workshop. All people and companies are made up. */
export function fillDemo(db: Db, store: MailStore, settings: SettingsStore) {
  if (db.get('SELECT 1 FROM accounts')) return;
  const now = Date.now(), tz = 'Europe/Berlin';
  db.tx(() => {
    const account = db.run(`INSERT INTO accounts (kind, auth, email, name, signature) VALUES ('demo', 'none', ?, ?, ?)`, ME.address, ME.name, '<p>Alex Berger<br>Lindner Furniture · Workshop and sales</p>').id;
    store.updateFolders(account, ([['inbox', 'Inbox'], ['sent', 'Sent'], ['drafts', 'Drafts'], ['archive', 'Archive'], ['junk', 'Junk'], ['trash', 'Trash'], [null, 'Projects']] as const).map(([role, name]) => ({ remoteId: name, parentRemoteId: null, name, path: name, role })));
    db.run('UPDATE folders SET synced_at = ?', now);
    for (const [name, color] of [['Customers', '#2f7d5b'], ['Internal', '#4a6fa5'], ['Invoices', '#b7791f']] as const) db.run('INSERT INTO categories (name, color) VALUES (?, ?)', name, color);
    const folder = (name: string) => db.get('SELECT id FROM folders WHERE name = ?', name)!.id as number;
    for (const m of MAILS) {
      const mail: RemoteMessage = {
        remoteId: m.key, messageId: `<${m.key}@demo.example>`, inReplyTo: '', references: [], from: { name: m.from[0], address: m.from[1] }, to: [ME], cc: [], bcc: [], replyTo: [],
        subject: m.subject, date: now - m.ago, text: m.text, html: m.html ?? null, seen: !!m.seen, flagged: !!m.flagged, answered: !!m.reply, isDraft: false, importance: m.high ? 'high' : 'normal',
        categories: m.category ? [m.category] : [], ics: m.ics?.(now) ?? null, headers: m.list ? { 'list-id': 'newsletter', 'list-unsubscribe': '<https://furniture-news.example/unsubscribe>', 'list-unsubscribe-post': 'List-Unsubscribe=One-Click' } : {},
        attachments: (m.files ?? []).map(([filename, size], i) => ({ remoteId: String(i), filename, size, contentType: filename.endsWith('.pdf') ? 'application/pdf' : filename.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream', inline: false })),
      };
      const id = store.upsert(account, folder(m.folder ?? 'Inbox'), mail)!;
      if (m.reply) store.upsert(account, folder('Sent'), { ...mail, remoteId: `${m.key}-r`, messageId: `<${m.key}-r@demo.example>`, inReplyTo: mail.messageId, references: [mail.messageId], from: ME, to: [mail.from], subject: `RE: ${m.subject}`, date: mail.date + 3 * HOUR, text: m.reply, seen: true, flagged: false, answered: false, attachments: [], ics: null, categories: [] });
      for (const { kind, ...data } of (m.suggest?.((n) => utcToLocal(now + n * DAY, tz).slice(0, 10)) ?? []) as { kind: string }[]) db.run('INSERT INTO suggestions (message_id, kind, data, created_at) VALUES (?, ?, ?, ?)', id, kind, JSON.stringify(data), now);
      if (m.ai) {
        const a = m.ai;
        db.run(`INSERT INTO ai (message_id, status, priority, topic, summary, reason, draft, confidence, open_questions, sources, model, is_example, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)`,
          id, a.status, a.priority ?? null, a.topic ?? null, a.summary ?? null, a.reason ?? null, a.draft ?? null, a.confidence ?? null, JSON.stringify(a.openQuestions ?? []), JSON.stringify(a.sources ?? []), null, now - m.ago + 20_000);
      }
    }
    // Two matters that stay open after sending.
    const open = (key: string, to: [string, string], subject: string, ago: number, text: string, kind: string, what: string, due: number) => {
      const rfc = `<${key}@demo.example>`, [name, address] = to;
      store.upsert(account, folder('Sent'), { remoteId: key, messageId: rfc, inReplyTo: '', references: [], from: ME, to: [{ name, address }], cc: [], bcc: [], replyTo: [], subject, date: now - ago, text, html: null, seen: true, flagged: false, answered: false, isDraft: false, importance: 'normal', categories: [], ics: null, headers: {}, attachments: [] });
      db.run(`INSERT INTO followups (account_id, rfc_id, kind, text, person, subject, sent_at, due, reminded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`, account, rfc, kind, what, name, subject, now - ago, now + due);
    };
    open('planks', ['Brandt Timber', 'accounts@brandt-timber.example'], 'Oak planks: delivery date', 6 * DAY, 'Hello,\n\nwhen can you deliver the 52 mm oak planks? We need them by the middle of next month.\n\nKind regards\nAlex Berger', 'waiting', 'delivery date for the 52 mm oak planks', -DAY);
    open('offer', ['Sommer Medical Practice', 'reception@sommer-practice.example'], 'Second reception desk', 3 * DAY, 'Hello,\n\nthank you for your call. I will send you a drawing for the second desk by the end of the week.\n\nKind regards\nAlex Berger', 'promise', 'send a drawing for the second desk', DAY);
    const event = (title: string, dayOffset: number, time: string, minutes: number, more: { location?: string; rrule?: string; allDay?: boolean; reminder?: number; calendar?: number } = {}) => {
      const day = utcToLocal(now + dayOffset * DAY, tz).slice(0, 10);
      const start = more.allDay ? Date.parse(`${day}T00:00:00Z`) : Date.parse(`${day}T${time}:00Z`) - (Date.parse(`${utcToLocal(Date.parse(`${day}T12:00:00Z`), tz)}:00Z`) - Date.parse(`${day}T12:00:00Z`));
      const end = start + (more.allDay ? DAY : minutes * MIN);
      const local = (t: number) => (more.allDay ? new Date(t).toISOString().slice(0, 10) : utcToLocal(t, tz));
      db.run(`INSERT INTO events (uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, reminder_minutes, show_as, is_organizer, calendar_id) VALUES (?,?,?,'',?,?,?,?,?,?,?,?,'busy',1,?)`,
        `demo-${title}`, title, more.location ?? '', local(start), local(end), tz, Number(!!more.allDay), start, end, more.rrule ?? null, more.reminder ?? null, more.calendar ?? 1);
    };
    const fairs = db.run(`INSERT INTO calendars (name, color) VALUES ('Trade fairs', '#8a5300')`).id;
    const monday = -((new Date(now).getDay() + 6) % 7);
    event('Workshop round', monday, '08:30', 30, { location: 'Workshop', rrule: 'FREQ=WEEKLY;BYDAY=MO' });
    event('Library measurements', monday + 1, '10:00', 90, { location: '4 North Street' });
    event('Call with Lakeview Hotel', monday + 2, '11:00', 30);
    event('Delivery to Sommer practice', monday + 3, '09:00', 180);
    event('Catalog: corrections due', monday + 4, '', 0, { allDay: true });
    event('Customer visit to the showroom', monday + 4, '15:00', 60, { location: 'Showroom' });
    event('Prepare trade fair planning', 1, '13:00', 60);
    event('Registration deadline for the furniture fair', monday + 2, '', 0, { allDay: true, calendar: fairs });
    for (const [name, email, phone, company, title] of [
      ['Miriam Vogt', 'm.vogt@lakeview-hotel.example', '+49 30 23125 017', 'Lakeview Hotel', 'Purchasing'], ['Jonas Keller', 'jonas@lindner-furniture.example', '+49 30 23125 042', 'Lindner Furniture', 'Sales'],
      ['Sofia Lindner', 'sofia@lindner-furniture.example', '+49 30 23125 001', 'Lindner Furniture', 'Managing director'], ['Tarek Yilmaz', 'tarek.yilmaz@mail.example', '', '', ''],
      ['Brandt Timber', 'accounts@brandt-timber.example', '+49 30 23125 088', 'Brandt Timber', ''],
    ] as const) db.run(`INSERT INTO contacts (name, email, phone, company, job_title, address, notes) VALUES (?,?,?,?,?,'','')`, name, email, phone, company, title);
    const task = (title: string, due: number | null, priority: string, done = 0) => db.run(`INSERT INTO tasks (title, notes, due, priority, done, created_at) VALUES (?, '', ?, ?, ?, ?)`, title, due === null ? null : utcToLocal(now + due * DAY, tz).slice(0, 10), priority, done, now - DAY);
    task('Check catalog pages 12 to 19', 2, 'high'); task('Update quote 2417', 1, 'normal'); task('Reorder oak planks', null, 'normal'); task('Fire safety briefing', -1, 'low', 1);
    for (const [name, html] of [
      ['Directions to the showroom', '<p>Hello {name},</p><p>our showroom is at 12 Mill Street. You can park in the yard; the entrance is next to the workshop.</p>'],
      ['Delivery is on its way', '<p>Hello {name},</p><p>your furniture is ready. We will deliver it on [date] between [time] and [time].</p>'],
    ] as const) db.run('INSERT INTO templates (name, html) VALUES (?, ?)', name, html);
    const idOf = (key: string) => db.get('SELECT id FROM messages WHERE remote_id = ?', key)!.id as number, ref = (key: string, day = '') => { const m = MAILS.find((x) => x.key === key)!; return { id: idOf(key), from: m.from[0], subject: m.subject, date: now - m.ago, ...(day ? { day } : {}) }; };
    const note = (about: string, kind: string, text: string, refs: object[] = [], stamp = '') => db.run('INSERT INTO ai_notes (about, kind, text, refs, stamp, created_at) VALUES (?, ?, ?, ?, ?, ?)', about, kind, text, JSON.stringify(refs), stamp, now);
    note(`m${idOf('french')}`, 'translation', 'Hello,\n\nwe saw your “Holm” table at the fair and would like to order three of them for our workshop. Do you deliver to Strasbourg, and what is the delivery time?\n\nThank you for your answer.\n\nKind regards\nCamille Laurent');
    note(`m${idOf('catalog')}`, 'conversation', `The second proof of the catalog is there; pages 12 to 19 are to be checked by Friday [M${idOf('catalog')}].\n– You promised Sofia your comments for Thursday.\n– Still open: your corrections.`, [ref('catalog')], String(idOf('catalog-r')));
    note(`a${db.get("SELECT id FROM attachments WHERE filename = 'Invoice 10-3381.pdf'")!.id}`, 'file', 'Invoice from Brandt Timber for oak planks.\n– Amount: 4,812.30 euros\n– Payable within 14 days');
    note('digest', 'digest', `– Saw blades for hardwood are 15% off until Sunday [M${idOf('tools')}].\n– Free webinar on oil finishes on Thursday at 5 p.m. [M${idOf('tools')}]\n– Oak stays in demand, and there are new rules for packaging [M${idOf('news')}].`, [ref('tools'), ref('news')]);
    db.run('INSERT INTO searches (name, query) VALUES (?, ?)', 'Unread with attachment', 'is:unread has:attachment');
    db.run("UPDATE folders SET favorite = 1 WHERE name = 'Projects'");
    db.run('INSERT INTO quick_steps (name, actions) VALUES (?, ?)', 'Read and archive', JSON.stringify([{ type: 'read', value: '' }, { type: 'archive', value: '' }]));
    db.run('INSERT INTO quick_steps (name, actions) VALUES (?, ?)', 'Invoice to Projects', JSON.stringify([{ type: 'read', value: '' }, { type: 'category', value: 'Invoices' }, { type: 'move', value: 'Projects' }]));
    db.run('INSERT INTO contact_groups (name, members) VALUES (?, ?)', 'Trade fair team', JSON.stringify([{ name: 'Jonas Keller', address: 'jonas@lindner-furniture.example' }, { name: 'Sofia Lindner', address: 'sofia@lindner-furniture.example' }]));
    const inDays = (n: number) => utcToLocal(now + n * DAY, tz).slice(4, 10);
    db.run('UPDATE contacts SET birthday = ? WHERE name = ?', `1988${inDays(4)}`, 'Miriam Vogt'); db.run('UPDATE contacts SET birthday = ? WHERE name = ?', `-${inDays(16)}`, 'Jonas Keller');
    db.run('UPDATE tasks SET steps = ? WHERE title = ?', JSON.stringify([{ text: 'Look up the current oak price', done: true }, { text: 'Work out the discount for 40 tables', done: false }, { text: 'Send the new quote to Miriam Vogt', done: false }]), 'Update quote 2417');
    db.run("UPDATE tasks SET repeat = 'monthly' WHERE title = 'Reorder oak planks'");
    for (const [title, category] of [['Call with Lakeview Hotel', 'Customers'], ['Customer visit to the showroom', 'Customers'], ['Prepare trade fair planning', 'Internal']] as const) db.run('INSERT INTO event_categories (uid, category_id) SELECT ?, id FROM categories WHERE name = ?', `demo-${title}`, category);
    note('pm.vogt@lakeview-hotel.example', 'person', `Miriam Vogt wants to order 40 “Fjord” bedside tables and is waiting for the delivery time and a volume discount by noon tomorrow [M${idOf('quote')}].\n– She would like to see oak samples in the showroom next Wednesday at 10 a.m. [M${idOf('showroom')}]`, [ref('quote'), ref('showroom')], String(idOf('quote')));
    for (const [name, text] of Object.entries(DOCS)) {
      const doc = db.run('INSERT INTO docs (name, bytes, added_at) VALUES (?, ?, ?)', name, Buffer.byteLength(text), now).id;
      const c = db.run('INSERT INTO chunks (doc_id, seq, text) VALUES (?, 0, ?)', doc, text).id;
      db.run('INSERT INTO chunks_fts (rowid, name, text) VALUES (?, ?, ?)', c, name, text);
    }
  });
  settings.update({ aiAboutMe: 'Alex Berger, sales and workshop planning at Lindner Furniture.' });
}
