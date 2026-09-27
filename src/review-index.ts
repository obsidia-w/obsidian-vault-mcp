#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadVaultRegistry } from './config.js';
import { ReviewStore } from './review.js';
import { createReviewServer } from './review-server.js';
try {
  if (!process.env.REVIEW_VAULT_ID || !process.env.REVIEW_DATA_DIR) throw new Error('Set REVIEW_VAULT_ID and private REVIEW_DATA_DIR explicitly.');
  const entry = loadVaultRegistry().resolve(process.env.REVIEW_VAULT_ID);
  const store = new ReviewStore(entry.vault, entry.id, process.env.REVIEW_DATA_DIR);
  const server = createReviewServer(store, process.argv.includes('--admin'));
  await server.connect(new StdioServerTransport());
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { void server.close().then(() => { store.close(); process.exit(0); }); });
} catch (e) { console.error(e instanceof Error ? e.message : 'Review startup failed.'); process.exitCode = 1; }
