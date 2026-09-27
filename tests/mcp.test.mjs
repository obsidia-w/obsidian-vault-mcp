import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpApp } from '../dist/http.js';
import { Vault } from '../dist/vault.js';
const token = 'test-only-token-'.repeat(4);
function root(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-mcp-wire-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
const decode = r => { assert.ok(!r.isError, JSON.stringify(r)); return JSON.parse(r.content[0].text); };
async function exercise(client) {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 16); assert.ok(!tools.some(t => /delete/.test(t.name)));
  assert.equal(tools.find(t => t.name === 'read_note').annotations.readOnlyHint, true);
  assert.equal(decode(await client.callTool({ name: 'list_vaults', arguments: {} })).total, 1);
  let note = decode(await client.callTool({ name: 'create_note', arguments: { path: 'Notes/a.md', content: '# A\noriginal' } }));
  note = decode(await client.callTool({ name: 'append_note', arguments: { path: note.path, content: '\nnext', expected_sha256: note.sha256 } }));
  assert.ok(note.content.includes('next'));
  const bad = await client.callTool({ name: 'read_note', arguments: { path: '../secret.md' } });
  assert.equal(bad.isError, true);
  const invalid = await client.callTool({ name: 'append_note', arguments: { path: note.path, content: 'bad' } });
  assert.equal(invalid.isError, true);
  assert.equal(decode(await client.callTool({ name: 'search_notes', arguments: { query: 'original' } })).total, 1);
  assert.equal(decode(await client.callTool({ name: 'search_all_vaults', arguments: { query: 'original' } })).total, 1);
  const call = async (name, args) => decode(await client.callTool({ name, arguments: args }));
  note = await call('read_note', { path: note.path });
  note = await call('update_section', { path: note.path, heading: 'A', content: 'replacement', expected_sha256: note.sha256 });
  assert.ok(note.content.includes('replacement'));
  note = await call('update_tags', { path: note.path, tags: ['study'], expected_sha256: note.sha256 });
  assert.ok(note.content.includes('study'));
  await call('create_note', { path: 'Notes/b.md', content: 'target' });
  note = await call('link_notes', { source: note.path, target: 'Notes/b.md', reason: 'comparison: test target', expected_sha256: note.sha256 });
  assert.ok(note.content.includes('— comparison: test target'));
  const same = await call('link_notes', { source: note.path, target: 'Notes/b.md', label: 'alias', reason: 'comparison: test target', expected_sha256: note.sha256 });
  assert.equal(same.sha256, note.sha256);
  assert.equal((await call('find_backlinks', { path: 'Notes/b.md' })).total, 1);
  const managed = await call('add_related_note', { source: 'Notes/b.md', target: note.path, expected_sha256: (await call('read_note', {path:'Notes/b.md'})).sha256, target_sha256: note.sha256, relation: '비교', reason: 'Test relationship', source_quote: 'target', target_quote: 'replacement' });
  assert.ok(managed.content.includes('<!-- obsidian-mcp:related:start -->'));
  assert.equal((await call('list_notes', {})).total, 2);
  assert.deepEqual((await call('list_folders', {})).folders, ['Notes']);
  assert.equal((await call('rename_note', { path: note.path, new_path: 'Notes/c.md', expected_sha256: note.sha256 })).to, 'Notes/c.md');
  assert.equal((await call('daily_note', { date: '2026-09-24', action: 'create' })).path, 'Daily/2026-09-24.md');
}
test('real stdio MCP handshake, tool schemas and calls', { timeout: 20000 }, async t => {
  const dir = root(t);
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))], env: { ...process.env, VAULT_PATH: dir, READ_ONLY: 'false' }, stderr: 'pipe' });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  try { await client.connect(transport); await exercise(client); } finally { await client.close(); }
});
test('HTTP authentication, origin/host checks and real Streamable HTTP calls', { timeout: 20000 }, async t => {
  const app = createHttpApp(new Vault(root(t), { readOnly: false }), token);
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${listener.address().port}`;
  const client = new Client({ name: 'http-test', version: '1.0.0' });
  try {
    assert.equal((await fetch(base + '/health')).status, 401);
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await fetch(base + '/health', { headers })).status, 200);
    assert.equal((await fetch(base + '/mcp', { headers })).status, 405);
    assert.equal((await fetch(base + '/health', { headers: { ...headers, Origin: 'https://evil.test' } })).status, 403);
    const rebinding = await new Promise((resolve, reject) => {
      const req = request(base + '/health', { headers: { ...headers, Host: 'evil.test' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(rebinding, 403);
    const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } });
    await client.connect(transport); await exercise(client);
  } finally { await client.close(); await new Promise(resolve => listener.close(resolve)); }
});
