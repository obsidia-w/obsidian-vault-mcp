import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VaultRegistry, loadRegistryFile } from '../dist/registry.js';

function roots(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-multi-'));
  const first = path.join(parent, 'first');
  const second = path.join(parent, 'second');
  fs.mkdirSync(first); fs.mkdirSync(second);
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  return { parent, first, second };
}

test('multi-vault registry lists safe metadata and requires an id', t => {
  const { first, second } = roots(t);
  const registry = new VaultRegistry([
    { id: 'first', path: first, displayName: 'First', readOnly: true },
    { id: 'second', path: second, displayName: 'Second', readOnly: false },
  ]);
  const listed = registry.list();
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.vaults.map(v => v.id), ['first', 'second']);
  assert.ok(!JSON.stringify(listed).includes(first));
  assert.throws(() => registry.resolve(), /vault is required/);
  assert.equal(registry.resolve('second').readOnly, false);
  assert.throws(() => registry.resolve('missing'), /Unknown vault/);
});

test('searchAll returns vault-qualified results and supports a subset', t => {
  const { first, second } = roots(t);
  fs.writeFileSync(path.join(first, 'a.md'), 'shared first');
  fs.writeFileSync(path.join(second, 'b.md'), 'shared second');
  const registry = new VaultRegistry([
    { id: 'first', path: first },
    { id: 'second', path: second },
  ]);
  const all = registry.searchAll('shared', undefined, 0, 10);
  assert.equal(all.total, 2);
  assert.deepEqual(all.matches.map(m => m.vault), ['first', 'second']);
  assert.equal(registry.searchAll('shared', ['second'], 0, 10).total, 1);
});

test('JSON allowlist loads and rejects duplicate roots, unknown fields and symlink config', t => {
  const { parent, first } = roots(t);
  const config = path.join(parent, 'vaults.json');
  fs.writeFileSync(config, JSON.stringify({ vaults: { one: { path: first, readOnly: true } } }));
  assert.equal(loadRegistryFile(config).list().total, 1);
  fs.writeFileSync(config, JSON.stringify({ vaults: { one: { path: first, extra: true } } }));
  assert.throws(() => loadRegistryFile(config), /unsupported fields/);
  fs.writeFileSync(config, JSON.stringify({ vaults: { one: { path: first }, two: { path: first } } }));
  assert.throws(() => loadRegistryFile(config), /same directory/);
  const link = path.join(parent, 'link.json');
  fs.symlinkSync(config, link);
  assert.throws(() => loadRegistryFile(link), /symbolic link/);
});
