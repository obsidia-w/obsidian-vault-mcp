#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadVaultRegistry } from './config.js';
import { createServer } from './server.js';
import { createHttpApp } from './http.js';
try {
  const registry = loadVaultRegistry();
  if (process.argv.includes('--http')) {
    const port = Number(process.env.PORT || 27124);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
    const app = createHttpApp(registry, process.env.MCP_HTTP_TOKEN || '');
    const listener = app.listen(port, '127.0.0.1', () => console.error(`Obsidian MCP listening on loopback port ${port}; vaults=${registry.size}; allReadOnly=${registry.allReadOnly}`));
    listener.on('error', () => { console.error('HTTP listener failed. Check PORT availability.'); process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => listener.close(() => process.exit(0)));
  } else {
    const server = createServer(registry);
    await server.connect(new StdioServerTransport());
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void server.close().then(() => process.exit(0)); });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Startup failed.');
  process.exitCode = 1;
}
