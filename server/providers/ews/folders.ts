import type { FolderRole } from '../../../shared/types.ts';
import type { RemoteFolder } from '../types.ts';
import { el, find, isTrue, textAt, type XmlNode } from './xml.ts';
import { field, folderId, mapiField, wellKnown, type EwsClient } from './client.ts';

const ROLES: [string, FolderRole][] = [
  ['inbox', 'inbox'], ['sentitems', 'sent'], ['drafts', 'drafts'], ['deleteditems', 'trash'], ['junkemail', 'junk'], ['outbox', 'outbox'],
];
// EWS has no distinguished id for the archive folder that Outlook creates (the archive* ids mean the separate
// archive mailbox, and an unknown id fails the whole request), so it can only be recognized by its name.
const ARCHIVE_NAMES = /^(archiv|archive|archives|archivio|archivo|archief)$/i;

const PAGE = 500;
const HIDDEN = mapiField('0x10f4', 'Boolean'); // PidTagAttributeHidden

const folderKey = (node: XmlNode | undefined) => find(node, 'FolderId')?.attrs.Id ?? '';

export class EwsFolders {
  readonly #client: EwsClient;
  constructor(client: EwsClient) { this.#client = client; }

  async test(): Promise<void> {
    await this.#client.one(this.#getFolders(['inbox']), { idempotent: true });
  }

  #getFolders(names: string[]) {
    return el('m:GetFolder', null,
      el('m:FolderShape', null, el('t:BaseShape', null, 'IdOnly')),
      el('m:FolderIds', null, names.map(wellKnown)));
  }

  async list(): Promise<RemoteFolder[]> {
    // Folders a mailbox lacks come back as an error of just that entry.
    const names = ['msgfolderroot', ...ROLES.map(([name]) => name)];
    const known = await this.#client.call(this.#getFolders(names), { idempotent: true });
    const idAt = (i: number) => folderKey(find(known[i]?.node, 'Folders')?.children[0]);
    const root = idAt(0);
    if (!root && known[0]?.error) throw known[0].error;
    const roles = new Map<string, FolderRole>();
    ROLES.forEach(([, role], i) => { const id = idAt(i + 1); if (id) roles.set(id, role); });

    const all = new Map<string, { parent: string; name: string; mail: boolean }>();
    for (let offset = 0; ;) {
      const page = find(await this.#client.one(el('m:FindFolder', { Traversal: 'Deep' },
        el('m:FolderShape', null,
          el('t:BaseShape', null, 'IdOnly'),
          el('t:AdditionalProperties', null, field('folder:DisplayName'), field('folder:ParentFolderId'), field('folder:FolderClass'), HIDDEN)),
        el('m:IndexedPageFolderView', { MaxEntriesReturned: PAGE, Offset: offset, BasePoint: 'Beginning' }),
        el('m:ParentFolderIds', null, wellKnown('msgfolderroot'))), { idempotent: true }), 'RootFolder');
      const nodes = find(page, 'Folders')?.children ?? [];
      for (const n of nodes) {
        const hidden = n.children.some((c) => c.name === 'ExtendedProperty' && isTrue(c, 'Value'));
        const type = textAt(n, 'FolderClass');
        const id = folderKey(n);
        all.set(id, {
          parent: find(n, 'ParentFolderId')?.attrs.Id ?? '', name: textAt(n, 'DisplayName'),
          mail: roles.has(id) || (n.name === 'Folder' && !hidden && (!type || /^IPF\.(Note|Imap)(\.|$)/i.test(type))),
        });
      }
      offset = Number(page?.attrs.IndexedPagingOffset) || offset + nodes.length;
      if (!nodes.length || page?.attrs.IncludesLastItemInRange !== 'false') break;
    }

    const parentOf = (id: string): string | null => {
      // Skips parents that are not shown, e.g. a mail folder below a calendar.
      for (let at = all.get(id)?.parent, hops = 0; at && hops < 300; at = all.get(at)?.parent, hops++) if (all.get(at)?.mail) return at;
      return null;
    };
    const pathOf = (id: string): string => {
      const parent = parentOf(id);
      return (parent ? `${pathOf(parent)}/` : '') + all.get(id)!.name;
    };
    const folders = [...all].filter(([, f]) => f.mail).map(([id, f]): RemoteFolder => (
      { remoteId: id, parentRemoteId: parentOf(id), name: f.name, path: pathOf(id), role: roles.get(id) ?? null }));
    const archive = folders.find((f) => !f.role && !f.parentRemoteId && ARCHIVE_NAMES.test(f.name));
    if (archive) archive.role = 'archive';
    return folders;
  }

  async create(parent: string | null, name: string): Promise<void> {
    await this.#client.one(el('m:CreateFolder', null,
      el('m:ParentFolderId', null, parent ? folderId(parent) : wellKnown('msgfolderroot')),
      el('m:Folders', null, el('t:Folder', null, el('t:FolderClass', null, 'IPF.Note'), el('t:DisplayName', null, name)))), { idempotent: false });
  }

  async rename(id: string, name: string): Promise<void> {
    await this.#client.one(el('m:UpdateFolder', null, el('m:FolderChanges', null, el('t:FolderChange', null,
      folderId(id),
      el('t:Updates', null, el('t:SetFolderField', null,
        field('folder:DisplayName'), el('t:Folder', null, el('t:DisplayName', null, name))))))), { idempotent: true });
  }

  /** Like Outlook: into the deleted items first, for good when it already is in there. */
  async remove(id: string): Promise<void> {
    const folders = new Map((await this.list()).map((f) => [f.remoteId, f]));
    let inTrash = false;
    for (let at = folders.get(id)?.parentRemoteId; at; at = folders.get(at)?.parentRemoteId) inTrash ||= folders.get(at)?.role === 'trash';
    await this.#client.one(el('m:DeleteFolder', { DeleteType: inTrash ? 'HardDelete' : 'MoveToDeletedItems' },
      el('m:FolderIds', null, folderId(id))), { idempotent: false });
  }
}
