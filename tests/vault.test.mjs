import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../dist/vault.js';
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-mcp-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Vault(dir, { readOnly: false, ...options });
}
test('create, read, append and content-addressed backup', t => {
  const v = fixture(t); const n = v.create('Notes/한글.md', '# 제목\n');
  assert.equal(v.read(n.path).content, '# 제목\n');
  const changed = v.append(n.path, '기록', n.sha256);
  assert.equal(changed.content, '# 제목\n기록');
  const backup = JSON.parse(fs.readFileSync(path.join(v.root, '.obsidian-mcp-backups', changed.backup), 'utf8'));
  assert.equal(backup.content, n.content); assert.equal(backup.sha256, n.sha256);
});
test('exclusive create and rename never overwrite', t => {
  const v = fixture(t); const a = v.create('a.md', 'a'); v.create('b.md', 'b');
  assert.throws(() => v.create('a.md', 'bad'));
  assert.throws(() => v.rename('a.md', 'b.md', a.sha256));
  assert.equal(v.read('a.md').content, 'a'); assert.equal(v.read('b.md').content, 'b');
});
test('stale edits fail without changing note', t => {
  const v = fixture(t); const n = v.create('a.md', 'before'); v.append('a.md', 'after', n.sha256);
  assert.throws(() => v.append('a.md', 'lost update', n.sha256), /Conflict/);
  assert.equal(v.read('a.md').content, 'before\nafter');
});
test('read-only is the default and blocks every write family', t => {
  const v = fixture(t); const n = v.create('a.md', '# A\ntext'); v.create('b.md', 'b');
  const ro = new Vault(v.root);
  for (const fn of [() => ro.create('c.md', ''), () => ro.append('a.md', '', n.sha256),
    () => ro.rename('a.md', 'c.md', n.sha256), () => ro.updateSection('a.md', 'A', '', n.sha256),
    () => ro.link('a.md', 'b.md', n.sha256), () => ro.tags('a.md', ['a'], n.sha256),
    () => ro.daily('2026-09-24', 'create')]) assert.throws(fn, /disabled/);
  assert.equal(ro.read('a.md').content, n.content);
});
for (const unsafe of ['../outside.md', '/tmp/outside.md', 'A/../../outside.md', '.obsidian/config.md', '.env', 'A\\b.md', 'a.md/../b.md', 'A//b.md', 'a.md\0', 'a.txt', 'A/.secret.md', 'C:/a.md', 'a%2f.md']) {
  test(`reject unsafe path ${JSON.stringify(unsafe)}`, t => {
    const v = fixture(t); assert.throws(() => v.read(unsafe)); assert.throws(() => v.create(unsafe, 'bad'));
  });
}
test('reject symlink notes and folders; scans do not follow them', t => {
  const v = fixture(t); const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  fs.symlinkSync(outside, path.join(v.root, 'Escape'));
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(v.root, 'secret.md'));
  assert.throws(() => v.read('Escape/secret.md'), /Symbolic/);
  assert.throws(() => v.create('Escape/new.md', 'bad'), /Symbolic/);
  assert.throws(() => v.read('secret.md'), /Symbolic/);
  assert.deepEqual(v.list().notes, []); assert.equal(v.list().skipped.length, 2);
});
test('reject hard links, invalid UTF-8 and oversized reads', t => {
  const v = fixture(t); v.create('a.md', 'a');
  fs.linkSync(path.join(v.root, 'a.md'), path.join(v.root, 'b.md'));
  assert.throws(() => v.read('a.md'), /Hard/);
  fs.writeFileSync(path.join(v.root, 'bad.md'), Buffer.from([0xff]));
  assert.throws(() => v.read('bad.md'), /UTF-8/);
  fs.writeFileSync(path.join(v.root, 'big.md'), 'a'.repeat(1024 * 1024 + 1));
  assert.throws(() => v.read('big.md'), /1 MiB/);
  assert.throws(() => v.create('new.md', 'a'.repeat(1024 * 1024 + 1)), /1 MiB/);
});
test('backup symlink prevents editing', t => {
  const v = fixture(t); const n = v.create('a.md', 'original');
  fs.symlinkSync(v.root, path.join(v.root, '.obsidian-mcp-backups'));
  assert.throws(() => v.append('a.md', 'bad', n.sha256), /Unsafe/);
  assert.equal(v.read('a.md').content, 'original');
});
test('stale lock fails closed', t => {
  const v = fixture(t); fs.mkdirSync(path.join(v.root, '.obsidian-mcp-lock'));
  assert.throws(() => v.create('a.md', ''), /busy/);
});
test('section edit preserves adjacent sections, ignores fenced headings and retains CRLF', t => {
  const v = fixture(t); const n = v.create('a.md', '# Main\r\n```md\r\n## Target\r\n```\r\n## Target\r\nold\r\n### Child\r\nold\r\n## Keep\r\nkept\r\n');
  const r = v.updateSection('a.md', 'Target', 'new', n.sha256);
  assert.ok(r.content.includes('## Target\r\nnew\r\n\r\n## Keep\r\nkept'));
  assert.ok(r.content.includes('```md\r\n## Target\r\n```'));
});
test('missing and ambiguous headings are rejected', t => {
  const v = fixture(t); const n = v.create('a.md', '## A\nx\n## A\ny');
  assert.throws(() => v.updateSection('a.md', 'A', '', n.sha256), /exactly once/);
  assert.throws(() => v.updateSection('a.md', 'B', '', n.sha256), /exactly once/);
});
test('YAML tag edit preserves other properties and body', t => {
  const v = fixture(t); const n = v.create('a.md', '---\ntitle: Title\ntags: [old]\n---\n# Body\n#inline');
  const r = v.tags('a.md', ['공부', '전자/회로', '공부'], n.sha256);
  assert.ok(r.content.includes('title: Title')); assert.ok(r.content.includes('# Body\n#inline'));
  assert.ok(r.content.includes('전자/회로')); assert.ok(!r.content.includes('[old]'));
  assert.throws(() => v.tags('a.md', ['bad tag'], r.sha256));
});
test('malformed frontmatter fails without data loss', t => {
  const v = fixture(t); const n = v.create('a.md', '---\ntags: [oops\n---\nbody');
  assert.throws(() => v.tags('a.md', ['new'], n.sha256)); assert.equal(v.read('a.md').content, n.content);
});
test('new tags create frontmatter', t => {
  const v = fixture(t); const n = v.create('a.md', '# Body'); const r = v.tags('a.md', ['tag'], n.sha256);
  assert.match(r.content, /^---\ntags: \["tag"\]\n---\n# Body$/);
});
test('listing, folders and literal search paginate, excluding hidden config', t => {
  const v = fixture(t); v.create('Notes/b.md', 'MOSFET'); v.create('Notes/a.md', 'MOSFET too');
  fs.mkdirSync(path.join(v.root, '.obsidian')); fs.writeFileSync(path.join(v.root, '.obsidian', 'secret.md'), 'MOSFET');
  assert.deepEqual(v.list('', 0, 1).notes, ['Notes/a.md']); assert.equal(v.list('', 0, 1).next_offset, 1);
  assert.deepEqual(v.folders().folders, ['Notes']); assert.equal(v.search('mosfet').total, 2);
  assert.equal(v.search('.*').total, 0);
});
test('links and backlinks support root paths, basename, heading, alias and Markdown links', t => {
  const v = fixture(t); const n = v.create('Notes/a.md', '[[b#Heading|B]]\n[B](b.md)'); v.create('Notes/b.md', 'target');
  const r = v.link(n.path, 'Notes/b.md', n.sha256, '비');
  assert.ok(r.content.includes('[[Notes/b|비]]'));
  assert.equal(v.link(n.path, 'Notes/b.md', r.sha256, '비').sha256, r.sha256);
  assert.equal(v.backlinks('Notes/b.md').matches[0].links.length, 3);
});
test('ambiguous basename links are not guessed', t => {
  const v = fixture(t); v.create('X/b.md', 'x'); v.create('Y/b.md', 'y'); v.create('a.md', '[[b]]');
  assert.equal(v.backlinks('X/b.md').total, 0);
});
test('rename is backed up and retains exact contents', t => {
  const v = fixture(t); const n = v.create('a.md', 'before'); const r = v.rename('a.md', 'Notes/new.md', n.sha256);
  assert.equal(v.read('Notes/new.md').content, 'before'); assert.ok(r.backup);
  assert.ok(!fs.existsSync(path.join(v.root, 'a.md')));
});
test('daily creates missing folder, is idempotent and validates dates', t => {
  const v = fixture(t); const n = v.daily('2026-09-24', 'create', 'first');
  assert.equal(n.path, 'Daily/2026-09-24.md'); assert.equal(v.daily('2026-09-24', 'create', 'ignored').content, n.content);
  assert.throws(() => v.daily('2026-02-30', 'create'), /real date/);
  assert.throws(() => v.daily('2026-09-24', 'append', 'text'), /required/);
  assert.ok(v.daily('2026-09-24', 'append', 'text', n.sha256).content.endsWith('text'));
});
test('UTF-8 BOM is retained in returned text and backups', t => {
  const v = fixture(t); const n = v.create('bom.md', '\uFEFF# Original\n');
  assert.equal(v.read('bom.md').content, '\uFEFF# Original\n');
  const r = v.append('bom.md', 'more', n.sha256);
  const backup = JSON.parse(fs.readFileSync(path.join(v.root, '.obsidian-mcp-backups', r.backup), 'utf8'));
  assert.equal(backup.content, '\uFEFF# Original\n');
});
test('non-map YAML is rejected without overwriting', t => {
  const v = fixture(t); const n = v.create('sequence.md', '---\n- item\n---\nbody');
  assert.throws(() => v.tags(n.path, ['tag'], n.sha256), /Invalid YAML/);
  assert.equal(v.read(n.path).content, n.content);
});
