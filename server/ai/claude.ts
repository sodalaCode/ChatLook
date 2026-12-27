import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { t } from '../../shared/i18n.ts';
import type { AiConnection, AiSource, ConnectorTool } from '../../shared/types.ts';
import type { SettingsStore } from '../settings.ts';
import { serveTools } from './toolserver.ts';
import { AiError, parseAnswer, type AiEngine, type AiRequest, type AiResult } from './engine.ts';

// Claude is reached through the unmodified Claude Code program on the user's computer. The user signs in
// there with their own Claude subscription, in Anthropic's own flow. ChatLook never sees or stores a token.
/** Name under which Claude sees ChatLook's own tools. */
const OWN = 'mailbox';
const RUN_TIMEOUT = 5 * 60_000;
const MODELS = [{ id: 'opus', name: 'Claude Opus' }, { id: 'sonnet', name: 'Claude Sonnet' }, { id: 'haiku', name: 'Claude Haiku' }, { id: 'fable', name: 'Claude Fable' }];

interface CliEvent {
  type: string; subtype?: string; is_error?: boolean; result?: string; structured_output?: unknown; api_error_status?: number | null;
  tools?: string[]; mcp_servers?: { name: string; status: string }[]; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number };
  modelUsage?: Record<string, unknown>;
  message?: { content?: { type: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean }[] };
}

const NPM_BIN = join('node_modules', '@anthropic-ai', 'claude-code', 'bin');

