import type { Provider } from './types.ts';

/** Offline mailbox for the demo: every change stays in the local database, nothing is ever sent. */
export function createDemoProvider(): Provider {
  return {
    capabilities: { calendar: false, contacts: false, tasks: false, autoReply: false, categories: false },
    async test() {}, async close() {},
    watch: (_onChange, onState) => { queueMicrotask(() => onState(null)); return () => {}; },
    async listFolders() {
      return ([['inbox', 'Posteingang'], ['sent', 'Gesendet'], ['drafts', 'Entwürfe'], ['archive', 'Archiv'], ['junk', 'Junk'], ['trash', 'Papierkorb'], [null, 'Projekte']] as const)
        .map(([role, name]) => ({ remoteId: name, parentRemoteId: null, name, path: name, role }));
    },
    async createFolder() { throw new Error('In der Demo können keine Ordner angelegt werden.'); },
    async renameFolder() { throw new Error('In der Demo nicht verfügbar.'); },
    async deleteFolder() { throw new Error('In der Demo nicht verfügbar.'); },
    async *sync() {},
    async setFlags() {},
    async move(_f, ids) { return new Map(ids.map((id) => [id, id])); },
    async remove() {},
    async getAttachment() { return Buffer.from('Beispielinhalt der Demo-Anlage.\n'); },
    async send() {}, async saveDraft() { return null; },
  };
}
