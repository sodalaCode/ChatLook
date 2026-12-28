# ChatLook as a desktop program

There is a single file for each system. It runs without installation and without administrator or root rights.

| System | File | Requirement |
| --- | --- | --- |
| Windows (Intel/AMD) | `ChatLook-<version>-windows-x64.exe` | Windows 10 or later |
| Windows (ARM) | `ChatLook-<version>-windows-arm64.exe` | Windows 11 on ARM |
| macOS (Apple silicon) | `ChatLook-<version>-macos-arm64.zip` | macOS 13 or later |
| macOS (Intel) | `ChatLook-<version>-macos-x64.zip` | macOS 13 or later |
| Linux (Intel/AMD) | `ChatLook-<version>-linux-x86_64.AppImage` | graphical desktop, `fusermount3` or `fusermount` |
| Linux (ARM64) | `ChatLook-<version>-linux-arm64.AppImage` | as above |

## Start

### Windows

Double-click the `.exe`. At the first start of a version it unpacks itself within a few seconds to `%LOCALAPPDATA%\ChatLook\Program`; after that it starts at once. There is no entry under “Installed apps”.

**Warning at the first start (as long as the file is not signed):**

1. After the download, Edge may say that the file is not commonly downloaded: next to the entry choose **…** → **Keep** → **Show more** → **Keep anyway**.
2. At the start, “Windows protected your PC” appears: click **More info**, then **Run anyway**.

Or before the first start: right-click the file → **Properties** → tick **Unblock** at the bottom → **OK**.

Two blocks cannot be bypassed this way: *Smart App Control* in Windows 11 blocks unsigned programs without exception, and company policies (AppLocker, WDAC) can forbid programs in user folders. Only a signed version or an approval by the IT department helps here.

### macOS

Double-click the `.zip` and use Finder to drag `ChatLook.app` to the place you want, for example to `Applications` in your own home folder. Then double-click it.

**Warning at the first start (as long as the app is not notarized by Apple):**

*macOS 15 and later:*

1. Open ChatLook once. The message “ChatLook Not Opened” appears. Click **Done**, not “Move to Trash”.
2. Open **System Settings** → **Privacy & Security** and scroll down to the section **Security**.
3. Next to the note about ChatLook click **Open Anyway**, confirm once more and enter the password. The button is only visible for about an hour after the attempt to start.

*macOS 13 and 14:* right-click ChatLook → **Open** → **Open**.

If macOS asks for an administrator password that you do not have, it works without one in the terminal:

```sh
xattr -dr com.apple.quarantine ~/Applications/ChatLook.app
```

**Keychain:** ChatLook stores its key in the keychain. Because the app has no permanent identity without a developer certificate, macOS asks after every update whether ChatLook may access “ChatLook Safe Storage”. Choose **Always Allow**. If you deny it, an error message with “Try again” appears; nothing is lost.

### Linux

Browsers remove the permission to execute when downloading. So do this once:

- GNOME: right-click → **Properties** → turn on **Executable as Program**
- KDE: right-click → **Properties** → **Permissions** → **Is executable**
- Terminal: `chmod +x ChatLook-*.AppImage`

Then double-click it. `libfuse2` is not needed. Without FUSE (for example in a container), `APPIMAGE_EXTRACT_AND_RUN=1 ./ChatLook-….AppImage` helps.

Without the “AppIndicator” extension GNOME shows no tray icons. ChatLook notices this and minimizes the window when it is closed instead of hiding it.

## Language

