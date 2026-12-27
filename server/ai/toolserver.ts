import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import pkg from '../../package.json' with { type: 'json' };
import type { AiSource } from '../../shared/types.ts';
import type { AiTool } from './engine.ts';

/**
 * Offers tools to a program on this computer for the length of one request. Claude Code can call functions only through
 * MCP; the random token keeps every other program and website out.
 */
export async function serveTools(tools: AiTool[]): Promise<{ url: string; token: string; sources: AiSource[]; close(): void }> {
  const token = randomBytes(32).toString('base64url'), expected = Buffer.from(`Bearer ${token}`), sources: AiSource[] = [];
  let host = '';
  const http = createServer((req, res) => void (async () => {
    const given = Buffer.from(req.headers.authorization ?? '');
    if (req.headers.host !== host || given.length !== expected.length || !timingSafeEqual(given, expected)) return void res.writeHead(401).end();
    const server = new Server({ name: 'ChatLook', version: pkg.version }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema as { type: 'object' }, annotations: { readOnlyHint: true } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        const tool = tools.find((t) => t.name === params.name);
        if (!tool) throw new Error('Unknown tool.');
        const r = await tool.run(params.arguments ?? {});
        sources.push(...r.sources);
        return { content: [{ type: 'text' as const, text: r.text }] };
      } catch (e) { return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] }; }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport as Parameters<typeof server.connect>[0]);
    await transport.handleRequest(req, res);
  })().catch(() => { if (!res.headersSent) res.writeHead(500).end(); }));
  await new Promise<void>((ok, fail) => { http.once('error', fail); http.listen(0, '127.0.0.1', ok); });
  host = `127.0.0.1:${(http.address() as AddressInfo).port}`;
  return { url: `http://${host}/mcp`, token, sources, close: () => { http.close(); http.closeAllConnections(); } };
}
