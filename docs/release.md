Email, calendar, contacts and tasks with prepared reply drafts. One file per system, without installation and without administrator rights.

| System | File |
| --- | --- |
| Windows (Intel/AMD) | `ChatLook-VERSION-windows-x64.exe` |
| Windows (ARM) | `ChatLook-VERSION-windows-arm64.exe` |
| macOS (Apple silicon) | `ChatLook-VERSION-macos-arm64.zip` |
| macOS (Intel) | `ChatLook-VERSION-macos-x64.zip` |
| Linux (Intel/AMD) | `ChatLook-VERSION-linux-x86_64.AppImage` |
| Linux (ARM) | `ChatLook-VERSION-linux-arm64.AppImage` |

The version is called 0.2.1.0. The files carry the short form VERSION so that ChatLook 0.2.0 finds the update.

**Please update.** This version improves security and stability. ChatLook 0.2.0 finds it under Settings → General → Check for updates.

**Before you update**

- At the first start ChatLook converts its database. With a large mailbox this takes a few seconds. If it fails, the database stays as it was.
- After that, ChatLook 0.2.0 can no longer open the database. If you want to be able to go back, quit ChatLook first and copy its data folder (`docs/desktop.md` says where it is).

**Mail**

- New look with its own title bar, five accent colors, light, dark and high contrast; reading pane on the right, at the bottom or off; compact list; folders can be folded away
- Focused inbox, quick steps, saved searches, favorites, pinned messages, blocking senders, ignoring conversations, cleaning up by sender
- Messages in windows of their own, several messages written at the same time, undo for deleting, moving and archiving
- Shared mailboxes, search on the server, a page with all files, preview of Word, Excel and PowerPoint attachments, import and export of `.eml` and `.mbox` (import only with IMAP)
- Several signatures, templates, @ mentions, tables, fonts, smaller pictures, separate messages to each recipient
- Signing and encrypting with S/MIME, warnings of pretended senders and disguised links, a check for slips before sending

**Calendar, contacts, tasks**

- Several calendars, subscribed calendars, CalDAV and CardDAV, birthdays, categories, agenda, second time zone, finding free times, proposing another time, printing
- Contact groups; tasks with steps, repetition and reminder

**AI** (it makes suggestions and never sends, moves or deletes anything by itself)

- Questions about your mailbox and attachments, overview of the day, reminders of missing replies
- Summary, translation, short answers, rewriting and continuing, advice on the tone
- Suggestions for events and tasks, preparation of meetings, plan of the day, rules and searches from a sentence
- Assessment of suspicious messages on request

**Also new**

- The language can be chosen on the welcome screen.
- Large mailboxes and attachments are faster. Unfinished messages are kept when you close a window or quit.

**Known limits**

- The files are not signed; Windows and macOS show a warning at the first start. `docs/desktop.md` explains what to do then.
- Not yet tested with real Exchange, Microsoft 365 and Gmail accounts.
- Except for German and English, the translations have not been checked by native speakers. Mistakes are most likely in Hausa, Javanese, Nigerian Pidgin and Western Punjabi.
