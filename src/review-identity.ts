import { createHash } from 'node:crypto';
import type { Vault } from './vault.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export function reviewIdentity(id: string, vault: Vault) { return hash(id + '\0' + vault.root); }
export function reviewFilename(id: string, vault: Vault) { return id + '-' + hash(vault.root).slice(0, 16) + '.sqlite'; }
