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
  console.log('weekly-review.mjs scan|ack|call --vault ID [--server dist/index.js] [--state /private/state.json] [--limit 1..10] [--tool NAME --args-file arguments.json]\nSet VAULTS_CONFIG or VAULT_PATH explicitly. scan reads metadata only; first scan establishes a baseline without queueing existing notes. ack takes {path,sha256}. call permits read/title-search/list and reasoned link_notes only.');
  process.exit(0);
}

const client = new Client({ name: 'obsidian-weekly-review', version: '1.5.0' });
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
      if (![1, 2].includes(state.version) || state.scope !== scope || !state.notes || !Array.isArray(state.selected)) throw Error('State scope/schema differs. Use a separate state file for this configuration.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      state = { version: 2, scope, vault: values.vault, notes: {}, selected: [] };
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
  async function metadata() {
    const notes = []; const skipped = new Set(); let offset = 0;
    do {
      const page = await call('list_note_metadata', { offset, limit: 200 });
      notes.push(...page.notes);
      for (const name of page.skipped) skipped.add(name);
      offset = page.next_offset;
      if (notes.length > 10000) throw Error('Metadata scan exceeds 10,000 notes.');
    } while (offset !== null && offset !== undefined);
    return { notes, skipped };
  }
  if (command === 'scan') {
    const limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw Error('limit must be 1..10.');
    const { notes, skipped } = await metadata();
    const baseline = state.version === 1 || !state.baselineAt;
    const now = new Date().toISOString();
    const pending = []; let deferredLongNotes = 0;
    for (const note of notes) {
      const previous = state.notes[note.path];
      const changed = !baseline && (!previous || previous.stamp !== note.stamp);
      const entry = { ...previous, ...note, pending: baseline ? false : changed || !!previous?.pending,
        status: !previous ? 'new' : previous.status || 'changed', firstSeen: previous?.firstSeen || now };
      if (changed && previous && !previous.pending) entry.status = 'changed';
      state.notes[note.path] = entry;
      if (!entry.pending) continue;
      // Byte bound is deliberately conservative and does not require opening the body.
      if (note.size > 12000) { deferredLongNotes++; continue; }
      pending.push({ ...note, status: entry.status });
    }
    const present = new Set(notes.map(n => n.path));
    for (const name of Object.keys(state.notes)) {
      if (!present.has(name) && ![...skipped].some(p => name === p || name.startsWith(p + '/'))) delete state.notes[name];
    }
    pending.sort((a, b) => state.notes[a.path].firstSeen.localeCompare(state.notes[b.path].firstSeen) || a.path.localeCompare(b.path));
    state.version = 2;
    state.baselineAt ||= now;
    state.selected = pending.slice(0, limit).map(item => item.path);
    state.lastScan = now;
    await saveState();
    console.log(JSON.stringify({ vault: values.vault, readOnly: vault.readOnly, baselineEstablished: baseline, scanned: notes.length,
      pending: pending.length, selected: pending.slice(0, limit), deferredLongNotes, skippedCount: skipped.size, bodyReads: 0, localBytesRead: 0 }, null, 2));
  } else if (command === 'ack') {
    if (!values['args-file']) throw Error('ack requires --args-file with {path,sha256}.');
    const args = JSON.parse(await fs.readFile(values['args-file'], 'utf8'));
    if (!state.selected.includes(args.path) || !/^[a-f0-9]{64}$/.test(args.sha256)) throw Error('Only a selected, reviewed note with its exact final sha256 can be acknowledged.');
    const before = (await metadata()).notes.find(n => n.path === args.path);
    const note = await call('read_note', { path: args.path });
    const after = (await metadata()).notes.find(n => n.path === args.path);
    if (!before || !after || before.stamp !== after.stamp) throw Error('Note changed during acknowledgement.');
    if (note.sha256 !== args.sha256) throw Error('Note changed after review. Read and review again before acknowledging.');
    state.notes[args.path] = { ...state.notes[args.path], ...after, pending: false, reviewedSha256: note.sha256, reviewedAt: new Date().toISOString() };
    state.selected = state.selected.filter(name => name !== args.path);
    await saveState();
    console.log(JSON.stringify({ acknowledged: args.path, sha256: note.sha256 }));
  } else {
    const allowed = new Set(['list_vaults', 'list_notes', 'list_folders', 'read_note', 'search_note_titles', 'link_notes', 'add_related_note']);
    if (!allowed.has(values.tool) || !values['args-file']) throw Error('call requires an allowed --tool and --args-file.');
    const args = JSON.parse(await fs.readFile(values['args-file'], 'utf8'));
    if (args.vault && args.vault !== values.vault) throw Error('Cross-vault call is forbidden.');
    if (values.tool === 'link_notes' && (typeof args.reason !== 'string' || !args.reason.trim())) throw Error('Weekly links require a concrete relationship reason.');
    if (values.tool === 'search_note_titles') {
      if (typeof args.query !== 'string' || !args.query.trim()) throw Error('A nonempty title query is required.');
      if (args.original_query !== undefined) {
        if (!values.state || !path.isAbsolute(values.state)) throw Error('Search correction recording requires an absolute --state path outside the vault.');
        if (typeof args.original_query !== 'string' || !args.original_query.trim() || args.original_query.length > 200 ||
            typeof args.correction_reason !== 'string' || !args.correction_reason.trim() || args.correction_reason.length > 500 || args.query.length > 200)
          throw Error('Correction requires original_query, query and a bounded correction_reason.');
        const source = await call('read_note', { path: args.source });
        if (source.sha256 !== args.source_sha256 || !source.content.includes(args.original_query)) throw Error('Correction source changed or original text is absent.');
        await fs.mkdir(path.dirname(values.state), { recursive: true, mode: 0o700 });
        const { constants } = await import('node:fs');
        const log = await fs.open(values.state + '.corrections.jsonl', constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
        try {
          const stat = await log.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 5 * 1024 * 1024) throw Error('Correction log must be a bounded regular private file.');
          await log.chmod(0o600);
          await log.writeFile(JSON.stringify({ vault: values.vault, path: args.source, sha256: source.sha256,
            original: args.original_query, proposed: args.query, reason: args.correction_reason,
            status: 'search-only', recordedAt: new Date().toISOString() }) + '\n');
        } finally { await log.close(); }
      }
      const { notes } = await metadata();
      const matches = notes.filter(n => n.path.toLocaleLowerCase().includes(args.query.toLocaleLowerCase()));
      console.log(JSON.stringify({ vault: values.vault, matches: matches.slice(0, 5), total: matches.length, titleOnly: true, bodyReads: 0 }));
    } else if (values.tool === 'read_note') {
      const note = (await metadata()).notes.find(n => n.path === args.path);
      if (!note) throw Error('Note is missing or unsafe.');
      if (note.size > 12000) console.log(JSON.stringify({ ...note, deferred: true, reason: 'Note exceeds the 12,000-byte review limit; body was not read.' }));
      else {
        const result = await call(values.tool, args);
        if (Buffer.byteLength(result.content, 'utf8') > 12000) throw Error('Note grew beyond the byte limit; skip this revision.');
        console.log(JSON.stringify(result));
      }
    } else if (values.tool === 'link_notes' || values.tool === 'add_related_note') {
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
