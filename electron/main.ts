import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import tls from 'node:tls';
import { inspect } from 'node:util';
import {
  app, BrowserWindow, dialog, Menu, nativeImage, Notification, safeStorage, session, shell, Tray,
  type BrowserWindowConstructorOptions, type WebContents,
} from 'electron';
import { buildAppMenu, showContextMenu } from './menu.ts';
import { isMailto, parseFlags, PORTABLE_FOLDER, portableDataDir } from './paths.ts';
import { KeyUnreadableError, loadSecretKey, recordedBackend, replaceSecretKey, type LoadedKey } from './secret-key.ts';
import { assetName, programFile, removeOldProgram, replaceProgram, startAfterExit, whyBlocked } from './update.ts';
import { StateStore } from './window-state.ts';

const APP_ID = 'de.sodala.chatlook';
const CLOSE_TIMEOUT = 3_000;
const SMOKE_TIMEOUT = 60_000;
// dist/desktop/main.cjs → dist/web und build/tray (im Paket wie im Quellverzeichnis)
const appRoot = join(import.meta.dirname, '../..');

type RunningServer = Awaited<ReturnType<typeof import('../server/app.ts').startServer>>;

const flags = parseFlags(process.argv.slice(1));
const smoke = flags.smokeTest;
let dataDir = '';
let portable = false;
let state: StateStore;
let server: RunningServer | undefined;
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let pendingMailto = flags.mailto;
let pageReady = false;
let quitting = false;
let startedAt = Date.now();
let restart = false;
const program = programFile({ platform: process.platform, env: process.env, execPath: process.execPath, packaged: app.isPackaged });

// ---------------------------------------------------------------- Fehler

function log(message: string, error?: unknown): void {
  const text = `${new Date().toISOString()} ${message}${error === undefined ? '' : ` ${inspect(error)}`}\n`;
  try {
    process.stderr.write(text);
    if (!dataDir) return;
    const file = join(dataDir, 'desktop.log');
    const large = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (large > 1_000_000) rmSync(file);
    appendFileSync(file, text, { mode: 0o600 });
  } catch {
    // Protokoll ist nur Beiwerk
  }
}

/** Meldet den Fehler und beendet; das zurückgegebene Promise bleibt offen, damit der Aufrufer nicht weiterläuft. */
function fatal(title: string, error: unknown): Promise<never> {
  log(title, error);
  const detail = error instanceof Error ? error.message : String(error);
  if (smoke) finishSmoke({ ok: false, error: `${title}: ${detail}` });
  else dialog.showErrorBox(title, `${detail}\n\nProtokoll: ${dataDir ? join(dataDir, 'desktop.log') : '(keins)'}`);
  app.exit(1);
  return new Promise<never>(() => {});
}

// Ein Netzwerkfehler in einer Hintergrundverbindung soll nicht das ganze Programm beenden.
process.on('uncaughtException', (error) => log('Unerwarteter Fehler:', error));
process.on('unhandledRejection', (error) => log('Unbehandelte Zurückweisung:', error));

// ---------------------------------------------------------------- Vor app.ready

async function prepare(): Promise<void> {
  app.setName('ChatLook');
  app.setAppUserModelId(APP_ID);
  // Erzwingt die Sandbox für alle Renderer. Mit --no-sandbox (siehe scripts/desktop/AppRun) würden sonst Hilfsprozesse abstürzen.
  if (!app.commandLine.hasSwitch('no-sandbox')) app.enableSandbox();
  app.commandLine.appendSwitch('lang', 'de');
  try {
    if (flags.dataDir) dataDir = flags.dataDir;
    else if (smoke) dataDir = mkdtempSync(join(tmpdir(), 'chatlook-test-'));
    else {
      const beside = portableDataDir({ platform: process.platform, env: process.env, execPath: process.execPath, packaged: app.isPackaged });
      portable = beside !== undefined;
      dataDir = beside ?? join(app.getPath('appData'), 'ChatLook');
    }
    if (flags.demo) dataDir = join(dataDir, 'Demo');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    await fatal('ChatLook kann den Datenordner nicht verwenden', error);
  }
  app.setPath('userData', lockDir());
  app.setPath('sessionData', join(dataDir, 'browser'));

  if (process.platform === 'linux') {
    // Denselben Schlüsselbund wie beim Anlegen verwenden, auch wenn ChatLook in einer anderen Desktop-Umgebung startet.
    const backend = recordedBackend(dataDir);
    if (backend && !app.commandLine.hasSwitch('password-store')) app.commandLine.appendSwitch('password-store', backend.replace('_', '-'));
  }
}

