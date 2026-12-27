# ChatLook als Desktop-Programm

Für jedes System gibt es eine einzelne Datei. Sie läuft ohne Installation und ohne Administrator- oder root-Rechte.

| System | Datei | Voraussetzung |
| --- | --- | --- |
| Windows (Intel/AMD) | `ChatLook-<Version>-windows-x64.exe` | Windows 10 oder neuer |
| Windows (ARM) | `ChatLook-<Version>-windows-arm64.exe` | Windows 11 auf ARM |
| macOS (Apple-Chip) | `ChatLook-<Version>-macos-arm64.zip` | macOS 13 oder neuer |
| macOS (Intel) | `ChatLook-<Version>-macos-x64.zip` | macOS 13 oder neuer |
| Linux (Intel/AMD) | `ChatLook-<Version>-linux-x86_64.AppImage` | grafische Oberfläche, `fusermount3` oder `fusermount` |
| Linux (ARM64) | `ChatLook-<Version>-linux-arm64.AppImage` | wie oben |

## Starten

### Windows

Die `.exe` doppelt anklicken. Beim ersten Start einer Version entpackt sie sich in wenigen Sekunden nach `%LOCALAPPDATA%\ChatLook\Programm`, danach startet sie sofort. Es gibt keinen Eintrag unter „Installierte Apps“.

**Warnung beim ersten Start (solange die Datei nicht signiert ist):**

1. Edge meldet nach dem Herunterladen eventuell, die Datei werde selten heruntergeladen: neben dem Eintrag auf **…** → **Beibehalten** → **Mehr anzeigen** → **Trotzdem beibehalten**.
2. Beim Start erscheint „Der Computer wurde durch Windows geschützt“: auf **Weitere Informationen** klicken, dann auf **Trotzdem ausführen**.

Alternativ vor dem ersten Start: Rechtsklick auf die Datei → **Eigenschaften** → unten **Zulassen** ankreuzen → **OK**.

Zwei Sperren lassen sich so nicht umgehen: die *intelligente App-Steuerung* von Windows 11 blockiert unsignierte Programme ohne Ausnahme, und Firmenrichtlinien (AppLocker, WDAC) können Programme aus Benutzerordnern verbieten. Hier hilft nur eine signierte Fassung beziehungsweise eine Freigabe durch die IT.

### macOS

Die `.zip` doppelt anklicken und `ChatLook.app` per Finder an den gewünschten Ort ziehen, zum Beispiel in `Programme` im eigenen Benutzerordner. Dann doppelt anklicken.

**Warnung beim ersten Start (solange die App nicht von Apple beglaubigt ist):**

*macOS 15 und neuer:*

1. ChatLook einmal öffnen. Es erscheint „ChatLook wurde nicht geöffnet“. Auf **Fertig** klicken, nicht auf „In den Papierkorb legen“.
2. **Systemeinstellungen** → **Datenschutz & Sicherheit** öffnen und nach unten zum Abschnitt **Sicherheit** blättern.
3. Neben dem Hinweis zu ChatLook auf **Dennoch öffnen** klicken, noch einmal bestätigen und das Kennwort eingeben. Der Knopf ist nur etwa eine Stunde nach dem Startversuch sichtbar.

*macOS 13 und 14:* Rechtsklick auf ChatLook → **Öffnen** → **Öffnen**.

Verlangt macOS dabei ein Administratorkennwort, das man nicht hat, geht es im Terminal ohne:

```sh
xattr -dr com.apple.quarantine ~/Applications/ChatLook.app
```

**Schlüsselbund:** ChatLook legt seinen Schlüssel im Schlüsselbund ab. Weil die App ohne Entwicklerzertifikat keine dauerhafte Identität hat, fragt macOS nach jedem Update, ob ChatLook auf „ChatLook Safe Storage“ zugreifen darf. **Immer erlauben** wählen. Wer ablehnt, bekommt eine Fehlermeldung mit „Erneut versuchen“; es geht nichts verloren.

### Linux

Browser entfernen beim Herunterladen die Ausführungsberechtigung. Deshalb einmalig:

- GNOME: Rechtsklick → **Eigenschaften** → **Als Programm ausführbar** einschalten
- KDE: Rechtsklick → **Eigenschaften** → **Berechtigungen** → **Ausführbar**
- Terminal: `chmod +x ChatLook-*.AppImage`

Danach doppelt anklicken. `libfuse2` ist nicht nötig. Ganz ohne FUSE (etwa im Container) hilft `APPIMAGE_EXTRACT_AND_RUN=1 ./ChatLook-….AppImage`.

GNOME zeigt ohne die Erweiterung „AppIndicator“ keine Symbole im Infobereich. ChatLook merkt das und verkleinert das Fenster beim Schließen, statt es zu verstecken.

## Im Hintergrund

Schließt man das Fenster, läuft ChatLook im Infobereich (macOS: im Dock) weiter, damit neue Mails abgerufen und Antwortentwürfe vorbereitet werden. Beendet wird es über das Symbol → **ChatLook beenden**, mit Strg+Q oder Cmd+Q. Abschalten lässt sich das im Menü **Datei** → **Beim Schließen im Infobereich weiterlaufen** (unter Windows und Linux blendet Alt die Menüleiste ein; auf dem Mac steht der Punkt im Menü **ChatLook**).

