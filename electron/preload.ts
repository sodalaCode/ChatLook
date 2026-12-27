import { contextBridge, ipcRenderer } from 'electron';
import type { Desktop } from '../shared/types.ts';

contextBridge.exposeInMainWorld('desktop', {
  menu: process.platform === 'darwin' ? null : (x, y) => ipcRenderer.send('menu', x, y),
} satisfies Desktop);
