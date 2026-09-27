#!/usr/bin/env node
// Owner-invoked migration only; never exposed to weekly capabilities.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadVaultRegistry } from '../dist/config.js';
import { ReviewStore } from '../dist/review.js';
const {values}=parseArgs({options:{'legacy-state':{type:'string'}}});
let store;
try {
 if(!process.env.REVIEW_VAULT_ID || !process.env.REVIEW_DATA_DIR) throw Error('Set REVIEW_VAULT_ID and REVIEW_DATA_DIR.');
 const entry=loadVaultRegistry().resolve(process.env.REVIEW_VAULT_ID);
 let legacy;
 if(values['legacy-state']) {
  const file=values['legacy-state'];if(!path.isAbsolute(file))throw Error('Legacy state path must be absolute.');
  const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>8*1024*1024)throw Error('Unsafe legacy state file.');
  legacy=JSON.parse(fs.readFileSync(file,'utf8'));
  if(legacy.version!==2||legacy.vault!==entry.id||!legacy.notes)throw Error('Unsupported legacy state.');
 }
 store=new ReviewStore(entry.vault,entry.id,process.env.REVIEW_DATA_DIR);
 console.log(JSON.stringify(store.sync(legacy),null,2));
} catch(e){console.error(JSON.stringify({error:e.message}));process.exitCode=1;}
finally {store?.close();}
