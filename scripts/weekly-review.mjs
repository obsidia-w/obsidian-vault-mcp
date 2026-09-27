#!/usr/bin/env node
// Content is read through the existing MCP boundary, never through raw vault paths.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  server: { type: 'string' }, state: { type: 'string' }, vault: { type: 'string' },
  limit: { type: 'string', default: '10' }, 'args-file': { type: 'string' },
  tool: { type: 'string' }, help: { type: 'boolean' },
} });
const command = positionals[0];
if (values.help) {
  console.log('weekly-review.mjs scan|ack|call --vault ID [--server dist/index.js] [--state /private/state.json] [--limit 1..10] [--tool NAME --args-file arguments.json]\nSet VAULTS_CONFIG or VAULT_PATH explicitly. scan returns metadata only. ack takes {path,sha256}. call permits read/search/list/backlinks and reasoned link_notes only.');
  process.exit(0);
}

const client = new Client({ name: 'obsidian-weekly-review', version: '1.3.0' });
let lock;
let lockPath;
try {
  if (!['scan', 'ack', 'call'].includes(command) || positionals.length !== 1) throw Error('Choose scan, ack, or call.');
  if (!values.vault || !/^[a-z][a-z0-9_-]{0,63}$/.test(values.vault)) throw Error('An explicit valid --vault is required.');
  if (!process.env.VAULTS_CONFIG && !process.env.VAULT_PATH) throw Error('Set VAULTS_CONFIG or VAULT_PATH explicitly; implicit .env selection is not supported by this helper.');
  const server = await fs.realpath(values.server || fileURLToPath(new URL('../dist/index.js', import.meta.url)));
  const configIdentity = process.env.VAULTS_CONFIG
    ? await fs.readFile(process.env.VAULTS_CONFIG, 'utf8')
    : await fs.realpath(process.env.VAULT_PATH);
  const scope = createHash('sha256').update(JSON.stringify([server, configIdentity, values.vault])).digest('hex');
  let state;
  if (command !== 'call') {
    if (!values.state || !path.isAbsolute(values.state)) throw Error('Use an absolute --state path outside the vault and repository.');
    await fs.mkdir(path.dirname(values.state), { recursive: true, mode: 0o700 });
    lockPath = values.state + '.lock';
    lock = await fs.open(lockPath, 'wx', 0o600);
    await lock.writeFile(JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
    try {
      const stat = await fs.lstat(values.state);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('State must be a regular private file.');
      state = JSON.parse(await fs.readFile(values.state, 'utf8'));
      if (state.version !== 1 || state.scope !== scope || !state.notes || !Array.isArray(state.selected)) throw Error('State scope/schema differs. Use a separate state file for this configuration.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      state = { version: 1, scope, vault: values.vault, notes: {}, selected: [] };
    }
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [server], env: { ...process.env }, stderr: 'pipe' });
  // Drain diagnostics without sending private configuration or contents to model output.
  transport.stderr?.on('data', () => {});
  await client.connect(transport);
  const toolNames = new Set((await client.listTools()).tools.map(tool => tool.name));
  async function call(name, args = {}) {
    if (!toolNames.has(name)) throw Error('Required MCP tool is unavailable: ' + name);
    const result = await client.callTool({ name, arguments: name === 'list_vaults' ? {} : { ...args, vault: values.vault } });
    if (result.isError) throw Error(result.content.filter(item => item.type === 'text').map(item => item.text).join('\n'));
    return JSON.parse(result.content.find(item => item.type === 'text').text);
  }
  const vault = (await call('list_vaults')).vaults.find(item => item.id === values.vault);
  if (!vault) throw Error('Vault is not allowlisted.');
  async function saveState() {
    const temporary = values.state + '.' + randomUUID() + '.tmp';
    await fs.writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, values.state);
  }
  if (command === 'scan') {
    const limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw Error('limit must be 1..10.');
    const paths = [];
    const skipped = new Set();
    let offset = 0;
    do {
      const page = await call('list_notes', { offset, limit: 200 });
      paths.push(...page.notes);
      for (const name of page.skipped) skipped.add(name);
      offset = page.next_offset;
      if (paths.length > 10000) throw Error('Local scan exceeds 10,000 notes. State was not changed.');
    } while (offset !== null && offset !== undefined);
    let bytes = 0;
    const now = new Date().toISOString();
    const pending = [];
    const deferred = [];
    for (const name of paths) {
      let note;
      try { note = await call('read_note', { path: name }); }
      catch { skipped.add(name); continue; }
      bytes += Buffer.byteLength(note.content, 'utf8');
      if (bytes > 64 * 1024 * 1024) throw Error('Local scan exceeds 64 MiB. State was not changed; narrow the configured vault.');
      const previous = state.notes[name];
      const entry = { ...previous, sha256: note.sha256, characters: note.content.length, firstSeen: previous?.firstSeen || now };
      state.notes[name] = entry;
      if (entry.reviewedSha256 === note.sha256) continue;
      const item = { path: name, sha256: note.sha256, characters: note.content.length, status: entry.reviewedSha256 ? 'changed' : 'unreviewed' };
      if (note.content.length > 12000) deferred.push(item);
      else pending.push(item);
    }
    // Previously reviewed changes first; older untouched backlog before newly discovered notes.
    pending.sort((a, b) => Number(b.status === 'changed') - Number(a.status === 'changed') || state.notes[a.path].firstSeen.localeCompare(state.notes[b.path].firstSeen) || a.path.localeCompare(b.path));
    state.selected = pending.slice(0, limit).map(item => item.path);
    state.lastScan = now;
    await saveState();
    console.log(JSON.stringify({ vault: values.vault, readOnly: vault.readOnly, scanned: paths.length - [...skipped].filter(p => paths.includes(p)).length, pending: pending.length, selected: pending.slice(0, limit), deferredLongNotes: deferred.length, skippedCount: skipped.size, localBytesRead: bytes }, null, 2));
  } else if (command === 'ack') {
    if (!values['args-file']) throw Error('ack requires --args-file with {path,sha256}.');
    const args = JSON.parse(await fs.readFile(values['args-file'], 'utf8'));
    if (!state.selected.includes(args.path) || !/^[a-f0-9]{64}$/.test(args.sha256)) throw Error('Only a selected, reviewed note with its exact final sha256 can be acknowledged.');
    const note = await call('read_note', { path: args.path });
    if (note.sha256 !== args.sha256) throw Error('Note changed after review. Read and review again before acknowledging.');
    state.notes[args.path] = { ...state.notes[args.path], sha256: note.sha256, reviewedSha256: note.sha256, reviewedAt: new Date().toISOString() };
    state.selected = state.selected.filter(name => name !== args.path);
    await saveState();
    console.log(JSON.stringify({ acknowledged: args.path, sha256: note.sha256 }));
  } else {
    const allowed = new Set(['list_vaults', 'list_notes', 'list_folders', 'read_note', 'search_notes', 'find_backlinks', 'link_notes']);
    if (!allowed.has(values.tool) || !values['args-file']) throw Error('call requires an allowed --tool and --args-file.');
    const args = JSON.parse(await fs.readFile(values['args-file'], 'utf8'));
    if (args.vault && args.vault !== values.vault) throw Error('Cross-vault call is forbidden.');
    if (values.tool === 'link_notes' && (typeof args.reason !== 'string' || !args.reason.trim())) throw Error('Weekly links require a concrete relationship reason.');
    if (values.tool === 'read_note') {
      const result = await call(values.tool, args);
      console.log(JSON.stringify(result.content.length > 12000 ? { path: result.path, vault: result.vault, sha256: result.sha256, deferred: true, characters: result.content.length, reason: 'Note exceeds the 12,000-character review limit. Do not infer relationships from unread text.' } : result));
    } else if (values.tool === 'link_notes') {
      const result = await call(values.tool, args);
      console.log(JSON.stringify({ path: result.path, vault: result.vault, sha256: result.sha256 }));
    } else {
      console.log(JSON.stringify(await call(values.tool, { ...args, limit: Math.min(args.limit ?? 5, 5) })));
    }
  }
} catch (error) {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  if (lock) { await lock.close(); await fs.unlink(lockPath); }
}