ChatLook speaks 30 languages (see the [README](../README.md#languages)). It starts in the language of the system; if it does not have that language, it starts in English. You can choose the language on the welcome screen or later under **Settings → General**. The change takes effect at once; a few texts of the built-in browser, such as date fields, follow at the next start. For Hausa and Nigerian Pidgin the built-in browser uses English, for Javanese Indonesian and for Western Punjabi Urdu. The messages that the Windows launcher shows while unpacking are in English or German.

## In the background

When you close the window, ChatLook keeps running in the notification area (macOS: in the Dock) so that new mail is fetched and reply drafts are prepared. To quit, use the icon → **Quit ChatLook**, Ctrl+Q or Cmd+Q. You can turn this off in the menu **File** → **Keep running in the notification area when closed** (on Windows and Linux, the button next to the logo or Alt opens the menu; on the Mac the item is in the menu **ChatLook**).

ChatLook accepts `mailto:` links but does not make itself the default program. On the Mac you choose it in the settings of Apple Mail, on Linux in the default applications (for this the AppImage must be integrated into the menu, for example with “Gear Lever”). On Windows this is not possible without an installation; `ChatLook.exe "mailto:…"` works.

At the first start on Windows and Linux, Chromium downloads the dictionaries for the spell checker (the language of ChatLook, the languages of the system and English) from a Google server. No content is transmitted; if the server is blocked, only the spell check is missing.

## Updates

Once a day ChatLook asks GitHub for the latest release and shows a note if there is one. Only the request itself is transmitted. The update is downloaded only after a click on **Download update** under **Settings → General**, and installed only with **Restart and update**. The daily check can be turned off there; you can also check by hand with the menu item **Check for Updates…**.

- ChatLook checks the size and the SHA-256 checksum that GitHub states for the file and then replaces its own program file. Administrator rights are not needed. The checksum protects against damaged downloads, not against a hijacked GitHub account; only a signature helps against that.
- The file name stays the same so that shortcuts keep working. If you do not want the version number in the name, call the file `ChatLook.exe`, for example.
- The previous version stays next to it as `….chatlook-old` until the new one has started once. If the new one does not start, remove this ending and keep using the old one. This only works as long as the new version has not yet converted the database, see the release notes; an older ChatLook refuses to open a newer database and changes nothing in it.
- If the folder is write-protected, a link leads to the download on GitHub.
- As long as the repository is private, GitHub shows the releases only with an access key: on GitHub, under **Settings → Developer settings → Fine-grained tokens**, create a key only for this repository with **Contents: Read-only** and enter it in ChatLook. It is stored encrypted.

## Where is the data?

| System | Folder |
| --- | --- |
| Windows | `%APPDATA%\ChatLook` |
| macOS | `~/Library/Application Support/ChatLook` |
| Linux | `~/.config/ChatLook` |

The folder contains the database (`chatlook.db`), the key for passwords and sign-ins (`schluessel.json`), window settings (`window.json`), an error log (`desktop.log`) and the browser storage (`browser`). **File → Open data folder** takes you straight there. For a backup, quit ChatLook and copy the whole folder.

The key in `schluessel.json` is encrypted with the keychain of the system: DPAPI on Windows, the keychain on the Mac, GNOME Keyring or KWallet on Linux. A backup can therefore only be restored completely with the same user account. If there is no keyring on Linux, the key is stored unencrypted in the file, which only your own user may read. If ChatLook cannot read an existing key, it says so and creates a new one only at your explicit request.

**Update by hand:** quit ChatLook and start the new file. The data is kept; the Windows launcher removes older unpacked versions itself.

**Remove:** quit ChatLook, delete the file and the data folder, on Windows also `%LOCALAPPDATA%\ChatLook`. For the name and icon of the notifications the Windows launcher also creates the registry key `HKCU\Software\Classes\AppUserModelId\de.sodala.chatlook`.

## Portable mode (USB stick)

Create a folder named **`ChatLook-Data`** next to the program file. ChatLook then stores everything there, on Windows also the unpacked program files. A folder named `ChatLook-Daten` from version 0.1.3 or older is still used.

- The key is then stored **unencrypted** in this folder, otherwise it could not be read on the next computer. Whoever has the folder has access to the mailboxes. So the stick should be encrypted (BitLocker To Go, VeraCrypt, LUKS).
- On the Mac, `ChatLook.app` must have been moved with Finder first. macOS runs apps started directly from “Downloads” from another place, and then the folder is not found.

## Sandbox on Linux

Chromium uses a sandbox to separate the display of web pages and mail from the rest of the system. It needs *unprivileged user namespaces*. Ubuntu 24.04 and later blocks these through AppArmor for unknown programs, and without root an AppImage can set up neither an AppArmor profile nor a setuid helper.

ChatLook therefore always starts **with** the sandbox first. Only if Chromium reports that none is usable does it start a second time with `--no-sandbox`. **Help → About ChatLook** shows which case applies (Alt opens the menu).

Without the sandbox: ChatLook cleans mail HTML on the local server and runs no scripts in it. These layers of protection remain. But the last one is missing: a security hole in Chromium itself could then be exploited with the rights of the signed-in user. If you have root rights once, you should allow the sandbox:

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

## Build it yourself

You need Node.js 22.18 or later.

```sh
npm ci
npm run desktop:dev      # build and start directly
npm run dist:linux       # AppImage for x64 and ARM64
npm run dist:win         # .exe for x64 and ARM64, also on Linux and without Wine
npm run dist:mac         # .zip for both Mac architectures, also on Linux
node scripts/desktop/smoke.mjs --demo    # start and check the packaged app of this system
node scripts/desktop/update-test.mjs     # update of the packaged app against a mock GitHub
node --test scripts/desktop/shell.test.ts
```

The results are in `dist/release`. `node scripts/desktop/icons.mjs` creates the icons again from `build/icon.svg` (needs Playwright).

| Switch | Effect |
| --- | --- |
| `--demo` | sample data in a separate data folder |
| `--hidden` | start only in the notification area |
| `--data-dir=<folder>` | another data folder |
| `--smoke-test=<file.png>` | start, write a screenshot and `<file.png>.json`, quit; exit code 0 or 1 |

Structure:

- `scripts/desktop/build.mjs` bundles the main process and the server into `dist/desktop/main.cjs`; the package contains neither `node_modules` nor TypeScript.
- `scripts/desktop/portable.nsi` is the Windows launcher. The `portable` target of electron-builder is deliberately not used: it deletes and unpacks the same folder at every start, even if ChatLook is still running from there.
- `scripts/desktop/AppRun` is the start script in the AppImage with the sandbox detection.
- `scripts/desktop/after-pack.mjs` sets the Electron fuses and the ad-hoc signature for macOS. On Linux it downloads `rcodesign` for this and verifies its checksum.

## Signing

On Windows and macOS a double-click without any warning is only possible with certificates. The workflow `.github/workflows/desktop.yml` uses them as soon as these secrets are stored in the repository; without them it builds unsigned (macOS: signed ad hoc).

| Secret | Content |
| --- | --- |
| `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` | “Developer ID Application” certificate as a base64-encoded `.p12` and its password |
| `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | App Store Connect key for notarization by Apple |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Windows certificate as a base64-encoded `.pfx` and its password |

Since 2023, public Windows certificates are only available on hardware or as a cloud service. For Azure Artifact Signing (formerly Trusted Signing), put `win.azureSignOptions` into `electron-builder.yml` instead.

## Publish

1. Increase the version with `npm version <new> --no-git-tag-version` and adapt `docs/release.md`.
2. On GitHub, under **Actions → Desktop → Run workflow**, tick “Create a release draft …”. GitHub builds all versions, starts them on Windows, macOS and Linux and only if that succeeds creates a draft with all files and checksums.
3. Open the draft under **Releases** and publish it. This creates the tag, and ChatLook offers the new version as an update. It does not offer drafts and pre-releases.
