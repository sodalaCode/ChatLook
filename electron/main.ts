import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import tls from 'node:tls';
import { inspect } from 'node:util';
import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, safeStorage, session, shell, Tray,
  type BrowserWindowConstructorOptions, type WebContents,
} from 'electron';
import pkg from '../package.json' with { type: 'json' };
import { msg, onLanguageChange, region, setLanguage, t } from '../shared/i18n.ts';
import { FRAME, frameOptions } from './frame.ts';
import { chromiumLocale, spellCheckerLanguages } from './language.ts';
import { buildAppMenu, showContextMenu } from './menu.ts';
import { isMailto, parseFlags, portableDataDir } from './paths.ts';
import { KeyUnreadableError, loadSecretKey, recordedBackend, replaceSecretKey, type LoadedKey } from './secret-key.ts';
import { assetName, programFile, removeOldProgram, replaceProgram, startAfterExit, whyBlocked } from './update.ts';
import { StateStore } from './window-state.ts';

const APP_ID = 'de.sodala.chatlook';
const CLOSE_TIMEOUT = 3_000;
const SMOKE_TIMEOUT = 60_000;
// dist/desktop/main.cjs → dist/web and build/tray (in the package as in the source folder)
const appRoot = join(import.meta.dirname, '../..');

type RunningServer = Awaited<ReturnType<typeof import('../server/app.ts').startServer>>;

const flags = parseFlags(process.argv.slice(1));
const smoke = flags.smokeTest;
let dataDir = '';
let portable = false;
let state: StateStore;
/** Best first. */
let systemLanguages: string[] = [];
let server: RunningServer | undefined;
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let pendingMailto = flags.mailto;
let pageReady = false;
let quitting = false;
let startedAt = Date.now();
let restart = false;
const program = programFile({ platform: process.platform, env: process.env, execPath: process.execPath, packaged: app.isPackaged });

// ---------------------------------------------------------------- Errors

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
    // the log is only an extra
  }
}

/** Reports the error and exits; the returned promise stays open so that the caller does not continue. `title` is marked with msg(). */
function fatal(title: string, error: unknown): Promise<never> {
  log(title, error);
  const detail = error instanceof Error ? error.message : String(error);
  if (smoke) finishSmoke({ ok: false, error: `${title}: ${detail}` });
  else dialog.showErrorBox(t(title), `${detail}\n\n${dataDir ? t('Log: {file}', { file: join(dataDir, 'desktop.log') }) : t('Log: (none)')}`);
  app.exit(1);
  return new Promise<never>(() => {});
}

// A network error in a background connection must not end the whole program.
process.on('uncaughtException', (error) => log('Unexpected error:', error));
process.on('unhandledRejection', (error) => log('Unhandled rejection:', error));

// ---------------------------------------------------------------- Before app.ready

async function prepare(): Promise<void> {
  app.setName('ChatLook');
  app.setAppUserModelId(APP_ID);
  // Forces the sandbox for all renderers. With --no-sandbox (see scripts/desktop/AppRun) helper processes would crash otherwise.
  if (!app.commandLine.hasSwitch('no-sandbox')) app.enableSandbox();
  readSystemLanguages();
  await setLanguage('system', systemLanguages);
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
    await fatal(msg('ChatLook cannot use its data folder'), error);
  }
  state = new StateStore(dataDir);
  await setLanguage(state.value.language, systemLanguages);
  app.setPath('userData', lockDir());
  app.setPath('sessionData', join(dataDir, 'browser'));

  // Without a known language Chromium is left to find its own.
  if (state.value.language !== 'system' || systemLanguages.length) useInChromium(chromiumLocale());

  if (process.platform === 'linux') {
    // Use the same keyring as at creation, even if ChatLook starts in another desktop environment.
    const backend = recordedBackend(dataDir);
    if (backend && !app.commandLine.hasSwitch('password-store')) app.commandLine.appendSwitch('password-store', backend.replace('_', '-'));
  }
}

/** Unlike app.getLocale() this works before app.ready. */
function readSystemLanguages(): void {
  try {
    systemLanguages = app.getPreferredSystemLanguages();
  } catch (error) {
    log('System languages not available:', error);
  }
}

/** For Chromium's own texts and date fields. Only possible before app.ready, so a change takes effect there at the next start. */
function useInChromium(lang: string): void {
  app.commandLine.appendSwitch('lang', lang);
  if (process.platform !== 'linux' || !process.env.LANGUAGE) return;
  // On Linux this variable would win over the switch.
  const before = process.env.LANGUAGE;
  process.env.LANGUAGE = lang;
  app.once('ready', () => { process.env.LANGUAGE = before; });
}

