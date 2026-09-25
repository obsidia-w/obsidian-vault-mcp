// From the project directory: MCP_HTTP_TOKEN=... node examples/http-client.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const token = process.env.MCP_HTTP_TOKEN;
if (!token) throw new Error('Set MCP_HTTP_TOKEN in this client environment too.');
const client = new Client({ name: 'obsidian-local-example', version: '1.0.0' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:27124/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  }));
  console.log(JSON.stringify(await client.callTool({ name: 'list_notes', arguments: { limit: 10 } }), null, 2));
} finally { await client.close(); }