`mailto:`-Links nimmt ChatLook an, macht sich aber nicht selbst zum Standardprogramm. Auf dem Mac wählt man es in den Einstellungen von Apple Mail, unter Linux in den Standardanwendungen (dafür muss die AppImage ins Menü eingebunden sein, etwa mit „Gear Lever“). Unter Windows ist das ohne Installation nicht vorgesehen; `ChatLook.exe "mailto:…"` funktioniert.

Beim ersten Start lädt Chromium unter Windows und Linux die Wörterbücher für die Rechtschreibprüfung (Deutsch, Englisch) von einem Google-Server. Dabei werden keine Inhalte übertragen; ist der Server gesperrt, fehlt nur die Prüfung.

## Updates

ChatLook fragt einmal am Tag bei GitHub nach dem neuesten Release und zeigt einen Hinweis, wenn es einen gibt. Übertragen wird dabei nur die Anfrage selbst. Geladen wird erst nach einem Klick auf **Update laden** unter **Einstellungen → Allgemein**, eingesetzt erst mit **Neu starten und aktualisieren**. Die tägliche Suche lässt sich dort abschalten; von Hand geht sie auch über das Menü **Nach Updates suchen …**.

- ChatLook prüft Größe und SHA-256-Prüfsumme, die GitHub zur Datei nennt, und ersetzt dann die eigene Programmdatei. Administratorrechte sind nicht nötig. Die Prüfsumme schützt vor beschädigten Downloads, nicht vor einem gekaperten GitHub-Konto; dagegen hilft nur eine Signatur.
- Der Dateiname bleibt gleich, damit Verknüpfungen weiter stimmen. Wer die Versionsnummer im Namen nicht möchte, nennt die Datei zum Beispiel `ChatLook.exe`.
- Die vorige Fassung liegt als `….chatlook-alt` daneben, bis die neue einmal gestartet ist. Startet die neue nicht, die Endung entfernen und die alte weiterbenutzen.
- Ist der Ordner schreibgeschützt, führt ein Link zum Download auf GitHub.
- Solange das Repository privat ist, zeigt GitHub die Releases nur mit Zugriffsschlüssel: auf GitHub unter **Settings → Developer settings → Fine-grained tokens** einen Schlüssel nur für dieses Repository mit **Contents: Read-only** anlegen und in ChatLook eintragen. Er wird verschlüsselt gespeichert.

## Wo liegen die Daten?

| System | Ordner |
| --- | --- |
| Windows | `%APPDATA%\ChatLook` |
| macOS | `~/Library/Application Support/ChatLook` |
| Linux | `~/.config/ChatLook` |

Der Ordner enthält die Datenbank (`chatlook.db`), den Schlüssel für Kennwörter und Anmeldungen (`schluessel.json`), Fenstereinstellungen, ein Fehlerprotokoll (`desktop.log`) und den Browserspeicher (`browser`). Über **Datei → Datenordner öffnen** kommt man direkt dorthin. Für eine Sicherung ChatLook beenden und den ganzen Ordner kopieren.

Der Schlüssel in `schluessel.json` ist mit dem Schlüsselbund des Systems verschlüsselt: DPAPI unter Windows, Schlüsselbund auf dem Mac, GNOME-Schlüsselbund oder KWallet unter Linux. Eine Sicherung lässt sich deshalb nur mit demselben Benutzerkonto vollständig wiederherstellen. Gibt es unter Linux keinen Schlüsselbund, liegt der Schlüssel unverschlüsselt in der Datei, die nur der eigene Benutzer lesen darf. Kann ChatLook einen vorhandenen Schlüssel nicht lesen, meldet es das und erzeugt nur auf ausdrücklichen Wunsch einen neuen.

**Aktualisieren:** ChatLook beenden und die neue Datei starten. Die Daten bleiben erhalten; ältere entpackte Fassungen räumt der Windows-Starter selbst auf.

**Entfernen:** ChatLook beenden, die Datei und den Datenordner löschen, unter Windows zusätzlich `%LOCALAPPDATA%\ChatLook`. Für Name und Symbol der Benachrichtigungen legt der Windows-Starter außerdem den Registry-Schlüssel `HKCU\Software\Classes\AppUserModelId\de.sodala.chatlook` an.

## Portabler Modus (USB-Stick)

Neben der Programmdatei einen Ordner mit dem Namen **`ChatLook-Daten`** anlegen. ChatLook speichert dann alles dort, unter Windows auch die entpackten Programmdateien.

- Der Schlüssel liegt dann **unverschlüsselt** in diesem Ordner, sonst wäre er auf dem nächsten Rechner nicht lesbar. Wer den Ordner hat, hat Zugriff auf die Postfächer. Der Stick sollte also verschlüsselt sein (BitLocker To Go, VeraCrypt, LUKS).
- Auf dem Mac muss `ChatLook.app` vorher mit dem Finder verschoben worden sein. Direkt aus „Downloads“ gestartete Apps führt macOS von einem anderen Ort aus, dann wird der Ordner nicht gefunden.