/** Place for Chromium's single-instance lock. On Linux it needs symlinks, which FAT/exFAT sticks do not have. */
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

/** Also accept the certificates of the operating system (a company's own CA for the Exchange server or proxy). */
function trustSystemCertificates(): number {
  try {
    const known = new Set(tls.getCACertificates('default'));
    const extra = [...new Set(tls.getCACertificates('system'))].filter((cert) => !known.has(cert));
    if (extra.length) tls.setDefaultCACertificates([...known, ...extra]);
    return extra.length;
  } catch (error) {
    log('Certificate store of the operating system not readable:', error);
    return 0;
  }
}

// ---------------------------------------------------------------- Key

async function obtainKey(): Promise<LoadedKey> {
  const options = { dataDir, vault: safeStorage, platform: process.platform, portable };
  for (;;) {
    try {
      return await loadSecretKey(options);
    } catch (error) {
      if (!(error instanceof KeyUnreadableError) || smoke) throw error;
      log('Key not readable:', error);
      const { response } = await dialog.showMessageBox({
        type: 'error',
        title: 'ChatLook',
        message: t('The saved credentials cannot be decrypted.'),
        detail: `${error.message}\n\n${keyHint()}\n\n${t('Nothing was changed. Fix the cause and try again.')}`,
        buttons: [t('Try again'), t('Create new key…'), t('Quit')],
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
          message: t('Really create a new key?'),
          detail: t('All saved passwords and sign-ins (email accounts, ChatGPT sign-in) become unusable and must be entered again. Emails and settings are kept. The old key file is renamed, not deleted.'),
          buttons: [t('Cancel'), t('Create new key')],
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
  if (process.platform === 'win32') return t('Common cause: the data folder comes from another Windows account or computer, or an administrator reset the Windows password.');
  if (process.platform === 'darwin') return t('Common cause: access to the keychain was denied. Choose “Always Allow” when macOS asks.');
  return t('Common cause: the keyring (GNOME Keyring or KWallet) is locked or not running in this session.');
}

// ---------------------------------------------------------------- Server

const portIsFree = (port: number) => new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});

async function launchServer(token: string, secretKey: Buffer): Promise<RunningServer> {
  // Load only here so that errors while loading appear as a dialog.
  const { startServer } = await import('../server/app.ts');
  const last = state.value.port;
  const port = last && last > 1023 && last < 65536 && await portIsFree(last) ? last : 0;
  const running = await startServer({
    dataDir, port, host: '127.0.0.1', token, secretKey, demo: flags.demo,
    webDir: join(appRoot, 'dist/web'),
    openExternal,
    languages: systemLanguages,
    onLanguage: (wanted) => { if (wanted !== state.value.language) state.update({ language: wanted }); },
    onTheme: (wanted, accent) => {
      if (wanted !== state.value.theme || accent !== state.value.accent) state.update({ theme: wanted, accent });
      nativeTheme.themeSource = wanted;
      paintFrame();
    },
    updates: {
      auto: app.isPackaged && !smoke,
      api: flags.smokeUpdate,
      installer: {
        asset: assetName(process.platform, process.arch),
        blocked: () => whyBlocked(program, process.platform),
        install: async (file) => {
          await replaceProgram(program!, file, process.platform);
          log('Update installed, restarting');
          restart = true;
          setTimeout(() => void quit(), 500); // the UI gets its answer first
        },
      },
    },
  });
  state.update({ port: running.port });
  return running;
}

// ---------------------------------------------------------------- Addresses and windows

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
  else if (protocol === 'http:' || protocol === 'https:') shell.openExternal(url).catch((error) => log('Browser not opened:', error));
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
    // Notifications come from the page and must be on time even when the window is hidden.
    backgroundThrottling: false,
  },
});

/** Windows in which the UI draws the title bar itself, next to the main one: messages, read or written. Pictures and files keep the bar of the system. */
const framed = new Set<BrowserWindow>();
const asked = (features: string, what: string) => Math.min(Number(new RegExp(`\\b${what}=(\\d{3,4})\\b`).exec(features)?.[1] ?? 0), 2000);
const drawsBar = (url: string) => isOwn(url) && /^#\/(message|compose)\//.test(new URL(url).hash);

