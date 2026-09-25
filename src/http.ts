import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { asRegistry, createServer } from './server.js';
import { Vault } from './vault.js';
import { VaultRegistry } from './registry.js';
export function createHttpApp(value: Vault | VaultRegistry, token: string) {
  const registry = asRegistry(value);
  if (token.length < 32) throw new Error('MCP_HTTP_TOKEN must contain at least 32 characters.');
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    // Reject browser origins and DNS rebinding; only a local trusted client/proxy may call this listener.
    const host = req.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || req.headers.origin) { res.status(403).json({ error: 'Forbidden host or origin' }); return; }
    const supplied = Buffer.from(req.headers.authorization ?? '');
    const wanted = Buffer.from(`Bearer ${token}`);
    if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) { res.status(401).json({ error: 'Unauthorized' }); return; }
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  app.get('/health', (_req, res) => res.json({ status: 'ok', vaultCount: registry.size, allReadOnly: registry.allReadOnly }));
  app.post('/mcp', async (req, res) => {
    const server = createServer(registry);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch { if (!res.headersSent) res.status(500).json({ error: 'MCP request failed' }); }
  });
  app.all('/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).json({ error: 'Stateless MCP: use POST' }); });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = (err as { status?: number }).status;
    res.status(status === 413 ? 413 : 400).json({ error: 'Invalid or oversized JSON body' });
  });
  return app;
}