/** Ort für Chromiums Einzelinstanz-Sperre. Sie braucht unter Linux Symlinks, die es auf FAT/exFAT-Sticks nicht gibt. */
function lockDir(): string {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (process.platform !== 'linux' || !portable || !runtime) return dataDir;
  const dir = join(runtime, `chatlook-${createHash('sha256').update(dataDir).digest('hex').slice(0, 12)}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return dataDir;
  }
}

/** Zertifikate des Betriebssystems zusätzlich akzeptieren (firmeneigene CA des Exchange-Servers oder Proxys). */
function trustSystemCertificates(): number {
  try {
    const known = new Set(tls.getCACertificates('default'));
    const extra = [...new Set(tls.getCACertificates('system'))].filter((cert) => !known.has(cert));
    if (extra.length) tls.setDefaultCACertificates([...known, ...extra]);
    return extra.length;
  } catch (error) {
    log('Zertifikatsspeicher des Betriebssystems nicht lesbar:', error);
    return 0;
  }
}

// ---------------------------------------------------------------- Schlüssel

async function obtainKey(): Promise<LoadedKey> {
  const options = { dataDir, vault: safeStorage, platform: process.platform, portable };
  for (;;) {
    try {
      return await loadSecretKey(options);
    } catch (error) {
      if (!(error instanceof KeyUnreadableError) || smoke) throw error;
      log('Schlüssel nicht lesbar:', error);
      const { response } = await dialog.showMessageBox({
        type: 'error',
        title: 'ChatLook',
        message: 'Die gespeicherten Zugangsdaten können nicht entschlüsselt werden.',
        detail: `${error.message}\n\n${keyHint()}\n\nEs wurde nichts verändert. Behebe die Ursache und versuche es erneut.`,
        buttons: ['Erneut versuchen', 'Neuen Schlüssel erzeugen …', 'Beenden'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      if (response === 2) {
        app.exit(1);
        await new Promise(() => {});
      }
      if (response === 1) {
        const confirm = await dialog.showMessageBox({
          type: 'warning',
          title: 'ChatLook',
          message: 'Wirklich einen neuen Schlüssel erzeugen?',
          detail: 'Alle gespeicherten Kennwörter und Anmeldungen (E-Mail-Konten, ChatGPT-Anmeldung) werden damit unbrauchbar und müssen neu eingegeben werden. E-Mails und Einstellungen bleiben erhalten. Die alte Schlüsseldatei wird umbenannt, nicht gelöscht.',
          buttons: ['Abbrechen', 'Neuen Schlüssel erzeugen'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (confirm.response === 1) return replaceSecretKey(options);
      }
    }
  }
}

function keyHint(): string {
  if (process.platform === 'win32') return 'Häufige Ursache: Der Datenordner stammt von einem anderen Windows-Konto oder Rechner, oder das Windows-Kennwort wurde von einem Administrator zurückgesetzt.';
  if (process.platform === 'darwin') return 'Häufige Ursache: Der Zugriff auf den Schlüsselbund wurde abgelehnt. Wähle bei der Nachfrage von macOS „Immer erlauben“.';
  return 'Häufige Ursache: Der Schlüsselbund (GNOME-Schlüsselbund oder KWallet) ist gesperrt oder läuft in dieser Sitzung nicht.';
}

// ---------------------------------------------------------------- Server

const portIsFree = (port: number) => new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});

async function launchServer(token: string, secretKey: Buffer): Promise<RunningServer> {
  // Erst hier laden, damit Fehler beim Laden als Dialog erscheinen.
  const { startServer } = await import('../server/app.ts');
  const last = state.value.port;
  const port = last && last > 1023 && last < 65536 && await portIsFree(last) ? last : 0;
  const running = await startServer({
    dataDir, port, host: '127.0.0.1', token, secretKey, demo: flags.demo,
    webDir: join(appRoot, 'dist/web'),
    openExternal,
    updates: {
      auto: app.isPackaged && !smoke,
      api: flags.smokeUpdate,
      installer: {
        asset: assetName(process.platform, process.arch),
        blocked: () => whyBlocked(program, process.platform),
        install: async (file) => {
          await replaceProgram(program!, file, process.platform);
          log('Update eingesetzt, Neustart');
          restart = true;
          setTimeout(() => void quit(), 500); // die Oberfläche bekommt vorher noch ihre Antwort
        },
      },
    },
  });
  state.update({ port: running.port });
  return running;
}

// ---------------------------------------------------------------- Adressen und Fenster

const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return 'null';
  }
};
const isOwn = (url: string) => server !== undefined && originOf(url) === originOf(server.url);

function openExternal(url: string): void {
  let protocol = '';
  try {
    ({ protocol } = new URL(url));
  } catch {
    return;
  }
  if (protocol === 'mailto:') compose(url);
  else if (protocol === 'http:' || protocol === 'https:') shell.openExternal(url).catch((error) => log('Browser nicht geöffnet:', error));
}

const icon = () => (process.platform === 'linux' ? nativeImage.createFromPath(join(appRoot, 'build/icons/256x256.png')) : undefined);

const windowOptions = (): BrowserWindowConstructorOptions => ({
  title: 'ChatLook',
  icon: icon(),
  minWidth: 480,
  minHeight: 400,
  autoHideMenuBar: true,
  webPreferences: {
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    spellcheck: true,
    // Benachrichtigungen kommen aus der Seite und müssen auch bei verborgenem Fenster pünktlich sein.
    backgroundThrottling: false,
  },
});

/** Gilt für jedes Fenster: Navigation nur innerhalb des eigenen Servers, alles andere geht an den Browser. */
function guard(contents: WebContents): void {
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) {
      if (isOwn(event.url)) return;
      event.preventDefault();
      openExternal(event.url);
    } else if (!isOwn(event.url) && !/^(about:(blank|srcdoc)|blob:|data:)/i.test(event.url)) {
      // In Mail-Rahmen öffnen Links über target=_blank; alles andere (z. B. meta refresh) wird verworfen.
      event.preventDefault();
    }
  });
  contents.on('will-redirect', (event) => {
    if (!isOwn(event.url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (isOwn(url) || url === 'about:blank' || (url.startsWith('blob:') && isOwn(url.slice(5)))) {
      // Erst zeigen, wenn Inhalt da ist: Führt die Adresse zu einem Download, bliebe sonst ein leeres Fenster stehen.
      return { action: 'allow', overrideBrowserWindowOptions: { ...windowOptions(), width: 960, height: 760, show: url === 'about:blank' } };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (child) => {
    child.once('ready-to-show', () => child.show());
  });
  contents.on('context-menu', (_event, params) => {
    const owner = BrowserWindow.fromWebContents(contents);
    if (owner) showContextMenu(owner, contents, params, openExternal);
  });
}

function configureSession(): void {
  const current = session.defaultSession;
  // clipboard-sanitized-write: „Kopieren“-Schaltflächen der Oberfläche; Lesen der Zwischenablage bleibt gesperrt.
  const allowed = (permission: string, origin: string, mainFrame: boolean) =>
    mainFrame && isOwn(origin) && (permission === 'notifications' || permission === 'clipboard-sanitized-write');
  current.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(allowed(permission, details.requestingUrl, details.isMainFrame)));
  current.setPermissionCheckHandler((_contents, permission, origin, details) =>
    allowed(permission, origin, details.isMainFrame));
  current.setDevicePermissionHandler(() => false);
  current.on('will-download', (_event, item, contents) => {
    item.setSaveDialogOptions({
      title: 'Speichern unter',
      defaultPath: join(app.getPath('downloads'), basename(item.getFilename())),
    });
    // Ein nur für den Download geöffnetes, leeres Fenster wieder schließen.
    const popup = BrowserWindow.fromWebContents(contents);
    if (popup && popup !== window && !contents.getURL()) item.once('done', () => popup.isDestroyed() || popup.close());
  });
  if (process.platform !== 'darwin' && !smoke) current.setSpellCheckerLanguages(['de-DE', 'en-US']);
}

function createWindow(token: string): BrowserWindow {
  const created = new BrowserWindow({ ...windowOptions(), ...state.initialBounds(), show: false, backgroundColor: '#ffffff' });
  state.track(created);
  // An die Taskleiste angeheftet startet Windows sonst den entpackten Ordner, den das nächste Update entfernt.
  if (process.platform === 'win32' && program) created.setAppDetails({ appId: APP_ID, relaunchCommand: `"${program}"`, relaunchDisplayName: 'ChatLook', appIconPath: program, appIconIndex: 0 });
  if (state.value.maximized && !smoke) created.maximize();
  created.once('ready-to-show', () => {
    if (!flags.hidden || !tray) created.show();
  });
  created.webContents.on('did-finish-load', () => {
    pageReady = true;
    if (pendingMailto) compose(pendingMailto);
    if (program) removeOldProgram(program, process.platform).catch((error) => log('Vorige Fassung nicht entfernt:', error));
  });
  created.webContents.on('render-process-gone', (_event, details) => {
    log(`Oberfläche abgestürzt: ${details.reason} (${details.exitCode})`);
    pageReady = false;
    if (!quitting && !smoke && details.reason !== 'clean-exit') created.webContents.reload();
  });
  created.on('close', (event) => {
    if (quitting || smoke) return;
    if (!state.value.closeToTray) {
      if (process.platform !== 'darwin') void quit();
      return;
    }
    event.preventDefault();
    void hideToBackground(created);
  });
  created.on('closed', () => {
    if (window === created) window = undefined;
    pageReady = false;
  });
  const url = new URL(server!.url);
  url.searchParams.set('token', token);
  created.loadURL(url.href).catch((error: Error) => {
    const message = error.message.replaceAll(token, '…');
    if (smoke) finishSmoke({ ok: false, error: `Laden fehlgeschlagen: ${message}` });
    log(`Oberfläche nicht geladen: ${message}`);
  });
  return created;
}

function showWindow(): void {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** Ohne sichtbares Symbol im Infobereich (GNOME ohne Erweiterung) wäre ein verborgenes Fenster unauffindbar. */
async function hideToBackground(target: BrowserWindow): Promise<void> {
  if (process.platform === 'linux' && !await trayVisibleOnLinux()) target.minimize();
  else target.hide();
  if (state.value.trayHintShown || !Notification.isSupported()) return;
  state.update({ trayHintShown: true });
  new Notification({
    title: 'ChatLook läuft im Hintergrund weiter',
    body: 'Neue E-Mails werden weiter abgerufen und Antwortentwürfe vorbereitet. Zum Beenden „ChatLook beenden“ wählen.',
    icon: icon(),
  }).show();
}

const trayVisibleOnLinux = () => new Promise<boolean>((resolve) => {
  if (!tray) return resolve(false);
  execFile('gdbus', ['call', '--session', '--dest', 'org.kde.StatusNotifierWatcher', '--object-path', '/StatusNotifierWatcher',
    '--method', 'org.freedesktop.DBus.Properties.Get', 'org.kde.StatusNotifierWatcher', 'IsStatusNotifierHostRegistered'],
  { timeout: 1_000 }, (error, stdout) => resolve(!error && stdout.includes('true')));
});

function compose(mailto?: string): void {
  if (mailto !== undefined && !isMailto(mailto)) return;
  if (!window || !pageReady) {
    pendingMailto = mailto ?? 'mailto:';
    return;
  }
  pendingMailto = undefined;
  const hash = JSON.stringify(`#compose?mailto=${encodeURIComponent(mailto ?? 'mailto:')}`);
  // Zweimal derselbe Link soll auch zweimal ein Fenster öffnen.
  window.webContents.executeJavaScript(
    `if (location.hash === ${hash}) dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = ${hash}; undefined`,
  ).catch((error) => log('mailto nicht übergeben:', error));
  showWindow();
}

function createTray(): void {
  const mac = process.platform === 'darwin';
  try {
    const image = nativeImage.createFromPath(join(appRoot, 'build/tray', mac ? 'trayTemplate.png' : 'tray.png'));
    if (mac) image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setToolTip('ChatLook');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'ChatLook öffnen', click: showWindow },
      { label: 'Neue E-Mail', click: () => compose() },
      { type: 'separator' },
      { label: 'ChatLook beenden', click: () => void quit() },
    ]));
    if (!mac) tray.on('click', showWindow);
  } catch (error) {
    log('Symbol im Infobereich nicht verfügbar:', error);
  }
}