export function findClaude(env = process.env, win = process.platform === 'win32'): string | null {
  const home = homedir();
  const names = win ? ['claude.exe'] : ['claude'];
  // Apps started from Finder or a desktop launcher do not inherit the shell's PATH.
  // On Windows npm puts only a .cmd starter into the PATH, so look for the program behind it as well.
  const dirs = [...(env.PATH ?? '').split(delimiter), join(home, '.local', 'bin'), join(home, '.claude', 'local'), ...(win
    ? [env.APPDATA && join(env.APPDATA, 'npm', NPM_BIN), env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'), ...(env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, NPM_BIN))]
    : ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin')])];
  for (const file of [env.CHATLOOK_CLAUDE_PATH, ...dirs.filter((d): d is string => !!d).flatMap((d) => names.map((n) => join(d, n)))]) {
    if (!file) continue;
    try { accessSync(file, win ? constants.F_OK : constants.X_OK); return file; } catch { /* next */ }
  }
  return null;
}

export class ClaudeEngine implements AiEngine {
  #settings: SettingsStore; #cwd: string; #dir: string;
  #login: ChildProcess | null = null;
  #running = new Set<ChildProcess>();
  #loginError: string | null = null;

  constructor(settings: SettingsStore, dataDir: string) {
    this.#settings = settings;
    // An empty folder of our own: no project files, no CLAUDE.md, no project settings.
    this.#dir = dataDir;
    this.#cwd = join(dataDir, 'claude');
    mkdirSync(this.#cwd, { recursive: true });
    // Left behind if the program was stopped during a request.
    for (const f of readdirSync(dataDir)) if (/^mcp-[\w-]+\.json$/.test(f)) rmSync(join(dataDir, f), { force: true });
  }

  #env(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    // Use the sign-in, never a stray API key that would be billed separately.
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ELECTRON_RUN_AS_NODE']) delete env[k];
    // Our own tools are served on this computer and must not go through a company proxy.
    for (const k of ['NO_PROXY', 'no_proxy']) env[k] = [env[k], '127.0.0.1'].filter(Boolean).join(',');
    env['ENABLE_TOOL_SEARCH'] = 'false';
    env['CLAUDE_CODE_MCP_STARTUP_WAIT_MS'] = '20000';
    return env;
  }
  #spawn(args: string[]): ChildProcess {
    const file = findClaude();
    if (!file) throw new AiError('login', t('Claude Code is not installed on this computer.'));
    const child = spawn(file, args, { cwd: this.#cwd, env: this.#env(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stdin?.on('error', () => {}); // the program may exit before reading everything
    this.#running.add(child);
    child.once('close', () => this.#running.delete(child));
    return child;
  }
  close() { for (const c of this.#running) c.kill(); }

  async #output(args: string[], timeout: number): Promise<string> {
    const child = this.#spawn(args);
    child.stdin?.end();
    let out = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => { out += d; });
    const timer = setTimeout(() => child.kill(), timeout);
    return new Promise((resolve, reject) => {
      child.once('error', () => reject(new AiError('fatal', t('Claude Code could not be started.'))));
      child.once('close', () => { clearTimeout(timer); resolve(out); });
    });
  }

  async connection(): Promise<AiConnection> {
    const base = { provider: 'claude' as const, account: null, plan: null, error: this.#loginError, models: [] };
    if (!findClaude()) return { ...base, state: 'missing' };
    if (this.#login) return { ...base, state: 'connecting', error: null };
    try {
      const s = JSON.parse(await this.#output(['auth', 'status'], 20_000)) as { loggedIn?: boolean; email?: string; subscriptionType?: string };
      if (!s.loggedIn) return { ...base, state: 'disconnected' };
      return { ...base, state: 'connected', error: null, account: s.email ?? null, plan: s.subscriptionType ?? null, models: MODELS };
    } catch (e) { return { ...base, state: 'disconnected', error: e instanceof AiError ? e.message : t('The status of Claude Code could not be read.') }; }
  }

  async login() {
    this.#login?.kill();
    this.#loginError = null;
    const child = this.#login = this.#spawn(['auth', 'login', '--claudeai']); // opens the browser by itself
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    try {
      const code = await new Promise<number | null>((resolve) => { child.once('error', () => resolve(-1)); child.once('close', resolve); child.stdout?.resume(); child.stderr?.resume(); });
      if (code !== 0 && this.#login === child) throw new AiError('login', t('The sign-in to Claude was not completed.'));
    } catch (e) { this.#loginError = (e as Error).message; throw e; }
    finally { clearTimeout(timer); if (this.#login === child) this.#login = null; }
  }
  /** Signs Claude Code itself out, which also affects other programs that use it. The UI says so. */
  async logout() { this.#login?.kill(); await this.#output(['auth', 'logout'], 20_000); }

  #args(model: string, extra: string[]): string[] {
    return ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--tools', '', '--permission-mode', 'dontAsk',
      '--permission-prompts', 'none', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands', ...extra];
  }

  /** Tools of the connectors the user has linked in claude.ai. Stops before any model request is answered. */
  async connectorTools(): Promise<ConnectorTool[]> {
    const child = this.#spawn(this.#args('haiku', ['--system-prompt', 'Reply with OK.']));
    child.stdin?.end('OK');
    try {
      for await (const ev of events(child, 60_000)) {
        if (ev.type === 'result' && ev.is_error) throw failure(ev);
        if (ev.type !== 'system' || ev.subtype !== 'init') continue;
        return (ev.tools ?? []).flatMap((name) => {
          const m = /^mcp__(claude_ai_.+?)__(.+)$/.exec(name);
          return m ? [{ name, connector: m[1]!.replace(/^claude_ai_/, '').replace(/_/g, ' '), tool: m[2]! }] : [];
        });
      }
      throw new AiError('retry', t('Claude Code did not answer.'));
    } finally { child.kill(); }
  }

  async run<T>(req: AiRequest<T>): Promise<AiResult<T>> {
    const s = this.#settings.get();
    const model = req.purpose === 'triage' ? s.claudeTriageModel : s.claudeModel;
    const servers = req.purpose === 'draft' ? s.mcpServers.filter((m) => m.enabled && m.allowedTools.length) : [];
    const connectors = req.purpose === 'draft' ? s.claudeTools : [];
    const own = req.tools?.length ? await serveTools(req.tools) : null;
    const config = { mcpServers: { ...Object.fromEntries(servers.map((m) => {
      const token = this.#settings.secret(`mcp:${m.id}`);
      return [`cl_${m.id}`, { type: 'http', url: m.url, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) }];
    })), ...(own ? { [OWN]: { type: 'http', url: own.url, headers: { Authorization: `Bearer ${own.token}` } } } : {}) } };
    const allowed = [...connectors, ...servers.flatMap((m) => m.allowedTools.map((t) => `mcp__cl_${m.id}__${t}`)), ...(own ? req.tools!.map((t) => `mcp__${OWN}__${t.name}`) : [])];
    // In a file, because command lines can be read by every user of the computer.
    const file = servers.length || own ? join(this.#dir, `mcp-${randomUUID()}.json`) : null;
    if (file) writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    const child = this.#spawn(this.#args(model, [
      '--system-prompt', req.system, '--json-schema', JSON.stringify(req.schema), '--effort', req.purpose === 'triage' ? 'low' : 'medium',
      ...(connectors.length ? [] : ['--strict-mcp-config']),
      ...(file ? ['--mcp-config', file] : []),
      ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
    ]));
    child.stdin?.end(req.user); // the mail goes through stdin, so it never shows up in the process list
    const calls = new Map<string, string>();
    const sources: AiSource[] = [];
    try {
      for await (const ev of events(child, RUN_TIMEOUT)) {
        for (const block of ev.message?.content ?? []) {
          if (block.type === 'tool_use' && block.name?.startsWith('mcp__')) calls.set(block.id!, block.name);
          const tool = block.type === 'tool_result' && !block.is_error ? calls.get(block.tool_use_id!) : undefined;
          if (tool && !tool.startsWith(`mcp__${OWN}__`)) {
            const server = servers.find((m) => tool.startsWith(`mcp__cl_${m.id}__`));
            sources.push({ kind: 'mcp', title: server?.label ?? tool.split('__')[1]!.replace(/^claude_ai_/, '').replace(/_/g, ' '), snippet: resultText(block.content).slice(0, 400), score: null });
          }
        }
        if (ev.type !== 'result') continue;
        if (ev.is_error || (ev.subtype && ev.subtype !== 'success')) throw failure(ev);
        const value = ev.structured_output !== undefined ? parseAnswer(JSON.stringify(ev.structured_output), req.validate) : parseAnswer(ev.result ?? '', req.validate);
        const u = ev.usage;
        return {
          value, sources: [...sources, ...own?.sources ?? []], model: Object.keys(ev.modelUsage ?? {})[0] ?? model,
          tokensIn: (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0), tokensOut: u?.output_tokens ?? 0,
        };
      }
      throw new AiError('retry', t('Claude Code stopped unexpectedly.'));
    } finally { child.kill(); own?.close(); if (file) rmSync(file, { force: true }); }
  }
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((c) => (c as { text?: string }).text ?? '').join(' ').trim() : '';
}

function failure(ev: CliEvent): AiError {
  const text = ev.result ?? '';
  if (ev.api_error_status === 401 || /not logged in|\/login|authenticat|OAuth/i.test(text)) return new AiError('login', t('Please sign in to Claude again.'));
  if (/limit/i.test(text) && (ev.api_error_status === 429 || /reached|hit|usage/i.test(text))) return new AiError('limit', t('The usage limit of your Claude subscription has been reached.'));
  if (ev.api_error_status === 404) return new AiError('fatal', t('The selected Claude model is not available in your subscription.'));
  return new AiError('retry', t('Claude could not process the request.'));
}

async function* events(child: ChildProcess, timeout: number): AsyncGenerator<CliEvent> {
  const timer = setTimeout(() => child.kill(), timeout);
  child.stderr?.resume();
  const failed = new Promise<never>((_, reject) => child.once('error', () => reject(new AiError('fatal', t('Claude Code could not be started.')))));
  failed.catch(() => {});
  let buffer = '';
  const it = child.stdout!.setEncoding('utf8')[Symbol.asyncIterator]();
  try {
    for (;;) {
      const { value, done } = await Promise.race([it.next(), failed]);
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) { try { yield JSON.parse(line) as CliEvent; } catch { /* not an event */ } }
    }
  } finally { clearTimeout(timer); }
}
