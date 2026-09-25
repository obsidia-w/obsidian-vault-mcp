import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../dist/vault.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-links-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = new Vault(root, { readOnly: false });
  vault.create('Concepts/Spacing.md', '# Spacing\nReview sessions separated in time.');
  return vault;
}

test('relationship reason persists with backup and incoming backlink; retry is a no-op', t => {
  const v = fixture(t);
  const source = v.create('Notes/Study.md', '# Study\r\nReview after increasing intervals.\r\n');
  const targetBefore = v.read('Concepts/Spacing.md');
  const linked = v.link(source.path, targetBefore.path, source.sha256, 'Spacing', '적용: 복습 간격을 점차 늘리는 학습 계획');
  assert.match(linked.content, /\[\[Concepts\/Spacing\|Spacing\]\] — 적용:/);
  assert.ok(linked.content.endsWith('\r\n'));
  assert.ok(linked.backup);
  assert.deepEqual(v.read(targetBefore.path), targetBefore);
  assert.equal(v.backlinks(targetBefore.path).matches[0].path, source.path);
  const repeated = v.link(source.path, targetBefore.path, linked.sha256, 'Other label', 'Another reason');
  assert.equal(repeated.content, linked.content);
  assert.equal(repeated.backup, undefined);
  assert.equal(fs.readdirSync(path.join(v.root, '.obsidian-mcp-backups')).length, 1);
  assert.throws(() => v.link(source.path, targetBefore.path, source.sha256), /Conflict/);
});

test('aliases and headings do not duplicate canonical targets', t => {
  const v = fixture(t);
  const n = v.create('a.md', '[[Concepts/Spacing.md#Details|existing alias]]\n');
  assert.deepEqual(v.link(n.path, 'Concepts/Spacing.md', n.sha256, 'new', 'reason'), n);
});

test('example links in code and comments do not suppress actual links', t => {
  const v = fixture(t);
  for (const [index, sample] of ['```md\n[[Concepts/Spacing]]\n```', '`[[Concepts/Spacing]]`', '<!-- [[Concepts/Spacing]] -->'].entries()) {
    const n = v.create(`${index}.md`, sample);
    const linked = v.link(n.path, 'Concepts/Spacing.md', n.sha256, undefined, 'prerequisite');
    assert.ok(linked.content.endsWith('- [[Concepts/Spacing]] — prerequisite\n'));
  }
});

test('self-links, missing targets, invalid reasons and read-only writes fail without mutation', t => {
  const v = fixture(t); const n = v.create('a.md', 'unchanged');
  assert.throws(() => v.link(n.path, n.path, n.sha256), /Self/);
  assert.throws(() => v.link(n.path, 'missing.md', n.sha256));
  for (const reason of ['', '   ', 'line\nbreak', 'x'.repeat(501)]) {
    assert.throws(() => v.link(n.path, 'Concepts/Spacing.md', n.sha256, undefined, reason), /reason/);
  }
  assert.throws(() => new Vault(v.root).link(n.path, 'Concepts/Spacing.md', n.sha256, undefined, 'reason'), /disabled/);
  assert.deepEqual(v.read(n.path), n);
});

test('relationship explanation cannot inject extra Markdown links', t => {
  const v = fixture(t); const n = v.create('a.md', 'note');
  const linked = v.link(n.path, 'Concepts/Spacing.md', n.sha256, undefined, 'See [[unverified]] and <script>');
  assert.ok(linked.content.includes('\\[\\[unverified\\]\\]'));
  assert.ok(linked.content.includes('\\<script\\>'));
});