function checkForUpdates(): void {
  void server?.updater.check();
  window?.webContents.executeJavaScript("location.hash = '#/einstellungen/allgemein'; undefined").catch((error) => log('Seite nicht geöffnet:', error));
  showWindow();
}

function about(): void {
  const sandboxed = !app.commandLine.hasSwitch('no-sandbox');
  void dialog.showMessageBox({
    type: 'info',
    title: 'Über ChatLook',
    message: `ChatLook ${app.getVersion()}`,
    detail: [
      'Copyright © 2026 sodalaCode. Freie Software unter der GNU AGPL, Version 3, ohne jede Gewährleistung.',
      `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node.js ${process.versions.node}`,
      `Datenordner: ${dataDir}${portable ? ' (portabler Modus)' : ''}`,
      `Chromium-Sandbox: ${sandboxed ? 'aktiv' : 'auf diesem System nicht verfügbar (siehe docs/desktop.md)'}`,
    ].join('\n'),
    buttons: ['OK'],
  });
}

// ---------------------------------------------------------------- Beenden

let closing: Promise<void> | undefined;

function closeServer(): Promise<void> {
  closing ??= Promise.race([
    server ? server.close().catch((error) => log('Server nicht sauber beendet:', error)) : Promise.resolve(),
    new Promise<void>((resolve) => { setTimeout(resolve, CLOSE_TIMEOUT); }),
  ]);
  return closing;
}

