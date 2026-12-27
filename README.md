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
| Mail | several accounts, shared inbox, conversations, folders, search, categories, flags, snooze, rules, signatures, attachments, scheduled sending, undo send, read receipts, automatic replies |
| Calendar | day, work week, week, month, series and exceptions, send and answer invitations, reminders, import and export (iCalendar) |
| Contacts, tasks | create, edit, vCard import and export, create a task from a message |
| AI | triage with short summary and urgency, draft with sources, open points, refine on request, writing help in the editor |

The search understands `from:` `to:` `subject:` `text:` `has:attachment` `is:unread` `is:read` `is:flagged` `before:2026-01-31` `after:2026-01-01`. The German names of these operators work too.

With Exchange and Microsoft 365, calendar, contacts, tasks, categories and automatic replies are stored on the server. IMAP has none of these. ChatLook then stores them on the computer, and the automatic reply only works while ChatLook is running.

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
5. Enter the application ID in ChatLook under **Settings › Accounts**. A client secret is not needed.

In companies, the IT department often has to agree. ChatLook deliberately uses Graph for Microsoft 365 because Microsoft is [shutting down EWS in Exchange Online](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/deprecation-of-ews-exchange-online). EWS remains for your own Exchange servers.

### Gmail

The easiest way is an app password. For signing in with Google, create an OAuth client of the type “Desktop app” in the Google Cloud Console and enter the client ID and client secret. As long as Google has not verified the app, this only works for registered test users, and the sign-in expires after about seven days.

## Limits

- No shared mailboxes, no public folders, no CalDAV or CardDAV. With Exchange and Microsoft 365 only the default calendar, contacts and tasks.
- Exchange and Microsoft 365 are tested against mock servers, not yet against real ones. IMAP and SMTP are tested against GreenMail.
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
| `server/mail`, `server/calendar` | synchronization, rules, outbox, events |
| `server/ai` | triage and drafts, ChatGPT, Claude, knowledge, MCP |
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
