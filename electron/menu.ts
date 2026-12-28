import { app, clipboard, Menu, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { t } from '../shared/i18n.ts';

export interface MenuActions {
  compose(): void;
  openDataDir(): void;
  about(): void;
  checkForUpdates(): void;
  quit(): void;
  closeToTray(): boolean;
  setCloseToTray(on: boolean): void;
}

export function buildAppMenu(actions: MenuActions): Menu {
  const mac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [];
  const background: MenuItemConstructorOptions = {
    label: mac ? t('Keep running in the background when closed') : t('Keep running in the notification area when closed'),
    type: 'checkbox',
    checked: actions.closeToTray(),
    click: (item) => actions.setCloseToTray(item.checked),
  };
  if (mac) {
    template.push({
      label: app.name,
      submenu: [
        { label: t('About ChatLook'), click: actions.about },
        { label: t('Check for Updates…'), click: actions.checkForUpdates },
        { type: 'separator' },
        background,
        { type: 'separator' },
        { role: 'services', label: t('Services') },
        { type: 'separator' },
        { role: 'hide', label: t('Hide ChatLook') },
        { role: 'hideOthers', label: t('Hide Others') },
        { role: 'unhide', label: t('Show All') },
        { type: 'separator' },
        { label: t('Quit ChatLook'), accelerator: 'Cmd+Q', click: actions.quit },
      ],
    });
  }
  template.push(
    {
      label: t('&File'),
      submenu: [
        { label: t('New email'), click: actions.compose },
        { type: 'separator' },
        { label: t('Open data folder'), click: actions.openDataDir },
        ...(mac ? [] : [background]),
        { type: 'separator' },
        { role: 'close', label: t('Close Window') },
        ...(mac ? [] : [{ label: t('Quit ChatLook'), accelerator: 'Ctrl+Q', click: actions.quit }]),
      ],
    },
    {
      label: t('&Edit'),
      submenu: [
        { role: 'undo', label: t('Undo') },
        { role: 'redo', label: t('Redo') },
        { type: 'separator' },
        { role: 'cut', label: t('Cut') },
        { role: 'copy', label: t('Copy') },
        { role: 'paste', label: t('Paste') },
        { role: 'pasteAndMatchStyle', label: t('Paste and Match Style') },
        { role: 'delete', label: t('Delete') },
        { type: 'separator' },
        { role: 'selectAll', label: t('Select All') },
      ],
    },
    {
      label: t('&View'),
      submenu: [
        { role: 'reload', label: t('Reload') },
        { type: 'separator' },
        { role: 'resetZoom', label: t('Actual Size') },
        { role: 'zoomIn', label: t('Zoom In') },
        { role: 'zoomOut', label: t('Zoom Out') },
        // The same from the number pad, and from keyboards on which the plus sign needs the Shift key.
        ...([['zoomIn', '='], ['zoomIn', 'numadd'], ['zoomOut', 'numsub'], ['resetZoom', 'num0']] as const).map(([role, key]) => ({ role, accelerator: `CommandOrControl+${key}`, visible: false })),
        { type: 'separator' },
        { role: 'togglefullscreen', label: t('Toggle Full Screen') },
        { role: 'toggleDevTools', label: t('Toggle Developer Tools') },
      ],
    },
    {
      label: t('&Window'),
      role: 'window',
      submenu: [
        { role: 'minimize', label: t('Minimize') },
        ...(mac ? [{ role: 'zoom', label: t('Zoom') }, { type: 'separator' }, { role: 'front', label: t('Bring All to Front') }] as MenuItemConstructorOptions[] : []),
      ],
    },
  );
  if (!mac) template.push({ label: t('&Help'), submenu: [{ label: t('Check for Updates…'), click: actions.checkForUpdates }, { label: t('About ChatLook'), click: actions.about }] });
  return Menu.buildFromTemplate(template);
}

/** Right-click menu; the UI can replace it with its own through preventDefault(). */
export function showContextMenu(window: BrowserWindow, contents: WebContents, params: ContextMenuParams, openLink: (url: string) => void): void {
  const items: MenuItemConstructorOptions[] = [];
  const group = (...entries: MenuItemConstructorOptions[]) => {
    if (items.length && entries.length) items.push({ type: 'separator' });
    items.push(...entries);
  };
  if (params.misspelledWord) {
    group(
      ...(params.dictionarySuggestions.length
        ? params.dictionarySuggestions.map((word) => ({ label: word, click: () => contents.replaceMisspelling(word) }))
        : [{ label: t('No suggestions'), enabled: false }]),
      { label: t('Add to dictionary'), click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord) },
    );
  }
  if (params.linkURL) {
    const address = params.linkURL.replace(/^mailto:/i, '');
    group(
      { label: t('Open link'), click: () => openLink(params.linkURL) },
      { label: address === params.linkURL ? t('Copy link address') : t('Copy email address'), click: () => clipboard.writeText(address) },
    );
  }
  if (params.mediaType === 'image') {
    group(
      { label: t('Copy image'), click: () => contents.copyImageAt(params.x, params.y) },
      { label: t('Save image as…'), click: () => contents.downloadURL(params.srcURL) },
    );
  }
  if (params.isEditable) {
    group(
      { role: 'undo', label: t('Undo'), enabled: params.editFlags.canUndo },
      { role: 'redo', label: t('Redo'), enabled: params.editFlags.canRedo },
    );
    group(
      { role: 'cut', label: t('Cut'), enabled: params.editFlags.canCut },
      { role: 'copy', label: t('Copy'), enabled: params.editFlags.canCopy },
      { role: 'paste', label: t('Paste'), enabled: params.editFlags.canPaste },
      { role: 'pasteAndMatchStyle', label: t('Paste and Match Style'), enabled: params.editFlags.canPaste },
      { role: 'selectAll', label: t('Select All') },
    );
  } else if (params.selectionText.trim()) {
    group({ role: 'copy', label: t('Copy') });
  }
  if (items.length) Menu.buildFromTemplate(items).popup({ window, frame: params.frame ?? undefined });
}