async function quit(code = 0): Promise<void> {
  if (quitting) return;
  quitting = true;
  for (const open of BrowserWindow.getAllWindows()) {
    if (open === window && !open.isDestroyed() && !smoke) state.update({ bounds: open.getNormalBounds(), maximized: open.isMaximized() });
    open.hide();
  }
  await closeServer();
  tray?.destroy();
  if (restart && program) {
    app.releaseSingleInstanceLock();
    startAfterExit(program, process.argv.slice(1).filter((arg) => /^--(demo$|(data-dir|smoke-test)=)/.test(arg)), process.platform);
  } else if (smoke && !flags.dataDir) {
    // Nur das selbst angelegte temporäre Verzeichnis; Chromium hält unter Windows evtl. noch Dateien offen.
    try {
      rmSync(flags.demo ? join(dataDir, '..') : dataDir, { recursive: true, force: true });
    } catch {
      // bleibt im Temp-Ordner liegen
    }
  }
  app.exit(code);
}

// ---------------------------------------------------------------- Selbsttest

let smokeDone = false;

function finishSmoke(result: Record<string, unknown> & { ok: boolean }): void {
  if (smokeDone) return;
  smokeDone = true;
  const line = JSON.stringify(result);
  try {
    // Unter Windows kommt die Ausgabe nicht durch den Starter hindurch, daher zusätzlich als Datei.
    writeFileSync(`${smoke}.json`, `${line}\n`);
    process.stdout.write(`${line}\n`);
  } catch (error) {
    log('Ergebnisdatei nicht geschrieben:', error);
  }
  void quit(result.ok ? 0 : 1);
}

