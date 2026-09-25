import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { Vault } from './vault.js';
import { loadRegistryFile, VaultRegistry } from './registry.js';
export function loadVaultRegistry() {
  // Resolve .env beside this project, not the MCP client's unpredictable cwd.
  config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });
  if (process.env.VAULTS_CONFIG) return loadRegistryFile(process.env.VAULTS_CONFIG);
  const root = process.env.VAULT_PATH;
  if (!root) throw new Error('Set VAULTS_CONFIG (multi-vault) or VAULT_PATH (single-vault fallback).');
  if (process.env.READ_ONLY && !['true', 'false'].includes(process.env.READ_ONLY)) throw new Error('READ_ONLY must be true or false.');
  return VaultRegistry.single(new Vault(root, {
    readOnly: process.env.READ_ONLY !== 'false',
    dailyFolder: process.env.DAILY_FOLDER || 'Daily',
    timeZone: process.env.TIME_ZONE || 'Asia/Seoul'
  }));
}
