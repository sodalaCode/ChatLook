# ChatLook

E-Mail, Kalender, Kontakte und Aufgaben in einem Programm. Die KI liest neue Mails und legt Antwortentwürfe bereit, bevor du die Mail öffnest. Gesendet wird nie etwas ohne dich.

- **Postfächer:** IMAP/SMTP, Exchange-Server (EWS), Microsoft 365 und Outlook.com (Graph), Gmail
- **KI:** ChatGPT oder Claude, jeweils über die Anmeldung mit dem eigenen Konto, ohne API-Schlüssel
- **Wissen:** eigene Dokumente auf dem Computer, MCP-Server, bei Claude auch die Connectors des Kontos
- **Ohne Installation:** eine Datei je System, keine Administrator- oder root-Rechte. Startanleitung: [docs/desktop.md](docs/desktop.md)

## Ausprobieren

```sh
npm ci
npm run demo
```

Danach die im Terminal angezeigte Adresse öffnen. Die Demo enthält erfundene Mails und Beispielentwürfe und sendet nichts. Nötig ist Node.js ab 22.18.

## Was ChatLook kann

| Bereich | Funktionen |
| --- | --- |
| Mail | mehrere Konten, gemeinsamer Posteingang, Unterhaltungen, Ordner, Suche (`von:`, `an:`, `betreff:`, `hat:anlage`), Kategorien, Markierungen, Wiedervorlage, Regeln, Signaturen, Anlagen, geplantes Senden, Senden rückgängig machen, Lesebestätigung, Abwesenheitsantwort |
| Kalender | Tag, Arbeitswoche, Woche, Monat, Serien und Ausnahmen, Einladungen senden und beantworten, Erinnerungen, Import und Export (iCalendar) |
| Kontakte, Aufgaben | anlegen, bearbeiten, vCard-Import und -Export, Aufgabe aus einer Mail |
| KI | Vorsortieren mit Kurzfassung und Dringlichkeit, Entwurf mit Quellenangabe, offene Punkte, Nachbessern auf Zuruf, Schreibhilfe im Editor |

Bei Exchange und Microsoft 365 liegen Kalender, Kontakte, Aufgaben, Kategorien und Abwesenheit auf dem Server. IMAP kennt das alles nicht. Dort speichert ChatLook sie auf dem Computer, und die Abwesenheitsantwort funktioniert nur, solange ChatLook läuft.

## KI anmelden

Unter **Einstellungen › KI**. Bevor du sie einschaltest: Neue Mails, der bisherige Verlauf und passende Auszüge aus deinem Wissen gehen dann an OpenAI beziehungsweise Anthropic. Kläre bei Firmenpostfächern vorher, ob das erlaubt ist. Einzelne Absender und Domains lassen sich ausschließen. Newsletter und automatische Mails werden gar nicht erst übertragen.