function watchSmoke(target: BrowserWindow, facts: Record<string, unknown>): void {
  const consoleErrors: string[] = [];
  let status = 0;
  const capture = { attempts: 0, lastError: '' };
  const timer = setTimeout(() => finishSmoke({
    ok: false, error: `Zeitüberschreitung nach ${SMOKE_TIMEOUT / 1000} s`, windowVisible: !target.isDestroyed() && target.isVisible(), capture, consoleErrors, ...facts,
  }), SMOKE_TIMEOUT);
  target.webContents.on('console-message', (event) => {
    if (event.level === 'error') consoleErrors.push(event.message.slice(0, 500));
  });
  target.webContents.on('did-navigate', (_event, _url, code) => { status = code; });
  target.webContents.on('render-process-gone', (_event, details) => finishSmoke({ ok: false, error: `Oberfläche abgestürzt: ${details.reason}`, consoleErrors, ...facts }));
  target.webContents.once('did-finish-load', () => void (async () => {
    // Warten, bis die Oberfläche gezeichnet hat und zur Ruhe gekommen ist.
    let text = '';
    for (let previous = -1, calm = 0; calm < 4; previous = text.length) {
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      text = await target.webContents.executeJavaScript('document.body.innerText') as string;
      calm = text.length > 0 && text.length === previous ? calm + 1 : 0;
      if (smokeDone) return;
    }
    // Text ist schon vor dem ersten gezeichneten Bild da. Bis dahin und während der Grafikprozess neu startet, scheitert die
    // Aufnahme („UnknownVizError“). Erscheint das Fenster nie, greift die Zeitüberschreitung.
    let image: Electron.NativeImage | undefined;
    while (!image && !smokeDone) {
      if (target.isVisible()) {
        capture.attempts += 1;
        const shot = await target.webContents.capturePage().catch((error: Error) => { capture.lastError = error.message; });
        if (shot && !shot.isEmpty()) image = shot;
      }
      if (!image) await new Promise((resolve) => { setTimeout(resolve, 250); });
    }
    if (!image) return;
    const { width, height } = image.getSize();
    writeFileSync(smoke!, image.toPNG());
    clearTimeout(timer);
    if (flags.smokeUpdate) {
      const { updater } = server!;
      await updater.check();
      await updater.download();
      await updater.install(); // beendet dieses Programm und startet die neue Datei
      if (!restart) finishSmoke({ ok: false, error: 'Update nicht eingesetzt', update: updater.status(), ...facts });
      return;
    }
    finishSmoke({
      ok: status === 200 && width > 0, status, title: target.getTitle(), textLength: text.length, screenshot: smoke, width, height,
      capture, consoleErrors, startMs: Date.now() - startedAt, ...facts,
    });
  })().catch((error) => finishSmoke({ ok: false, error: String(error), consoleErrors, ...facts })));
}

