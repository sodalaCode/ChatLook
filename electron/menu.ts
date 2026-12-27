import { app, clipboard, Menu, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from 'electron';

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
    label: mac ? 'Beim Schließen im Hintergrund weiterlaufen' : 'Beim Schließen im Infobereich weiterlaufen',
    type: 'checkbox',
    checked: actions.closeToTray(),
    click: (item) => actions.setCloseToTray(item.checked),
  };
  if (mac) {
    template.push({
      label: app.name,
      submenu: [
        { label: 'Über ChatLook', click: actions.about },
        { label: 'Nach Updates suchen …', click: actions.checkForUpdates },
        { type: 'separator' },
        background,
        { type: 'separator' },
        { role: 'services', label: 'Dienste' },
        { type: 'separator' },
        { role: 'hide', label: 'ChatLook ausblenden' },
        { role: 'hideOthers', label: 'Andere ausblenden' },
        { role: 'unhide', label: 'Alle einblenden' },
        { type: 'separator' },
        { label: 'ChatLook beenden', accelerator: 'Cmd+Q', click: actions.quit },
      ],
    });
  }
  template.push(
    {
      label: '&Datei',
      submenu: [
        { label: 'Neue E-Mail', click: actions.compose },
        { type: 'separator' },
        { label: 'Datenordner öffnen', click: actions.openDataDir },
        ...(mac ? [] : [background]),
        { type: 'separator' },
        { role: 'close', label: 'Fenster schließen' },
        ...(mac ? [] : [{ label: 'ChatLook beenden', accelerator: 'Ctrl+Q', click: actions.quit }]),
      ],
    },
    {
      label: '&Bearbeiten',
      submenu: [
        { role: 'undo', label: 'Rückgängig' },
        { role: 'redo', label: 'Wiederholen' },
        { type: 'separator' },
        { role: 'cut', label: 'Ausschneiden' },
        { role: 'copy', label: 'Kopieren' },
        { role: 'paste', label: 'Einfügen' },
        { role: 'pasteAndMatchStyle', label: 'Ohne Formatierung einfügen' },
        { role: 'delete', label: 'Löschen' },
        { type: 'separator' },
        { role: 'selectAll', label: 'Alles auswählen' },
      ],
    },
    {
      label: '&Ansicht',
      submenu: [
        { role: 'reload', label: 'Neu laden' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Originalgröße' },
        { role: 'zoomIn', label: 'Vergrößern' },
        { role: 'zoomOut', label: 'Verkleinern' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Vollbild' },
        { role: 'toggleDevTools', label: 'Entwicklerwerkzeuge' },
      ],
    },
    {
      label: '&Fenster',
      role: 'window',
      submenu: [
        { role: 'minimize', label: 'Minimieren' },
        ...(mac ? [{ role: 'zoom', label: 'Zoomen' }, { type: 'separator' }, { role: 'front', label: 'Alle nach vorne bringen' }] as MenuItemConstructorOptions[] : []),
      ],
    },
  );
  if (!mac) template.push({ label: '&Hilfe', submenu: [{ label: 'Nach Updates suchen …', click: actions.checkForUpdates }, { label: 'Über ChatLook', click: actions.about }] });
  return Menu.buildFromTemplate(template);
}

/** Rechtsklickmenü; die Oberfläche kann es mit preventDefault() durch ein eigenes ersetzen. */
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
        : [{ label: 'Keine Vorschläge', enabled: false }]),
      { label: 'Zum Wörterbuch hinzufügen', click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord) },
    );
  }
  if (params.linkURL) {
    const address = params.linkURL.replace(/^mailto:/i, '');
    group(
      { label: 'Link öffnen', click: () => openLink(params.linkURL) },
      { label: address === params.linkURL ? 'Linkadresse kopieren' : 'E-Mail-Adresse kopieren', click: () => clipboard.writeText(address) },
    );
  }
  if (params.mediaType === 'image') {
    group(
      { label: 'Bild kopieren', click: () => contents.copyImageAt(params.x, params.y) },
      { label: 'Bild speichern unter …', click: () => contents.downloadURL(params.srcURL) },
    );
  }
  if (params.isEditable) {
    group(
      { role: 'undo', label: 'Rückgängig', enabled: params.editFlags.canUndo },
      { role: 'redo', label: 'Wiederholen', enabled: params.editFlags.canRedo },
    );
    group(
      { role: 'cut', label: 'Ausschneiden', enabled: params.editFlags.canCut },
      { role: 'copy', label: 'Kopieren', enabled: params.editFlags.canCopy },
      { role: 'paste', label: 'Einfügen', enabled: params.editFlags.canPaste },
      { role: 'pasteAndMatchStyle', label: 'Ohne Formatierung einfügen', enabled: params.editFlags.canPaste },
      { role: 'selectAll', label: 'Alles auswählen' },
    );
  } else if (params.selectionText.trim()) {
    group({ role: 'copy', label: 'Kopieren' });
  }
  if (items.length) Menu.buildFromTemplate(items).popup({ window, frame: params.frame ?? undefined });
}
