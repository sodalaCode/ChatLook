E-Mail, Kalender, Kontakte und Aufgaben mit vorbereiteten Antwortentwürfen. Eine Datei je System, ohne Installation und ohne Administratorrechte.

| System | Datei |
| --- | --- |
| Windows (Intel/AMD) | `ChatLook-0.1.2-windows-x64.exe` |
| Windows (ARM) | `ChatLook-0.1.2-windows-arm64.exe` |
| macOS (Apple-Chip) | `ChatLook-0.1.2-macos-arm64.zip` |
| macOS (Intel) | `ChatLook-0.1.2-macos-x64.zip` |
| Linux (Intel/AMD) | `ChatLook-0.1.2-linux-x86_64.AppImage` |
| Linux (ARM) | `ChatLook-0.1.2-linux-arm64.AppImage` |

**Seit 0.1.0**

- Lehnt OpenAI die Anmeldung ab, zeigt ChatLook den Grund an.
- Claude lässt sich Schritt für Schritt einrichten. Claude Code wird unter Windows auch nach einer Installation mit npm oder WinGet gefunden.
- Nach einer erfolgreichen Anmeldung wechselt ChatLook zu diesem Dienst, falls der andere nicht angemeldet ist.

**Bekannte Grenzen**

- Die Dateien sind nicht signiert, Windows und macOS warnen beim ersten Start. Was dann zu tun ist, steht in `docs/desktop.md`.
- Noch nicht mit echten Konten bei Exchange, Microsoft 365 und Gmail getestet.