/** Applies to every window: navigation only within the own server, everything else goes to the browser. */
function guard(contents: WebContents): void {
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) {
      if (isOwn(event.url)) return;
      event.preventDefault();
      openExternal(event.url);
    } else if (!isOwn(event.url) && !/^(about:(blank|srcdoc)|blob:|data:)/i.test(event.url)) {
      // In mail frames links open through target=_blank; everything else (e.g. meta refresh) is dropped.
      event.preventDefault();
    }
  });
  contents.on('will-redirect', (event) => {
    if (!isOwn(event.url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url, features }) => {
    if (isOwn(url) || url === 'about:blank' || (url.startsWith('blob:') && isOwn(url.slice(5)))) {
      // Show only once there is content: if the address leads to a download, an empty window would remain otherwise.
      return { action: 'allow', overrideBrowserWindowOptions: { ...windowOptions(), ...(drawsBar(url) && frameOptions(process.platform, nativeTheme.shouldUseDarkColors, state.value.accent)), width: asked(features, 'width') || 960, height: asked(features, 'height') || 760, show: url === 'about:blank' } };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (child, { url }) => {
    if (drawsBar(url)) { framed.add(child); child.once('closed', () => framed.delete(child)); }
    child.once('ready-to-show', () => child.show());
  });
  // Ctrl and the mouse wheel, as in every browser; the size stays after a restart.
  // One notch may be reported twice, and a touchpad reports far more than anyone means.
  let zoomed = 0;
  contents.on('zoom-changed', (_event, direction) => {
    if (Date.now() - zoomed < 40) return;
    zoomed = Date.now();
    contents.setZoomLevel(Math.min(4, Math.max(-3, contents.getZoomLevel() + (direction === 'in' ? 0.5 : -0.5))));
  });
  contents.on('context-menu', (_event, params) => {
    const owner = BrowserWindow.fromWebContents(contents);
    if (owner) showContextMenu(owner, contents, params, openExternal);
  });
}

function configureSession(): void {
  const current = session.defaultSession;
  // clipboard-sanitized-write: “Copy” buttons of the UI; reading the clipboard stays blocked.
  const allowed = (permission: string, origin: string, mainFrame: boolean) =>
    mainFrame && isOwn(origin) && (permission === 'notifications' || permission === 'clipboard-sanitized-write');
  current.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(allowed(permission, details.requestingUrl, details.isMainFrame)));
  current.setPermissionCheckHandler((_contents, permission, origin, details) =>
    allowed(permission, origin, details.isMainFrame));
  current.setDevicePermissionHandler(() => false);
  current.on('will-download', (_event, item, contents) => {
    item.setSaveDialogOptions({
      title: t('Save as'),
      defaultPath: join(app.getPath('downloads'), basename(item.getFilename())),
    });
    // Close an empty window again that was opened only for the download.
    const popup = BrowserWindow.fromWebContents(contents);
    if (popup && popup !== window && !contents.getURL()) item.once('done', () => popup.isDestroyed() || popup.close());
  });
  updateSpellChecker();
}

/** macOS uses its own spell checker, which detects the language itself. */
function updateSpellChecker(): void {
  if (process.platform === 'darwin' || smoke) return;
  const { defaultSession } = session;
  defaultSession.setSpellCheckerLanguages(spellCheckerLanguages([region(), ...systemLanguages, 'en-US'], defaultSession.availableSpellCheckerLanguages));
}

function createWindow(token: string): BrowserWindow {
  const options = windowOptions();
  const created = new BrowserWindow({
    ...options, ...state.initialBounds(), ...frameOptions(process.platform, nativeTheme.shouldUseDarkColors, state.value.accent), show: false,
    webPreferences: { ...options.webPreferences, preload: join(import.meta.dirname, 'preload.cjs') },
  });
  state.track(created);
  // When pinned to the taskbar, Windows would otherwise start the unpacked folder, which the next update removes.
  if (process.platform === 'win32' && program) created.setAppDetails({ appId: APP_ID, relaunchCommand: `"${program}"`, relaunchDisplayName: 'ChatLook', appIconPath: program, appIconIndex: 0 });
  if (state.value.maximized && !smoke) created.maximize();
  created.once('ready-to-show', () => {
    if (!flags.hidden || !tray) created.show();
  });
  created.webContents.on('did-finish-load', () => {
    pageReady = true;
    if (pendingMailto) compose(pendingMailto);
    if (program) removeOldProgram(program, process.platform).catch((error) => log('Previous version not removed:', error));
  });
  created.webContents.on('render-process-gone', (_event, details) => {
    log(`UI crashed: ${details.reason} (${details.exitCode})`);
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
    if (smoke) finishSmoke({ ok: false, error: `Loading failed: ${message}` });
    log(`UI not loaded: ${message}`);
  });
  return created;
}

/** The window buttons follow light and dark, whether the setting or the system changes. */
function paintFrame(): void {
  const colors = FRAME[state.value.accent][nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];
  for (const w of [window, ...framed]) {
    if (!w || w.isDestroyed()) continue;
    w.setBackgroundColor(colors.color);
    if (process.platform !== 'darwin') w.setTitleBarOverlay(colors);
  }
}

/** Without a menu bar the page has a button for the menu. Position in CSS pixels. */
function openMenu(event: Electron.IpcMainEvent, x: unknown, y: unknown): void {
  if (!window || event.senderFrame !== window.webContents.mainFrame || !isOwn(event.senderFrame.url)) return;
  const zoom = window.webContents.getZoomFactor();
  const at = (value: unknown) => Math.round((Number(value) || 0) * zoom);
  Menu.getApplicationMenu()?.popup({ window, x: at(x), y: at(y) });
}

function showWindow(): void {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** Without a visible tray icon (GNOME without extension) a hidden window could not be found again. */
async function hideToBackground(target: BrowserWindow): Promise<void> {
  if (process.platform === 'linux' && !await trayVisibleOnLinux()) target.minimize();
  else target.hide();
  if (state.value.trayHintShown || !Notification.isSupported()) return;
  state.update({ trayHintShown: true });
  new Notification({
    title: t('ChatLook keeps running in the background'),
    body: t('New emails are still fetched and reply drafts prepared. To quit, choose “Quit ChatLook”.'),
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
  // The same link twice must also open a window twice.
  window.webContents.executeJavaScript(
    `if (location.hash === ${hash}) dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = ${hash}; undefined`,
  ).catch((error) => log('mailto not passed on:', error));
  showWindow();
}

const trayMenu = () => Menu.buildFromTemplate([
  { label: t('Open ChatLook'), click: showWindow },
  { label: t('New email'), click: () => compose() },
  { type: 'separator' },
  { label: t('Quit ChatLook'), click: () => void quit() },
]);

function createTray(): void {
  const mac = process.platform === 'darwin';
  try {
    const image = nativeImage.createFromPath(join(appRoot, 'build/tray', mac ? 'trayTemplate.png' : 'tray.png'));
    if (mac) image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setToolTip('ChatLook');
    tray.setContextMenu(trayMenu());
    if (!mac) tray.on('click', showWindow);
  } catch (error) {
    log('Tray icon not available:', error);
  }
}

function checkForUpdates(): void {
  void server?.updater.check();
  window?.webContents.executeJavaScript("location.hash = '#/settings/general'; undefined").catch((error) => log('Page not opened:', error));
  showWindow();
}

function about(): void {
  const sandboxed = !app.commandLine.hasSwitch('no-sandbox');
  void dialog.showMessageBox({
    type: 'info',
    title: t('About ChatLook'),
    message: `ChatLook ${pkg.displayVersion}`,
    detail: [
      `Copyright © 2026 sodalaCode. ${t('Free software under the GNU AGPL, version 3, without any warranty.')}`,
      `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node.js ${process.versions.node}`,
      portable ? t('Data folder: {folder} (portable mode)', { folder: dataDir }) : t('Data folder: {folder}', { folder: dataDir }),
      sandboxed ? t('Chromium sandbox: active') : t('Chromium sandbox: not available on this system (see docs/desktop.md)'),
    ].join('\n'),
    buttons: [t('OK')],
  });
}

// ---------------------------------------------------------------- Quitting

let closing: Promise<void> | undefined;

function closeServer(): Promise<void> {
  closing ??= Promise.race([
    server ? server.close().catch((error) => log('Server not closed cleanly:', error)) : Promise.resolve(),
    new Promise<void>((resolve) => { setTimeout(resolve, CLOSE_TIMEOUT); }),
  ]);
  return closing;
}

/** What was just typed into a message is saved while the server still runs. A window that does not answer must not keep the app from closing. */
async function lastWords(): Promise<void> {
  const pages = BrowserWindow.getAllWindows().map((w) => w.webContents).filter((c) => isOwn(c.getURL()));
  const saved = pages.map((c) => c.executeJavaScript(`{ const wait = []; dispatchEvent(new CustomEvent('quit', { detail: wait })); Promise.all(wait).then(() => {}); }`));
  await Promise.race([Promise.allSettled(saved), new Promise((done) => setTimeout(done, 3_000))]);
}

async function quit(code = 0): Promise<void> {
  if (quitting) return;
  quitting = true;
  for (const open of BrowserWindow.getAllWindows()) {
    if (open === window && !open.isDestroyed() && !smoke) state.update({ bounds: open.getNormalBounds(), maximized: open.isMaximized() });
    open.hide();
  }
  await lastWords();
  await closeServer();
  tray?.destroy();
  if (restart && program) {
    app.releaseSingleInstanceLock();
    startAfterExit(program, process.argv.slice(1).filter((arg) => /^--(demo$|(data-dir|smoke-test)=)/.test(arg)), process.platform);
  } else if (smoke && !flags.dataDir) {
    // Only the temporary folder created here; on Windows Chromium may still keep files open.
    try {
      rmSync(flags.demo ? join(dataDir, '..') : dataDir, { recursive: true, force: true });
    } catch {
      // stays in the temp folder
    }
  }
  app.exit(code);
}

// ---------------------------------------------------------------- Smoke test

let smokeDone = false;

function finishSmoke(result: Record<string, unknown> & { ok: boolean }): void {
  if (smokeDone) return;
  smokeDone = true;
  const line = JSON.stringify(result);
  try {
    // On Windows the output does not get through the launcher, so it is also written to a file.
    writeFileSync(`${smoke}.json`, `${line}\n`);
    process.stdout.write(`${line}\n`);
  } catch (error) {
    log('Result file not written:', error);
  }
  void quit(result.ok ? 0 : 1);
}

function watchSmoke(target: BrowserWindow, facts: Record<string, unknown>): void {
  const consoleErrors: string[] = [];
  let status = 0;
  const capture = { attempts: 0, lastError: '' };
  const timer = setTimeout(() => finishSmoke({
    ok: false, error: `Timed out after ${SMOKE_TIMEOUT / 1000} s`, windowVisible: !target.isDestroyed() && target.isVisible(), capture, consoleErrors, ...facts,
  }), SMOKE_TIMEOUT);
  target.webContents.on('console-message', (event) => {
    if (event.level === 'error') consoleErrors.push(event.message.slice(0, 500));
  });
  target.webContents.on('did-navigate', (_event, _url, code) => { status = code; });
  target.webContents.on('render-process-gone', (_event, details) => finishSmoke({ ok: false, error: `UI crashed: ${details.reason}`, consoleErrors, ...facts }));
  target.webContents.once('did-finish-load', () => void (async () => {
    // Wait until the UI has rendered and settled.
    let text = '';
    for (let previous = -1, calm = 0; calm < 4; previous = text.length) {
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      text = await target.webContents.executeJavaScript('document.body.innerText') as string;
      calm = text.length > 0 && text.length === previous ? calm + 1 : 0;
      if (smokeDone) return;
    }
    // Text is there before the first painted frame. Until then, and while the GPU process restarts, capturing fails
    // (“UnknownVizError”). If the window never appears, the timeout applies.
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
      await updater.install(); // ends this program and starts the new file
      if (!restart) finishSmoke({ ok: false, error: 'Update not installed', update: updater.status(), ...facts });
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

// ---------------------------------------------------------------- Sequence

async function main(): Promise<void> {
  startedAt = Date.now();
  await prepare();
  if (!app.requestSingleInstanceLock()) {
    // The running instance gets our arguments (including mailto:) and shows its window.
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
  // Asked again because Windows may only now know the user's own list.
  readSystemLanguages();
  await setLanguage(state.value.language, systemLanguages);
  const setAppMenu = () => Menu.setApplicationMenu(buildAppMenu({
    compose: () => compose(),
    openDataDir: () => void shell.openPath(dataDir),
    about,
    checkForUpdates,
    quit: () => void quit(),
    closeToTray: () => state.value.closeToTray,
    setCloseToTray: (closeToTray) => state.update({ closeToTray }),
  }));
  setAppMenu();
  ipcMain.on('menu', openMenu);
  nativeTheme.themeSource = state.value.theme;
  nativeTheme.on('updated', paintFrame);
  onLanguageChange(() => {
    setAppMenu();
    tray?.setContextMenu(trayMenu());
    updateSpellChecker();
  });

  const extraCertificates = trustSystemCertificates();
  const key = await obtainKey().catch((error) => fatal(msg('ChatLook cannot use its key'), error));
  if (key.storage === 'file' && key.created) {
    log(portable
      ? `Portable mode: the key is stored unprotected in “${dataDir}”.`
      : 'No keyring found: the key is stored in a file that only this user can read.');
  }
  const token = randomBytes(32).toString('base64url');
  server = await launchServer(token, key.key).catch((error) => fatal(msg('ChatLook could not be started'), error));
  if (quitting) return;
  configureSession();
  if (!smoke) createTray();
  window = createWindow(token);
  if (smoke) watchSmoke(window, await smokeFacts(key, extraCertificates));
}

void main().catch((error) => fatal(msg('ChatLook could not be started'), error));
