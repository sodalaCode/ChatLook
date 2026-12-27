import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { t } from '../../shared/i18n.ts';
import pkg from '../../package.json' with { type: 'json' };
import type { McpServer, McpToolInfo } from '../../shared/types.ts';
import type { SettingsStore } from '../settings.ts';
import type { AiTool } from './engine.ts';

export function checkMcpUrl(url: string) {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new Error(t('MCP servers have to be reachable through https.'));
}

async function withClient<T>(server: McpServer, token: string | null, fn: (c: Client) => Promise<T>): Promise<T> {
  checkMcpUrl(server.url);
  const client = new Client({ name: 'ChatLook', version: pkg.version });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} } });
  try { await client.connect(transport, { timeout: 20_000 }); return await fn(client); }
  finally { await client.close().catch(() => {}); }
}

export async function listMcpTools(server: McpServer, token: string | null): Promise<McpToolInfo[]> {
  const { tools } = await withClient(server, token, (c) => c.listTools(undefined, { timeout: 20_000 }))
    .catch((e: unknown) => { throw new Error(/401|unauthor/i.test(String(e)) ? t('The MCP server requires a valid access token.') : t('The MCP server cannot be reached.')); });
  return tools.map((t) => ({ name: t.name, description: t.description ?? '', readOnly: t.annotations?.readOnlyHint === true }));
}

/** Makes the released tools of all enabled servers callable for ChatGPT. */
export async function mcpTools(settings: SettingsStore): Promise<AiTool[]> {
  const servers = settings.get().mcpServers.filter((m) => m.enabled && m.allowedTools.length);
  const lists = await Promise.allSettled(servers.map(async (server) => {
    const token = settings.secret(`mcp:${server.id}`);
    const { tools } = await withClient(server, token, (c) => c.listTools(undefined, { timeout: 20_000 }));
    return tools.filter((t) => server.allowedTools.includes(t.name)).map((t): AiTool => ({
      name: `${server.id}_${t.name}`.replace(/[^\w-]/g, '_').slice(0, 64), description: `[${server.label}] ${t.description ?? ''}`, schema: t.inputSchema,
      async run(input) {
        const r = await withClient(server, token, (c) => c.callTool({ name: t.name, arguments: input }, undefined, { timeout: 60_000 }));
        const text = (r.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n').slice(0, 40_000);
        if (r.isError) throw new Error(text.slice(0, 500));
        return { text, sources: [{ kind: 'mcp', title: server.label, snippet: text.replace(/\s+/g, ' ').slice(0, 400), score: null }] };
      },
    }));
  }));
  // An unreachable knowledge source must not prevent the draft.
  return lists.flatMap((l) => (l.status === 'fulfilled' ? l.value : []));
}
