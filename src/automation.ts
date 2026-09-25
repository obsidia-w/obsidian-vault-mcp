import { loadVaultRegistry } from './config.js';
try {
  if (process.argv[2] !== 'daily') throw new Error('Usage: npm run daily -- [--vault VAULT_ID] [YYYY-MM-DD]');
  const vaultFlag = process.argv.indexOf('--vault');
  const vaultId = vaultFlag >= 0 ? process.argv[vaultFlag + 1] : undefined;
  if (vaultFlag >= 0 && !vaultId) throw new Error('--vault requires a vault id.');
  const date = process.argv.slice(3).find((arg, index, args) => arg !== '--vault' && args[index - 1] !== '--vault');
  const registry = loadVaultRegistry();
  const note = registry.call(vaultId, vault => vault.daily(date, 'create'));
  console.log(JSON.stringify({ vault: note.vault, path: note.path, sha256: note.sha256 }));
} catch (error) { console.error(error instanceof Error ? error.message : 'Automation failed'); process.exitCode = 1; }
