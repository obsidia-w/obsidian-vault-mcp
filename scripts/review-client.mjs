#!/usr/bin/env node
// Stable client adapter. Authority, quota accounting and persistence are in review-server, not this client.
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const { values } = parseArgs({ options: { tool: { type: 'string' }, 'args-file': { type: 'string' }, admin: { type: 'boolean' }, help: { type: 'boolean' } } });
if (values.help) { console.log('Set VAULTS_CONFIG, REVIEW_VAULT_ID, REVIEW_DATA_DIR. Use --tool review_begin|review_read|review_search|review_link|review_ack|review_status with optional --args-file JSON. --admin is only for explicit user feedback/index management, never the weekly task.'); process.exit(0); }
const client = new Client({ name: 'review-client', version: '1.6.0' });
try {
  if (!values.tool) throw Error('--tool is required.');
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../dist/review-index.js', import.meta.url)), ...(values.admin ? ['--admin'] : [])], env: { ...process.env }, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  await client.connect(transport);
  const names = (await client.listTools()).tools.map(t => t.name);
  if (!names.includes(values.tool)) throw Error('Tool is not exposed in this mode.');
  const result = await client.callTool({ name: values.tool, arguments: values['args-file'] ? JSON.parse(await fs.readFile(values['args-file'], 'utf8')) : {} });
  if (result.isError) throw Error(result.content.filter(x => x.type === 'text').map(x => x.text).join('\n'));
  console.log(result.content.find(x => x.type === 'text').text);
} catch (e) { console.error(JSON.stringify({ error: e.message })); process.exitCode = 1; }
finally { await client.close().catch(() => {}); }
