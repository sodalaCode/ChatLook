import type { AiInfo } from '../shared/types.ts';
import type { Db } from './db.ts';
import type { MailStore } from './mail/store.ts';
import type { RemoteMessage } from './providers/types.ts';
import type { SettingsStore } from './settings.ts';
import { utcToLocal } from './calendar/time.ts';

const ME = { name: 'Alex Berger', address: 'alex@lindner-moebel.example' };
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

interface DemoMail {
  key: string; folder?: string; from: [string, string]; to?: [string, string]; subject: string; ago: number; text: string; html?: string; reply?: string;
  seen?: boolean; flagged?: boolean; category?: string; files?: [string, number][]; high?: boolean; list?: boolean; ics?: (now: number) => string;
  ai?: Partial<AiInfo> & { status: AiInfo['status'] };
}

const MAILS: DemoMail[] = [
  {
    key: 'preis', from: ['Miriam Vogt', 'm.vogt@hotel-seeblick.example'], subject: 'Nachfrage zum Angebot 2417: Lieferzeit und Mengenrabatt', ago: 12 * MIN, category: 'Kunden', files: [['Zimmerliste.xlsx', 48_200]],
    text: 'Guten Tag,\n\nvielen Dank für das Angebot 2417 über 40 Nachttische „Fjord“ in Eiche.\n\nBevor wir bestellen, haben wir noch zwei Fragen:\n1. Mit welcher Lieferzeit müssen wir rechnen? Wir eröffnen den neuen Flügel am 1. April.\n2. Gibt es bei dieser Menge einen Rabatt?\n\nEine Rückmeldung bis morgen Mittag wäre sehr hilfreich.\n\nMit freundlichen Grüßen\nMiriam Vogt\nHotel Seeblick',
    ai: {
      status: 'ready', priority: 'high', topic: 'Angebot 2417', confidence: 'high', reason: 'Kundin fragt nach Lieferzeit und Rabatt und braucht die Antwort bis morgen Mittag.',
      summary: 'Fragt vor der Bestellung von 40 Nachttischen nach Lieferzeit und Mengenrabatt. Antwort bis morgen Mittag erbeten.',
      draft: 'Guten Tag Frau Vogt,\n\nvielen Dank für Ihre Rückmeldung zum Angebot 2417.\n\nZur Lieferzeit: Möbel der Serie „Fjord“ fertigen wir auf Bestellung, die Lieferzeit beträgt derzeit 6 bis 8 Wochen ab Auftragsbestätigung. Bei einer Bestellung bis Ende Januar liefern wir damit rechtzeitig vor dem 1. April.\n\nZum Rabatt: Ab 25 Stück gewähren wir 8 % auf den Listenpreis. Für Ihre 40 Nachttische gilt dieser Rabatt also.\n\nWenn Sie möchten, sende ich Ihnen das angepasste Angebot gleich zu.\n\nMit freundlichen Grüßen\nAlex Berger',
      openQuestions: [], sources: [
        { kind: 'local', title: 'Preisliste und Konditionen.md', snippet: 'Mengenrabatt: ab 10 Stück 5 %, ab 25 Stück 8 %, ab 50 Stück nach Absprache. Die Rabatte gelten auf den Listenpreis.', score: null },
        { kind: 'local', title: 'Lieferung und Montage.md', snippet: 'Serie Fjord: Fertigung auf Bestellung, Lieferzeit derzeit 6 bis 8 Wochen ab Auftragsbestätigung.', score: null },
      ],
    },
  },
  {
    key: 'einladung', from: ['Jonas Keller', 'jonas@lindner-moebel.example'], subject: 'Messeplanung Frühjahr', ago: 47 * MIN, category: 'Intern',
    text: 'Hallo Alex,\n\nich habe uns einen Termin für die Messeplanung eingestellt. Passt das bei dir?\n\nBring bitte die Standmaße mit.\n\nViele Grüße\nJonas',
    ics: (now) => {
      const d = new Date(now + 2 * DAY).toISOString().slice(0, 10).replaceAll('-', '');
      return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:demo-messe\r\nDTSTART;TZID=Europe/Berlin:${d}T140000\r\nDTEND;TZID=Europe/Berlin:${d}T150000\r\nSUMMARY:Messeplanung Frühjahr\r\nLOCATION:Besprechungsraum 2\r\nORGANIZER;CN=Jonas Keller:mailto:jonas@lindner-moebel.example\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME.address}\r\nEND:VEVENT\r\nEND:VCALENDAR`;
    },
    ai: { status: 'not-needed', priority: 'normal', topic: 'Messeplanung', summary: 'Einladung zur Messeplanung; bitte die Standmaße mitbringen.', reason: 'Die Einladung lässt sich direkt beantworten.' },
  },
  {
    key: 'reklamation', from: ['Tarek Yilmaz', 'tarek.yilmaz@mail.example'], subject: 'Tischplatte hat einen Riss', ago: 3 * HOUR, category: 'Kunden', files: [['Foto Tischplatte.jpg', 1_840_000]],
    text: 'Hallo,\n\nvor drei Wochen wurde unser Esstisch „Holm“ geliefert (Auftrag 88120). Seit gestern ist in der Platte ein etwa 15 cm langer Riss zu sehen, ein Foto hängt an.\n\nWas können wir da machen?\n\nGrüße\nTarek Yilmaz',
    ai: {
      status: 'ready', priority: 'high', topic: 'Reklamation', confidence: 'medium', reason: 'Der Kunde meldet einen Schaden und erwartet einen Vorschlag.',
      summary: 'Meldet einen Riss in der drei Wochen alten Tischplatte „Holm“ (Auftrag 88120) und fragt, wie es weitergeht.',
      draft: 'Hallo Tarek Yilmaz,\n\nes tut uns leid, dass die Platte Ihres Tisches gerissen ist. Danke für das Foto und die Auftragsnummer.\n\nDas ist ein Fall für die Gewährleistung: Wir tauschen die Platte kostenlos aus. Unser Montageteam bringt die neue Platte mit und nimmt die alte gleich wieder mit.\n\nAls Termin schlage ich [Terminvorschlag] vor. Passt das bei Ihnen?\n\nMit freundlichen Grüßen\nAlex Berger',
      openQuestions: ['Wann hat das Montageteam Zeit für den Austausch?'],
      sources: [{ kind: 'local', title: 'Reklamationen.md', snippet: 'Risse in Massivholzplatten innerhalb von 24 Monaten: kostenloser Austausch der Platte durch das Montageteam.', score: null }],
    },
  },
  {
    key: 'rechnung', from: ['Holzhandel Brandt', 'buchhaltung@holz-brandt.example'], subject: 'Rechnung 10-3381', ago: 6 * HOUR, seen: true, category: 'Rechnungen', files: [['Rechnung 10-3381.pdf', 96_300]],
    text: 'Guten Tag,\n\nanbei erhalten Sie die Rechnung 10-3381 über 4.812,30 Euro. Zahlungsziel: 14 Tage.\n\nFreundliche Grüße\nHolzhandel Brandt',
    ai: { status: 'not-needed', priority: 'normal', topic: 'Rechnung', summary: 'Rechnung über 4.812,30 Euro, zahlbar in 14 Tagen.', reason: 'Zur Kenntnis, keine Frage.' },
  },
  {
    key: 'praktikum', from: ['Lea Hoffmann', 'lea.hoffmann@mail.example'], subject: 'Anfrage Schülerpraktikum im März', ago: 1 * DAY + 2 * HOUR,
    text: 'Guten Tag,\n\nich besuche die 9. Klasse und suche für die Zeit vom 9. bis 20. März einen Praktikumsplatz in einer Tischlerei. Wäre das bei Ihnen möglich?\n\nViele Grüße\nLea Hoffmann',
    ai: {
      status: 'ready', priority: 'normal', topic: 'Praktikum', confidence: 'low', reason: 'Konkrete Anfrage, die eine Zu- oder Absage braucht.',
      summary: 'Fragt nach einem Schülerpraktikum vom 9. bis 20. März.',
      draft: 'Hallo Lea,\n\nschön, dass du dich für unsere Werkstatt interessierst.\n\n[Zusage oder Absage für den 9. bis 20. März]\n\nSchick mir bitte noch das Formular deiner Schule zum Praktikum, damit wir alles vorbereiten können.\n\nViele Grüße\nAlex Berger',
      openQuestions: ['Ist im März ein Praktikumsplatz frei?', 'Wer würde Lea in der Werkstatt betreuen?'], sources: [],
    },
  },
  {
    key: 'news', from: ['Möbelbranche aktuell', 'newsletter@moebelbranche.example'], subject: 'Eiche bleibt gefragt: die Trends der Woche', ago: 1 * DAY + 5 * HOUR, list: true,
    text: 'Eiche bleibt gefragt. Außerdem: neue Regeln für Verpackungen und ein Blick auf die Frühjahrsmessen.',
    html: '<table width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;margin:auto;font-family:Georgia,serif"><tr><td style="background:#2d4a3e;color:#fff;padding:22px"><h1 style="margin:0;font-size:25px">Möbelbranche aktuell</h1></td></tr><tr><td style="padding:22px"><img src="https://img.moebelbranche.example/eiche.jpg" alt="Eichenbretter" width="570" height="120"><h2>Eiche bleibt gefragt</h2><p>Die Nachfrage nach heimischen Hölzern steigt im dritten Jahr in Folge.</p><p><a href="https://moebelbranche.example/eiche">Weiterlesen</a></p></td></tr></table>',
    ai: { status: 'skipped', reason: 'Automatisch versendete Nachricht.' },
  },
  {
    key: 'katalog', from: ['Sofia Lindner', 'sofia@lindner-moebel.example'], subject: 'Korrekturabzug Katalog', ago: 2 * DAY, seen: true, flagged: true, category: 'Intern', files: [['Katalog Korrektur 2.pdf', 7_420_000]],
    text: 'Hallo Alex,\n\nder zweite Korrekturabzug ist da. Kannst du bis Freitag die Seiten 12 bis 19 prüfen?\n\nDanke dir\nSofia',
    reply: 'Hallo Sofia,\n\nmache ich, du bekommst die Anmerkungen am Donnerstag.\n\nViele Grüße\nAlex',
  },
  { key: 'dank', from: ['Praxis Dr. Sommer', 'empfang@praxis-sommer.example'], subject: 'Danke für die schnelle Montage', ago: 4 * DAY, seen: true, category: 'Kunden', text: 'Hallo,\n\ndie Empfangstheke steht und sieht großartig aus. Bitte richten Sie dem Montageteam unseren Dank aus.\n\nHerzliche Grüße\nDas Team der Praxis Dr. Sommer' },
  { key: 'projekt', folder: 'Projekte', from: ['Architekturbüro Nord', 'post@architektur-nord.example'], subject: 'Grundriss Bibliothek, Stand 3', ago: 6 * DAY, seen: true, files: [['Grundriss Stand 3.pdf', 2_210_000]], text: 'Guten Tag,\n\nanbei der aktuelle Grundriss für die Regalwand.\n\nMit freundlichen Grüßen\nArchitekturbüro Nord' },
  { key: 'spam', folder: 'Junk', from: ['Gewinnzentrale', 'info@gewinn.example'], subject: 'Ihr Gewinn wartet', ago: 3 * DAY, text: 'Klicken Sie jetzt.' },
];

const DOCS: Record<string, string> = {
  'Preisliste und Konditionen.md': '# Konditionen\n\nMengenrabatt: ab 10 Stück 5 %, ab 25 Stück 8 %, ab 50 Stück nach Absprache. Die Rabatte gelten auf den Listenpreis.\n\nZahlungsziel: 14 Tage netto. Ab 5.000 Euro 30 % Anzahlung.',
  'Lieferung und Montage.md': '# Lieferzeiten\n\nSerie Fjord: Fertigung auf Bestellung, Lieferzeit derzeit 6 bis 8 Wochen ab Auftragsbestätigung.\n\nSerie Holm: ab Lager, 5 bis 10 Werktage.\n\nDie Montage kostet 89 Euro pauschal, ab 1.500 Euro Auftragswert ist sie kostenlos.',
  'Reklamationen.md': '# Reklamationen\n\nRisse in Massivholzplatten innerhalb von 24 Monaten: kostenloser Austausch der Platte durch das Montageteam. Ein Foto und die Auftragsnummer genügen.',
};

/** Fills the demo with a small furniture workshop. All people and companies are made up. */
export function fillDemo(db: Db, store: MailStore, settings: SettingsStore) {
  if (db.get('SELECT 1 FROM accounts')) return;
  const now = Date.now(), tz = 'Europe/Berlin';
  db.tx(() => {
    const account = db.run(`INSERT INTO accounts (kind, auth, email, name, signature) VALUES ('demo', 'none', ?, ?, ?)`, ME.address, ME.name, '<p>Alex Berger<br>Lindner Möbel · Werkstatt und Verkauf</p>').id;
    store.updateFolders(account, ([['inbox', 'Posteingang'], ['sent', 'Gesendet'], ['drafts', 'Entwürfe'], ['archive', 'Archiv'], ['junk', 'Junk'], ['trash', 'Papierkorb'], [null, 'Projekte']] as const).map(([role, name]) => ({ remoteId: name, parentRemoteId: null, name, path: name, role })));
    db.run('UPDATE folders SET synced_at = ?', now);
    for (const [name, color] of [['Kunden', '#2f7d5b'], ['Intern', '#4a6fa5'], ['Rechnungen', '#b7791f']] as const) db.run('INSERT INTO categories (name, color) VALUES (?, ?)', name, color);
    const folder = (name: string) => db.get('SELECT id FROM folders WHERE name = ?', name)!.id as number;
    for (const m of MAILS) {
      const mail: RemoteMessage = {
        remoteId: m.key, messageId: `<${m.key}@demo.example>`, inReplyTo: '', references: [], from: { name: m.from[0], address: m.from[1] }, to: [ME], cc: [], bcc: [], replyTo: [],
        subject: m.subject, date: now - m.ago, text: m.text, html: m.html ?? null, seen: !!m.seen, flagged: !!m.flagged, answered: !!m.reply, isDraft: false, importance: m.high ? 'high' : 'normal',
        categories: m.category ? [m.category] : [], ics: m.ics?.(now) ?? null, headers: m.list ? { 'list-id': 'newsletter' } : {},
        attachments: (m.files ?? []).map(([filename, size], i) => ({ remoteId: String(i), filename, size, contentType: filename.endsWith('.pdf') ? 'application/pdf' : filename.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream', inline: false })),
      };
      const id = store.upsert(account, folder(m.folder ?? 'Posteingang'), mail)!;
      if (m.reply) store.upsert(account, folder('Gesendet'), { ...mail, remoteId: `${m.key}-r`, messageId: `<${m.key}-r@demo.example>`, inReplyTo: mail.messageId, references: [mail.messageId], from: ME, to: [mail.from], subject: `AW: ${m.subject}`, date: mail.date + 3 * HOUR, text: m.reply, seen: true, flagged: false, answered: false, attachments: [], ics: null, categories: [] });
      if (m.ai) {
        const a = m.ai;
        db.run(`INSERT INTO ai (message_id, status, priority, topic, summary, reason, draft, confidence, open_questions, sources, model, is_example, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)`,
          id, a.status, a.priority ?? null, a.topic ?? null, a.summary ?? null, a.reason ?? null, a.draft ?? null, a.confidence ?? null, JSON.stringify(a.openQuestions ?? []), JSON.stringify(a.sources ?? []), null, now - m.ago + 20_000);
      }
    }
    const event = (title: string, dayOffset: number, time: string, minutes: number, more: { location?: string; rrule?: string; allDay?: boolean; reminder?: number } = {}) => {
      const day = utcToLocal(now + dayOffset * DAY, tz).slice(0, 10);
      const start = more.allDay ? Date.parse(`${day}T00:00:00Z`) : Date.parse(`${day}T${time}:00Z`) - (Date.parse(`${utcToLocal(Date.parse(`${day}T12:00:00Z`), tz)}:00Z`) - Date.parse(`${day}T12:00:00Z`));
      const end = start + (more.allDay ? DAY : minutes * MIN);
      const local = (t: number) => (more.allDay ? new Date(t).toISOString().slice(0, 10) : utcToLocal(t, tz));
      db.run(`INSERT INTO events (uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, reminder_minutes, show_as, is_organizer) VALUES (?,?,?,'',?,?,?,?,?,?,?,?,'busy',1)`,
        `demo-${title}`, title, more.location ?? '', local(start), local(end), tz, Number(!!more.allDay), start, end, more.rrule ?? null, more.reminder ?? null);
    };
    const monday = -((new Date(now).getDay() + 6) % 7);
    event('Werkstattrunde', monday, '08:30', 30, { location: 'Werkstatt', rrule: 'FREQ=WEEKLY;BYDAY=MO' });
    event('Aufmaß Bibliothek', monday + 1, '10:00', 90, { location: 'Nordstraße 4' });
    event('Telefonat Hotel Seeblick', monday + 2, '11:00', 30);
    event('Lieferung Praxis Dr. Sommer', monday + 3, '09:00', 180);
    event('Katalog: Abgabe Korrektur', monday + 4, '', 0, { allDay: true });
    event('Kundentermin Ausstellung', monday + 4, '15:00', 60, { location: 'Verkaufsraum' });
    event('Messeplanung vorbereiten', 1, '13:00', 60);
    for (const [name, email, phone, company, title] of [
      ['Miriam Vogt', 'm.vogt@hotel-seeblick.example', '+49 30 23125 017', 'Hotel Seeblick', 'Einkauf'], ['Jonas Keller', 'jonas@lindner-moebel.example', '+49 30 23125 042', 'Lindner Möbel', 'Vertrieb'],
      ['Sofia Lindner', 'sofia@lindner-moebel.example', '+49 30 23125 001', 'Lindner Möbel', 'Geschäftsführung'], ['Tarek Yilmaz', 'tarek.yilmaz@mail.example', '', '', ''],
      ['Holzhandel Brandt', 'buchhaltung@holz-brandt.example', '+49 30 23125 088', 'Holzhandel Brandt', ''],
    ] as const) db.run(`INSERT INTO contacts (name, email, phone, company, job_title, address, notes) VALUES (?,?,?,?,?,'','')`, name, email, phone, company, title);
    const task = (title: string, due: number | null, priority: string, done = 0) => db.run(`INSERT INTO tasks (title, notes, due, priority, done, created_at) VALUES (?, '', ?, ?, ?, ?)`, title, due === null ? null : utcToLocal(now + due * DAY, tz).slice(0, 10), priority, done, now - DAY);
    task('Katalogseiten 12 bis 19 prüfen', 2, 'high'); task('Angebot 2417 anpassen', 1, 'normal'); task('Eichenbohlen nachbestellen', null, 'normal'); task('Brandschutzunterweisung', -1, 'low', 1);
    for (const [name, text] of Object.entries(DOCS)) {
      const doc = db.run('INSERT INTO docs (name, bytes, added_at) VALUES (?, ?, ?)', name, Buffer.byteLength(text), now).id;
      const c = db.run('INSERT INTO chunks (doc_id, seq, text) VALUES (?, 0, ?)', doc, text).id;
      db.run('INSERT INTO chunks_fts (rowid, name, text) VALUES (?, ?, ?)', c, name, text);
    }
  });
  settings.update({ aiAboutMe: 'Alex Berger, Verkauf und Werkstattplanung bei Lindner Möbel.' });
}
