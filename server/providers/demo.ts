import { t } from '../../shared/i18n.ts';
import { DEMO_FILES } from './demo-files.ts';
import type { Provider } from './types.ts';

/** Offline mailbox for the demo: every change stays in the local database, nothing is ever sent. */
export function createDemoProvider(): Provider {
  return {
    capabilities: { calendar: false, contacts: false, tasks: false, autoReply: false, categories: false },
    async test() {}, async close() {},
    watch: (_onChange, onState) => { queueMicrotask(() => onState(null)); return () => {}; },
    async listFolders() {
      return ([['inbox', 'Inbox'], ['sent', 'Sent'], ['drafts', 'Drafts'], ['archive', 'Archive'], ['junk', 'Junk'], ['trash', 'Trash'], [null, 'Projects']] as const)
        .map(([role, name]) => ({ remoteId: name, parentRemoteId: null, name, path: name, role }));
    },
    async createFolder() { throw new Error(t('Folders cannot be created in the demo.')); },
    async renameFolder() { throw new Error(t('Not available in the demo.')); },
    async deleteFolder() { throw new Error(t('Not available in the demo.')); },
    async *sync() {},
    async setFlags() {},
    async move(_f, ids) { return new Map(ids.map((id) => [id, id])); },
    async remove() {},
    async source() { throw new Error(t('Not available in the demo.')); },
    async getAttachment(_f, message) { return DEMO_FILES[message]?.() ?? Buffer.from('Sample content of the demo attachment.\n'); },
    async send() {}, async saveDraft() { return null; },
  };
}
