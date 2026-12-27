import type { FastifyReply } from 'fastify';

/** Cleaned mail as a page of its own: no scripts, no access to anything, remote images only if they were asked for. */
export function mailPage(reply: FastifyReply, html: string, images: boolean): string {
  reply.header('content-security-policy', `default-src 'none'; img-src data:${images ? ' https:' : ''}; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox${images ? '; upgrade-insecure-requests' : ''}`)
    .header('referrer-policy', 'no-referrer').type('text/html; charset=utf-8');
  return `<!doctype html><html><head><meta charset="utf-8"><style>html{overflow:hidden}body{margin:0;padding:2px;font:15px/1.5 "Segoe UI",system-ui,sans-serif;color:#1b1b1b;overflow-wrap:break-word}img{max-width:100%}pre{white-space:pre-wrap}</style></head><body>${html}</body></html>`;
}
