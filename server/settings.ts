import type { McpServer, Settings } from '../shared/types.ts';
import type { Db } from './db.ts';
import type { SecretBox } from './secrets.ts';

const DEFAULTS: Omit<Settings, 'hasGoogleClientSecret' | 'hasGithubToken' | 'mcpServers'> = {
  aiEnabled: false, aiAuto: true, aiProvider: 'chatgpt',
  chatgptModel: '', claudeModel: 'opus', claudeTriageModel: 'haiku', claudeTools: [],
  aiAboutMe: '', aiStyle: '', aiImportant: '', aiLearnedStyle: '', aiCheckSending: false, aiExcluded: [], aiCalendarContext: true, aiAttachments: true, aiSuggestions: true, aiBriefAt: '', aiFollowUps: true, aiDailyLimit: 100,
  smimeSign: false, undoSeconds: 10, syncDays: 90, loadRemoteImages: false, theme: 'system', accent: 'plum', mailFont: '', mailSize: 0, readingPane: 'right', compactList: false, language: 'system',
  microsoftClientId: process.env.CHATLOOK_MS_CLIENT_ID ?? '', microsoftTenant: 'common',
  googleClientId: process.env.CHATLOOK_GOOGLE_CLIENT_ID ?? '',
  markRead: 'now', afterMove: 'next', defaultAccount: null, conversations: true, focusedInbox: true, showBirthdays: true, secondZone: '', notifyMail: 'all', quietFrom: '', quietUntil: '',
  updateCheck: true,
};

export type SecretName = 'chatgptSession' | 'googleClientSecret' | 'githubToken' | `mcp:${string}`;

export class SettingsStore {
  #db: Db;
  #box: SecretBox;
  constructor(db: Db, box: SecretBox) { this.#db = db; this.#box = box; }

  #read(key: string): unknown {
    const row = this.#db.get('SELECT value FROM settings WHERE key = ?', key);
    return row ? JSON.parse(row.value) : undefined;
  }
  #write(key: string, value: unknown) {
    this.#db.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }

  get(): Settings {
    const s: Record<string, unknown> = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) { const v = this.#read(key); if (v !== undefined) s[key] = v; }
    const servers = (this.#read('mcpServers') ?? []) as Omit<McpServer, 'hasToken'>[];
    return {
      ...(s as typeof DEFAULTS),
      mcpServers: servers.map((m) => ({ ...m, hasToken: this.hasSecret(`mcp:${m.id}`) })),
      hasGoogleClientSecret: this.hasSecret('googleClientSecret'), hasGithubToken: this.hasSecret('githubToken'),
    };
  }
  update(patch: Partial<Settings>) {
    this.#db.tx(() => {
      for (const [k, v] of Object.entries(patch)) if (v !== undefined && (k in DEFAULTS || k === 'mcpServers')) this.#write(k, v);
    });
  }

  secret(name: SecretName): string | null {
    const sealed = this.#read(`secret:${name}`) as string | undefined;
    return sealed ? this.#box.open<string>(sealed) : null;
  }
  hasSecret(name: SecretName): boolean { return this.#read(`secret:${name}`) !== undefined; }
  setSecret(name: SecretName, value: string | null) {
    if (value) this.#write(`secret:${name}`, this.#box.seal(value));
    else this.#db.run('DELETE FROM settings WHERE key = ?', `secret:${name}`);
  }
}