**ChatGPT:** „Weiter mit ChatGPT“ öffnet den Browser. Nötig ist ein Plan, der die Nutzung in anderen Apps erlaubt (Go, Plus, Pro oder Business). OpenAI bietet diesen Weg ohne Antrag für quelloffene Apps an, die auf dem eigenen Computer laufen. Wer ChatLook kommerziell anbieten will, braucht eine Freigabe von OpenAI. ([Bedingungen](https://developers.openai.com/siwc/token-sharing-open-source), [Hilfe](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites))

**Claude:** Anthropic erlaubt fremden Apps keine eigene Anmeldung mit einem Claude-Konto. ChatLook benutzt deshalb das unveränderte Programm [Claude Code](https://code.claude.com/docs/en/setup), in dem du dich selbst anmeldest. Fehlt es, zeigt ChatLook unter **Einstellungen → KI** den Installationsbefehl; Administratorrechte sind nicht nötig. ChatLook sieht keine Zugangsdaten. ([Bedingungen](https://code.claude.com/docs/en/legal-and-compliance))

**Wissen:** Eigene GPTs, ChatGPT-Projekte und Claude-Projekte sind für andere Programme nicht erreichbar. Lade die Dokumente stattdessen unter **Wissen** hoch oder verbinde die Quelle als MCP-Server. Gib nur Werkzeuge frei, die lesen: Eine fremde Mail könnte sonst versuchen, über die KI etwas auszulösen.

## Microsoft und Google einrichten

Beide verlangen, dass die App einmalig registriert ist. IMAP-Konten mit Passwort und eigene Exchange-Server brauchen das nicht.

### Microsoft 365 und Outlook.com

1. [entra.microsoft.com](https://entra.microsoft.com) › App-Registrierungen › Neue Registrierung
2. Kontotypen: beliebiges Organisationsverzeichnis und persönliche Microsoft-Konten
3. Plattform „Mobilgerät- und Desktopanwendungen“, Umleitungs-URI `http://localhost/api/oauth/callback`
4. Delegierte Graph-Berechtigungen: `openid profile email offline_access User.Read Mail.ReadWrite Mail.Send MailboxSettings.ReadWrite Calendars.ReadWrite Contacts.ReadWrite Tasks.ReadWrite`
5. Die Anwendungs-ID in ChatLook unter **Einstellungen › Konten** eintragen. Ein Clientschlüssel ist nicht nötig.

In Firmen muss oft die IT zustimmen. ChatLook nutzt für Microsoft 365 bewusst Graph, weil Microsoft [EWS in Exchange Online abschaltet](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/deprecation-of-ews-exchange-online). Für eigene Exchange-Server bleibt EWS.

### Gmail

Am einfachsten mit einem App-Passwort. Für die Google-Anmeldung in der Google Cloud Console einen OAuth-Client vom Typ „Desktop-App“ anlegen und Client-ID und Clientschlüssel eintragen. Solange die App bei Google nicht geprüft ist, gilt das nur für eingetragene Testnutzer, und die Anmeldung läuft nach etwa sieben Tagen ab.

## Grenzen

- Keine freigegebenen Postfächer, keine öffentlichen Ordner, kein CalDAV oder CardDAV. Bei Exchange und Microsoft 365 nur Standardkalender, -kontakte und -aufgaben.
- Exchange und Microsoft 365 sind gegen nachgebaute Server getestet, noch nicht gegen echte. IMAP und SMTP laufen im Test gegen GreenMail.
- Die ChatGPT-Anmeldung ist nach der veröffentlichten Beschreibung umgesetzt und gegen einen nachgebauten Dienst getestet. OpenAI bezeichnet diesen Zugang als Vorschau.
- Die Programme sind nicht signiert. Windows und macOS warnen deshalb beim ersten Start, siehe [docs/desktop.md](docs/desktop.md).

## Sicherheit

ChatLook besteht aus einem Server, der nur auf `127.0.0.1` lauscht, und einer Oberfläche mit zufälligem Zugangsschlüssel. Passwörter und Anmeldungen liegen verschlüsselt in der Datenbank. Die Mails selbst liegen dort unverschlüsselt, wie bei Outlook; schütze den Computer mit Festplattenverschlüsselung. HTML-Mails werden bereinigt und ohne Skripte in einem abgeschotteten Rahmen angezeigt, externe Bilder erst auf Wunsch geladen.

Einmal am Tag fragt ChatLook bei GitHub nach einer neuen Version (abschaltbar unter **Einstellungen › Allgemein**). Geladen und eingesetzt wird sie erst auf Klick, siehe [docs/desktop.md](docs/desktop.md#updates).

## Entwicklung

```sh
npm run dev         # Server und Oberfläche mit automatischem Neuladen
npm run typecheck
npm test
```

Für die IMAP-Tests [GreenMail](https://repo1.maven.org/maven2/com/icegreen/greenmail-standalone/) laden und `GREENMAIL_JAR=/pfad/greenmail-standalone.jar` setzen (braucht Java). Ohne die Variable werden sie übersprungen.

| Ordner | Inhalt |
| --- | --- |
| `server/providers` | IMAP, EWS, Graph hinter einer gemeinsamen Schnittstelle |
| `server/mail`, `server/calendar` | Abgleich, Regeln, Postausgang, Termine |
| `server/ai` | Vorsortieren und Entwürfe, ChatGPT, Claude, Wissen, MCP |
| `web/src` | Oberfläche (React) |
| `electron`, `scripts/desktop` | Desktop-Verpackung |

## Lizenz

Copyright © 2026 sodalaCode. ChatLook ist freie Software unter der [GNU Affero General Public License, Version 3](LICENSE) (`AGPL-3.0-only`): Du darfst es benutzen, ändern und weitergeben. Wer es weitergibt oder geändert als Dienst im Netz anbietet, muss den Quellcode unter derselben Lizenz offenlegen. Es gibt keine Gewährleistung. Für eine Nutzung zu anderen Bedingungen den Rechteinhaber fragen.

Die Lizenztexte der verwendeten Software sammelt `scripts/licenses.ts` bei jedem Bau; im Programm stehen sie unter **Einstellungen › Verwendete Software**.