## Sandbox unter Linux

Chromium trennt die Darstellung von Webseiten und Mails durch eine Sandbox vom Rest des Systems. Sie braucht *unprivilegierte User-Namespaces*. Ubuntu ab 24.04 sperrt diese per AppArmor für unbekannte Programme, und ein AppImage kann ohne root weder ein AppArmor-Profil noch einen setuid-Helfer einrichten.

ChatLook startet deshalb immer zuerst **mit** Sandbox. Nur wenn Chromium meldet, dass keine nutzbar ist, startet es ein zweites Mal mit `--no-sandbox`. Welcher Fall vorliegt, steht unter **Hilfe → Über ChatLook** (Alt blendet die Menüleiste ein).

Ohne Sandbox gilt: ChatLook bereinigt Mail-HTML auf dem lokalen Server und führt darin keine Skripte aus. Diese Schutzschichten bleiben. Es fehlt aber die letzte: Eine Sicherheitslücke in Chromium selbst könnte dann mit den Rechten des angemeldeten Benutzers ausgenutzt werden. Wer einmalig root-Rechte hat, sollte die Sandbox freischalten:

```sh
sudo tee /etc/apparmor.d/chatlook >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile chatlook /home/*/{,**/}ChatLook-*.AppImage flags=(unconfined) {
  userns,
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/chatlook
```

## Selbst bauen

Voraussetzung ist Node.js ab 22.18.

```sh
npm ci
npm run desktop:dev      # bauen und direkt starten
npm run dist:linux       # AppImage für x64 und ARM64
npm run dist:win         # .exe für x64 und ARM64, auch unter Linux und ohne Wine
npm run dist:mac         # .zip für beide Mac-Architekturen, auch unter Linux
node scripts/desktop/smoke.mjs --demo    # verpackte App dieses Systems starten und prüfen
node scripts/desktop/update-test.mjs     # Update der verpackten App gegen ein nachgebautes GitHub
node --test scripts/desktop/shell.test.ts
```

Die Ergebnisse liegen in `dist/release`. `node scripts/desktop/icons.mjs` erzeugt die Symbole neu aus `build/icon.svg` (braucht Playwright).

| Schalter | Wirkung |
| --- | --- |
| `--demo` | Beispieldaten in einem eigenen Datenordner |
| `--hidden` | nur im Infobereich starten |
| `--data-dir=<Ordner>` | anderer Datenordner |
| `--smoke-test=<Datei.png>` | starten, Bildschirmfoto und `<Datei.png>.json` schreiben, beenden; Rückgabewert 0 oder 1 |

Aufbau:

- `scripts/desktop/build.mjs` bündelt Hauptprozess und Server zu `dist/desktop/main.cjs`; das Paket enthält weder `node_modules` noch TypeScript.
- `scripts/desktop/portable.nsi` ist der Windows-Starter. Das Ziel `portable` von electron-builder wird absichtlich nicht benutzt: Es löscht und entpackt bei jedem Start denselben Ordner, auch wenn ChatLook von dort noch läuft.
- `scripts/desktop/AppRun` ist das Startskript im AppImage mit der Sandbox-Erkennung.
- `scripts/desktop/after-pack.mjs` setzt die Electron-Fuses und die Ad-hoc-Signatur für macOS. Unter Linux lädt es dafür `rcodesign` mit geprüfter Prüfsumme.

## Signieren

Ein Doppelklick ganz ohne Warnung ist unter Windows und macOS nur mit Zertifikaten möglich. Der Workflow `.github/workflows/desktop.yml` benutzt sie, sobald diese Geheimnisse im Repository hinterlegt sind; ohne sie baut er unsigniert (macOS: ad hoc signiert).

| Geheimnis | Inhalt |
| --- | --- |
| `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` | „Developer ID Application“-Zertifikat als base64-kodierte `.p12` und ihr Kennwort |
| `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | App-Store-Connect-Schlüssel für die Beglaubigung durch Apple |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Windows-Zertifikat als base64-kodierte `.pfx` und ihr Kennwort |

Öffentliche Windows-Zertifikate gibt es seit 2023 nur noch auf Hardware oder als Cloud-Dienst. Für Azure Artifact Signing (früher Trusted Signing) gehört stattdessen `win.azureSignOptions` in die `electron-builder.yml`.

## Veröffentlichen

1. Version mit `npm version <neu> --no-git-tag-version` erhöhen, `docs/release.md` anpassen.
2. Auf GitHub unter **Actions → Desktop → Run workflow** den Haken bei „Release-Entwurf …“ setzen. GitHub baut alle Fassungen, startet sie auf Windows, macOS und Linux und legt nur bei Erfolg einen Entwurf mit allen Dateien und Prüfsummen an.
3. Den Entwurf unter **Releases** öffnen und veröffentlichen. Dabei entsteht der Tag, und ChatLook bietet die neue Version als Update an. Entwürfe und Vorabversionen bietet es nicht an.
