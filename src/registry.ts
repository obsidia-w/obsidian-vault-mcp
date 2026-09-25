import * as fs from 'node:fs';
import path from 'node:path';
import { Vault, VaultError, type Options } from './vault.js';

export type VaultDefinition = Options & {
  id: string;
  path: string;
  displayName?: string;
};

export type VaultInfo = {
  id: string;
  displayName: string;
  readOnly: boolean;
  dailyFolder: string;
  timeZone: string;
};

type Entry = VaultInfo & { vault: Vault };

const ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export class VaultRegistry {
  private entries = new Map<string, Entry>();

  constructor(definitions: VaultDefinition[]) {
    if (!definitions.length) throw new VaultError('Configure at least one vault.');
    const roots = new Map<string, string>();
    for (const definition of definitions) {
      if (!ID_PATTERN.test(definition.id)) {
        throw new VaultError(`Invalid vault id "${definition.id}". Use lowercase letters, numbers, _ or -.`);
      }
      if (this.entries.has(definition.id)) throw new VaultError(`Duplicate vault id "${definition.id}".`);
      const vault = new Vault(definition.path, definition);
      const existing = roots.get(vault.root);
      if (existing) throw new VaultError(`Vaults "${existing}" and "${definition.id}" resolve to the same directory.`);
      roots.set(vault.root, definition.id);
      const entry: Entry = {
        id: definition.id,
        displayName: definition.displayName?.trim() || path.basename(vault.root),
        readOnly: vault.readOnly,
        dailyFolder: vault.dailyFolder,
        timeZone: vault.timeZone,
        vault,
      };
      this.entries.set(entry.id, entry);
    }
  }

  static single(vault: Vault, id = 'default'): VaultRegistry {
    const registry = Object.create(VaultRegistry.prototype) as VaultRegistry;
    registry.entries = new Map<string, Entry>([[id, {
      id,
      displayName: path.basename(vault.root),
      readOnly: vault.readOnly,
      dailyFolder: vault.dailyFolder,
      timeZone: vault.timeZone,
      vault,
    }]]);
    return registry;
  }

  get size() { return this.entries.size; }
  get allReadOnly() { return [...this.entries.values()].every(entry => entry.readOnly); }

  list(): { vaults: VaultInfo[]; total: number } {
    const vaults = [...this.entries.values()]
      .map(({ vault: _vault, ...info }) => info)
      .sort((a, b) => a.id.localeCompare(b.id));
    return { vaults, total: vaults.length };
  }

  resolve(id?: string): Entry {
    if (!id) {
      if (this.entries.size === 1) return this.entries.values().next().value as Entry;
      throw new VaultError(`vault is required. Choose one of: ${[...this.entries.keys()].sort().join(', ')}.`);
    }
    const entry = this.entries.get(id);
    if (!entry) throw new VaultError(`Unknown vault "${id}". Use list_vaults to see allowed vaults.`);
    return entry;
  }

  call<T extends object>(id: string | undefined, fn: (vault: Vault) => T): T & { vault: string } {
    const entry = this.resolve(id);
    const result = fn(entry.vault);
    return { vault: entry.id, ...result } as T & { vault: string };
  }

  searchAll(query: string, vaultIds: string[] | undefined, offset: number, limit: number) {
    const ids = vaultIds?.length ? [...new Set(vaultIds)] : [...this.entries.keys()];
    const matches: Array<Record<string, unknown>> = [];
    const skipped: Array<{ vault: string; path: string }> = [];
    for (const id of ids.sort()) {
      const entry = this.resolve(id);
      const result = entry.vault.search(query, '', 0, 10_000);
      matches.push(...result.matches.map(match => ({ vault: id, ...match })));
      skipped.push(...result.skipped.map(skippedPath => ({ vault: id, path: skippedPath })));
    }
    matches.sort((a, b) => `${a.vault}/${a.path}`.localeCompare(`${b.vault}/${b.path}`));
    return {
      matches: matches.slice(offset, offset + limit),
      total: matches.length,
      next_offset: offset + limit < matches.length ? offset + limit : null,
      skipped,
      searched_vaults: ids,
    };
  }
}

export function loadRegistryFile(configPath: string): VaultRegistry {
  if (!path.isAbsolute(configPath)) throw new VaultError('VAULTS_CONFIG must be an absolute file path.');
  const stat = fs.lstatSync(configPath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new VaultError('VAULTS_CONFIG must be a regular file, not a symbolic link.');
  if (stat.size > 1024 * 1024) throw new VaultError('VAULTS_CONFIG must be at most 1 MiB.');
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')); }
  catch { throw new VaultError('VAULTS_CONFIG is not valid UTF-8 JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new VaultError('VAULTS_CONFIG must be a JSON object.');
  const rawVaults = (parsed as { vaults?: unknown }).vaults;
  if (!rawVaults || typeof rawVaults !== 'object' || Array.isArray(rawVaults)) {
    throw new VaultError('VAULTS_CONFIG must contain a vaults object.');
  }
  const definitions: VaultDefinition[] = [];
  for (const [id, value] of Object.entries(rawVaults as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new VaultError(`Vault "${id}" must be an object.`);
    const raw = value as Record<string, unknown>;
    const allowed = new Set(['path', 'displayName', 'readOnly', 'dailyFolder', 'timeZone']);
    const unknown = Object.keys(raw).filter(key => !allowed.has(key));
    if (unknown.length) throw new VaultError(`Vault "${id}" has unsupported fields: ${unknown.join(', ')}.`);
    if (typeof raw.path !== 'string') throw new VaultError(`Vault "${id}" requires a path string.`);
    if (raw.readOnly !== undefined && typeof raw.readOnly !== 'boolean') throw new VaultError(`Vault "${id}" readOnly must be boolean.`);
    for (const key of ['displayName', 'dailyFolder', 'timeZone'] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== 'string') throw new VaultError(`Vault "${id}" ${key} must be a string.`);
    }
    definitions.push({
      id,
      path: raw.path,
      displayName: raw.displayName as string | undefined,
      readOnly: raw.readOnly as boolean | undefined,
      dailyFolder: raw.dailyFolder as string | undefined,
      timeZone: raw.timeZone as string | undefined,
    });
  }
  return new VaultRegistry(definitions);
}
