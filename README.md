# ChatLook

Email, calendar, contacts and tasks in one program. The AI reads new mail and has reply drafts ready before you open the message. Nothing is ever sent without you.

- **Mailboxes:** IMAP/SMTP, Exchange Server (EWS), Microsoft 365 and Outlook.com (Graph), Gmail
- **AI:** ChatGPT or Claude, each by signing in with your own account, without an API key
- **Knowledge:** your own documents on the computer, MCP servers, and with Claude also the connectors of your account
- **Languages:** 30 of the most spoken languages in the world, see [Languages](#languages)
- **No installation:** one file per system, no administrator or root rights. How to start it: [docs/desktop.md](docs/desktop.md)

## Try it

```sh
npm ci
npm run demo
```

Then open the address shown in the terminal. The demo contains made-up mail and sample drafts and sends nothing. It needs Node.js 22.18 or later.

## What ChatLook can do

| Area | Features |
| --- | --- |
| Mail | several accounts and further sender addresses, shared mailboxes, one inbox for all, focused inbox, conversations, folders and favorites, search including older mail on the server, saved searches, categories, flags with a date, pinned messages, snooze, rules, quick steps, blocking, ignoring and cleaning up, a page with all files, several signatures, templates, attachments, large pictures made smaller before sending, drafts on the server, scheduled sending, sending to each person separately, mentions with @, messages in windows of their own, finding words in a message, a look at the text of Office files without another program, undo for sending, moving and deleting, read receipts, automatic replies, unsubscribing with one click, quiet hours for notifications, import and export (.eml, .mbox) |
| Safety | warnings of pretended senders, disguised links and dangerous attachments; S/MIME signing and encryption; a check for slips before sending (forgotten attachment, mistyped address, open placeholder); the AI looks at a doubtful message on request |
| Calendar | day, work week, week, month, agenda, several calendars, subscribed calendars (iCalendar address), birthdays from the contacts, categories, second time zone, series and exceptions, send and answer invitations, propose another time, join online meetings, see when everyone is free, reminders, printing, import and export (iCalendar), CalDAV |
| Contacts, tasks | create, edit, groups, birthdays, vCard import and export, CardDAV; tasks with steps, repetition and reminder, create a task from a message |
| AI for a message | triage with short summary and urgency (the list can put the most important first), draft with sources, open points, refine on request, reads PDF and Office attachments, suggests events, tasks, contacts and folders, short answers to choose from, summary, translation and questions about a conversation, writing help in the editor (rewrite, translate, continue, advice on the tone, subject) |
| AI for the mailbox | answers questions about your mail with references and, if you ask for it, prepares events, tasks and messages; overview and plan of the day, reminds you of missing replies and of what you promised, learns how you write, turns a sentence into a rule or a search, summarizes selected messages, collects their details in a table and suggests where they belong |
| AI for your time | prepares meetings, plans the day into your free times, shows where things stand with a person, fills in an event or task from a sentence, breaks a task into steps |

The search understands `from:` `to:` `subject:` `text:` `has:attachment` `is:unread` `is:read` `is:flagged` `before:2026-01-31` `after:2026-01-01` `in:archive` `category:customers` `larger:5mb`. The German names of these operators work too.

With Exchange and Microsoft 365, calendar, contacts, tasks, categories and automatic replies are stored on the server. IMAP has none of these. ChatLook then stores them on the computer, and the automatic reply only works while ChatLook is running. For calendar and contacts, you can connect a CalDAV and CardDAV server such as Nextcloud to an IMAP account under **Settings › Accounts › Calendar and contacts**.

## What the AI may do

- It prepares, you decide. It sends, moves, deletes and enters nothing by itself; suggestions take effect only when you click.
- A draft that is written automatically sees only the mail exchanged with the same person, besides your knowledge and the busy times of your calendar. A message from a stranger can therefore not coax anything out of your mailbox.
- The whole mailbox is searched only when you ask a question yourself on the **Ask** page. No tool that leads outside is available there.
- What you start with a click sees what it needs: the preparation of an event the mail with its attendees (without attendees, mail on its topic), the overview of a person the mail with this person, the plan of the day your open tasks, important messages and free times. It uses no online sources either.
- If you set a time for it, the overview of the day is written once every morning. This is off at first.
- Excluded senders and domains stay out everywhere, also in search results. The same applies to encrypted mail.
- Learning your style sends about 30 of your sent messages to the AI once. The result is a text that you can read and change under **Settings › AI**.

## Signing and encrypting (S/MIME)

You need a certificate of your own as a `.p12` or `.pfx` file, from a certificate authority or your company. Add it under **Settings › Accounts › Signing and encrypting**. To write to someone in encrypted form, you need their certificate; ChatLook takes it from any message of theirs with a valid signature.

- The private key is stored encrypted. Decrypted text is only kept in memory, so encrypted mail can be found by subject and sender, but not by its content.
- As with every S/MIME program, the subject is not encrypted.
- Encryption works with RSA certificates. Those with elliptic curves can only sign.
- ChatLook does not check whether a certificate has been revoked.

## Languages

English, Chinese (Simplified and Traditional), Hindi, Spanish, Arabic, French, Bengali, Portuguese, Russian, Indonesian, Urdu, German, Japanese, Nigerian Pidgin, Marathi, Vietnamese, Telugu, Hausa, Turkish, Western Punjabi, Swahili, Filipino, Tamil, Persian, Korean, Thai, Javanese, Italian and Gujarati.

ChatLook starts in the language of the system. If it does not have that language, it starts in English. You can choose another one on the welcome screen or later under **Settings › General**. Drafts are written in the language of the mail, whatever you choose there.

The selection follows the ranking by total number of speakers. Spoken languages without a written standard of their own share an entry: Egyptian Arabic uses Arabic, Wu uses Simplified Chinese, Cantonese uses Traditional Chinese. Except for German and English, the translations have not been checked by native speakers. Corrections are welcome.

## Sign in to the AI

Under **Settings › AI**. Before you turn it on: new mail, the conversation so far and matching passages from your knowledge then go to OpenAI or Anthropic. For company mailboxes, find out first whether that is allowed. You can exclude individual senders and domains. Newsletters and automatic mail are not transmitted at all.

**ChatGPT:** “Continue with ChatGPT” opens the browser. You need a plan that allows use in other apps (Go, Plus, Pro or Business). OpenAI offers this way without an application for open-source apps that run on your own computer. Anyone who wants to offer ChatLook commercially needs approval from OpenAI. ([Terms](https://developers.openai.com/siwc/token-sharing-open-source), [help](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites))

**Claude:** Anthropic does not allow third-party apps to have their own sign-in with a Claude account. ChatLook therefore uses the unmodified program [Claude Code](https://code.claude.com/docs/en/setup), in which you sign in yourself. If it is missing, ChatLook shows the installation command under **Settings › AI**; administrator rights are not needed. ChatLook does not see any credentials. ([Terms](https://code.claude.com/docs/en/legal-and-compliance))

**Knowledge:** Custom GPTs, ChatGPT projects and Claude projects cannot be reached by other programs. Upload the documents under **Knowledge** instead, or connect the source as an MCP server. Only allow tools that read: otherwise a message from a stranger could try to trigger something through the AI.

## Set up Microsoft and Google

Both require the app to be registered once. IMAP accounts with a password and your own Exchange servers do not need this.

### Microsoft 365 and Outlook.com

1. [entra.microsoft.com](https://entra.microsoft.com) › App registrations › New registration
2. Account types: any organizational directory and personal Microsoft accounts
3. Platform “Mobile and desktop applications”, redirect URI `http://localhost/api/oauth/callback`
4. Delegated Graph permissions: `openid profile email offline_access User.Read Mail.ReadWrite Mail.Send MailboxSettings.ReadWrite Calendars.ReadWrite Contacts.ReadWrite Tasks.ReadWrite`
5. For shared mailboxes also `Mail.ReadWrite.Shared Mail.Send.Shared Calendars.ReadWrite.Shared`. ChatLook only asks for these when you add one.
6. Enter the application ID in ChatLook under **Settings › Accounts**. A client secret is not needed.

In companies, the IT department often has to agree. ChatLook deliberately uses Graph for Microsoft 365 because Microsoft is [shutting down EWS in Exchange Online](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/deprecation-of-ews-exchange-online). EWS remains for your own Exchange servers.

### Gmail

The easiest way is an app password. For signing in with Google, create an OAuth client of the type “Desktop app” in the Google Cloud Console and enter the client ID and client secret. As long as Google has not verified the app, this only works for registered test users, and the sign-in expires after about seven days.

## Limits

- No public folders. With Exchange and Microsoft 365 only the default contacts and task list.
- CalDAV and CardDAV work with user name and password (or an app password), not with a Google sign-in. Google Calendar can therefore not be connected that way. You can subscribe to it with its secret iCal address and read it.
- Messages can only be imported into IMAP accounts. Blocked senders, the focused inbox, pinned messages, quick steps and saved searches are only on this computer; rules work while ChatLook is running.
- You can only see the busy times of others if their server gives them out (Exchange, Microsoft 365 and some CalDAV servers).
- The warnings catch common tricks, not every fraud. A message without a warning is not necessarily genuine.
- Exchange and Microsoft 365 are tested against mock servers, not yet against real ones. IMAP and SMTP are tested against GreenMail, CalDAV and CardDAV against Radicale, S/MIME against OpenSSL.
- Subscribed calendars, birthdays on Microsoft servers, categories of events, contact groups and the steps, repetition and reminder of a task are only on this computer.
- The ChatGPT sign-in follows the published description and is tested against a mock service. OpenAI calls this access a preview.
- Except for German and English, the translations have not been checked by native speakers. Corrections are welcome.
- The programs are not signed. Windows and macOS therefore show a warning at the first start, see [docs/desktop.md](docs/desktop.md).

## Security

ChatLook consists of a server that listens only on `127.0.0.1` and a user interface with a random access key. Passwords and sign-ins are stored encrypted in the database. The mail itself is stored there unencrypted, as in Outlook; protect the computer with disk encryption. HTML mail is cleaned and shown without scripts in an isolated frame, external images are loaded only on request.

Once a day ChatLook asks GitHub for a new version (can be turned off under **Settings › General**). It is downloaded and installed only when you click, see [docs/desktop.md](docs/desktop.md#updates).

## Development

```sh
npm run dev         # server and user interface with automatic reload
npm run typecheck
npm test
```

For the IMAP tests, download [GreenMail](https://repo1.maven.org/maven2/com/icegreen/greenmail-standalone/) and set `GREENMAIL_JAR=/path/greenmail-standalone.jar` (needs Java). Without the variable they are skipped.

| Folder | Content |
| --- | --- |
| `server/providers` | IMAP, EWS, Graph behind a common interface |
| `server/mail`, `server/calendar` | synchronization, rules, outbox, warnings, S/MIME, events |
| `server/ai` | triage and drafts, questions, follow-ups, ChatGPT, Claude, knowledge, MCP |
| `web/src` | user interface (React) |
| `shared` | types and translations |
| `electron`, `scripts/desktop` | desktop packaging |

### Add a language

1. Create `shared/locales/xx.ts` (`xx` is the language code) in the same form as `de.ts`. The English text is the key, placeholders such as `{name}` stay as they are.
2. Register it in `shared/i18n.ts`: `LANGUAGES`, `LOADERS` and `DEFAULT_REGION`, and `isRtl` if it is written from right to left.
3. Add the code to `electronLanguages` in `electron-builder.yml` if Chromium has the language, otherwise a related one to `CHROMIUM` in `electron/language.ts`.
4. `npm test` reports missing entries. Until they are there, ChatLook shows the English text.

## License

Copyright © 2026 sodalaCode. ChatLook is free software under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`): you may use, change and share it. Anyone who shares it, or offers a changed version as a service on a network, must disclose the source code under the same license. There is no warranty. For use under other terms, ask the copyright holder.

`scripts/licenses.ts` collects the license texts of the software used at every build; in the program they are under **Settings › Third-party software**.