async function smokeFacts(key: LoadedKey, extraCertificates: number): Promise<Record<string, unknown>> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
  const { v: sqlite } = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
  db.close();
  return {
    version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, sqlite, fts5: true,
    program, platform: process.platform, arch: process.arch, uid: process.getuid?.(), packaged: app.isPackaged, demo: flags.demo,
    sandbox: !app.commandLine.hasSwitch('no-sandbox'), keyStorage: key.storage, keyCreated: key.created, extraCertificates,
  };
}

// ---------------------------------------------------------------- Ablauf

async function main(): Promise<void> {
  startedAt = Date.now();
  await prepare();
  if (!app.requestSingleInstanceLock()) {
    // Die laufende Instanz bekommt unsere Argumente (auch mailto:) und zeigt ihr Fenster.
    app.exit(0);
    return;
  }
  app.on('second-instance', (_event, argv) => {
    const { mailto } = parseFlags(argv);
    if (mailto) compose(mailto);
    else showWindow();
  });
  app.on('open-url', (event, url) => {
    event.preventDefault();
    compose(url);
  });
  app.on('activate', showWindow);
  app.on('web-contents-created', (_event, contents) => guard(contents));
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') void quit();
  });
  app.on('before-quit', (event) => {
    event.preventDefault();
    void quit();
  });

  await app.whenReady();
  state = new StateStore(dataDir);
  Menu.setApplicationMenu(buildAppMenu({
    compose: () => compose(),
    openDataDir: () => void shell.openPath(dataDir),
    about,
    checkForUpdates,
    quit: () => void quit(),
    closeToTray: () => state.value.closeToTray,
    setCloseToTray: (closeToTray) => state.update({ closeToTray }),
  }));

  const extraCertificates = trustSystemCertificates();
  const key = await obtainKey().catch((error) => fatal('ChatLook kann seinen Schlüssel nicht verwenden', error));
  if (key.storage === 'file' && key.created) {
    log(portable
      ? `Portabler Modus: Der Schlüssel liegt ungeschützt in „${PORTABLE_FOLDER}“.`
      : 'Kein Schlüsselbund gefunden: Der Schlüssel liegt in einer nur für diesen Benutzer lesbaren Datei.');
  }
  const token = randomBytes(32).toString('base64url');
  server = await launchServer(token, key.key).catch((error) => fatal('ChatLook konnte nicht gestartet werden', error));
  if (quitting) return;
  configureSession();
  if (!smoke) createTray();
  window = createWindow(token);
  if (smoke) watchSmoke(window, await smokeFacts(key, extraCertificates));
}

void main().catch((error) => fatal('ChatLook konnte nicht gestartet werden', error));
