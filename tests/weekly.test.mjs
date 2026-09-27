import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('../scripts/weekly-review.mjs', import.meta.url));

test('weekly MCP scan, bounded linking, exact acknowledgement and conflict handling', { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-weekly-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  await fs.mkdir(vault);
  const state = path.join(root, 'private', 'state.json');
  const argsFile = path.join(root, 'args.json');
  const env = { ...process.env, VAULT_PATH: vault, READ_ONLY: 'false' };
  delete env.VAULTS_CONFIG;
  const run = async (command, args, extra = []) => {
    if (args) await fs.writeFile(argsFile, JSON.stringify(args));
    const { stdout } = await exec(process.execPath, [helper, command, '--vault', 'default', '--state', state, ...(args ? ['--args-file', argsFile] : []), ...extra], { env });
    return JSON.parse(stdout);
  };
  await fs.writeFile(path.join(vault, 'a.md'), '# A\nA concrete application of B.');
  await fs.writeFile(path.join(vault, 'b.md'), '# B\nThe principle underlying A.');
  await fs.writeFile(path.join(vault, 'long.md'), 'x'.repeat(12001));
  const scan = await run('scan');
  assert.equal(scan.pending, 2);
  assert.equal(scan.deferredLongNotes, 1);
  assert.equal(scan.selected[0].content, undefined);
  assert.equal((await fs.stat(state)).mode & 0o777, 0o600);
  const a = await run('call', { path: 'a.md' }, ['--tool', 'read_note']);
  await assert.rejects(run('call', { source: 'a.md', target: 'b.md', expected_sha256: a.sha256 }, ['--tool', 'link_notes']), /require a concrete/);
  await assert.rejects(run('call', { path: 'a.md' }, ['--tool', 'rename_note']), /allowed/);
  await assert.rejects(run('call', { path: 'a.md', vault: 'other' }, ['--tool', 'read_note']), /Cross-vault/);
  const linked = await run('call', { source: 'a.md', target: 'b.md', reason: 'prerequisite: B explains the principle applied in A', expected_sha256: a.sha256 }, ['--tool', 'link_notes']);
  assert.equal(linked.content, undefined);
  assert.notEqual(linked.sha256, a.sha256);
  await assert.rejects(run('ack', { path: 'a.md', sha256: a.sha256 }), /changed after review/);
  await run('ack', { path: 'a.md', sha256: linked.sha256 });
  const next = await run('scan');
  assert.deepEqual(next.selected.map(n => n.path), ['b.md']);
  const b = next.selected[0];
  await run('ack', { path: b.path, sha256: b.sha256 });
  assert.equal((await run('scan')).pending, 0);
  await fs.appendFile(path.join(vault, 'a.md'), '\nNew material');
  assert.equal((await run('scan')).selected[0].status, 'changed');
  assert.equal((await run('call', { path: 'long.md' }, ['--tool', 'read_note'])).deferred, true);
  const contents = await fs.readFile(state, 'utf8');
  assert.ok(!contents.includes('concrete application'));
  await fs.writeFile(state + '.lock', 'busy');
  await assert.rejects(run('scan'), /EEXIST/);
  assert.equal(await fs.readFile(state + '.lock', 'utf8'), 'busy');
  await fs.unlink(state + '.lock');
  await assert.rejects(run('scan', undefined, ['--limit', '11']), /1\.\.10/);
  await fs.writeFile(state, contents.replace(/"scope": "[a-f0-9]+"/, '"scope": "different"'));
  await assert.rejects(run('scan'), /scope\/schema differs/);
});

test('weekly client preserves server read-only protection', { timeout: 20000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-weekly-ro-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'a.md'), 'A');
  await fs.writeFile(path.join(root, 'b.md'), 'B');
  const argsFile = path.join(root, 'args.json');
  const env = { ...process.env, VAULT_PATH: root, READ_ONLY: 'true' };
  delete env.VAULTS_CONFIG;
  const run = async (tool, args) => {
    await fs.writeFile(argsFile, JSON.stringify(args));
    return exec(process.execPath, [helper, 'call', '--vault', 'default', '--tool', tool, '--args-file', argsFile], { env });
  };
  const note = JSON.parse((await run('read_note', { path: 'a.md' })).stdout);
  await assert.rejects(run('link_notes', { source: 'a.md', target: 'b.md', expected_sha256: note.sha256, reason: 'comparison: A versus B' }), /read.only/i);
  assert.equal(await fs.readFile(path.join(root, 'a.md'), 'utf8'), 'A');
});
