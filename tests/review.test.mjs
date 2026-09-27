import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Vault } from '../dist/vault.js';
import { ReviewStore, REVIEW_LIMITS } from '../dist/review.js';
import { createReviewServer } from '../dist/review-server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
function setup(t) {
 const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'review-index-')));
 const root=path.join(base,'vault');fs.mkdirSync(root);
 const v=new Vault(root,{readOnly:false});let time=1900000000000;
 const store=new ReviewStore(v,'test',path.join(base,'private'),()=>time);
 t.after(()=>{ try { store.close(); } catch {} fs.rmSync(base,{recursive:true,force:true}); });
 return {v,store,base,advance:n=>time+=n,clock:()=>time};
}
function change(v,p,text='\nChanged') { const n=v.read(p);return v.append(p,text,n.sha256); }
function fixture(t) {
 const x=setup(t); const {v,store}=x;
 v.create('source.md','# 실험\nMOSFET 계단 기록.');
 for(let i=0;i<5;i++)v.create(`2026-09-0${i+1}.md`,`# 기록\nMOSFET 채널과 계단을 설명한다. 후보 ${i}`);
 store.sync();change(v,'source.md');return x;
}
function candidate(x,token,p='2026-09-01.md') {
 const a=x.store.read(token,'source.md','source.md');
 x.store.search(token,'source.md','MOSFET');
 const b=x.store.read(token,'source.md',p);return {a,b};
}
function link(x,token,a,b) { return x.store.link(token,a.path,b.path,a.sha256,b.sha256,'적용·예시','동일 개념의 실험과 설명을 연결한다.','MOSFET 계단 기록.','MOSFET 채널과 계단을 설명한다.'); }
test('initial local index; unchanged sync reads zero bodies; changed-only FTS finds content under dates',t=>{
 const x=fixture(t);const {v,store}=x;
 let reads=0;const original=v.read.bind(v);v.read=(p)=>{reads++;return original(p);};
 const sync=store.sync();assert.equal(sync.bodyReads,1);assert.equal(reads,1);
 reads=0;assert.equal(store.sync().bodyReads,0);assert.equal(reads,0);
 const run=store.begin();assert.deepEqual(run.sources.map(s=>s.path),['source.md']);
 store.read(run.token,'source.md','source.md');
 const found=store.search(run.token,'source.md','MOSFET');assert.equal(found.matches.length,5);
 assert.ok(found.matches.every(n=>/^2026-/.test(n.path)));assert.ok(found.matches.every(n=>n.partial));
 assert.ok(store.search(run.token,'source.md','계단').matches.length>0);
 assert.throws(()=>store.read(run.token,'source.md','not-offered.md'),/Candidate/);
 assert.throws(()=>store.read(run.token,'2026-09-01.md','2026-09-01.md'),/Source/);
 assert.throws(()=>store.read('bad-token','source.md','source.md'),/capability/);
 assert.equal(fs.statSync(path.join(x.base,'private')).mode&0o777,0o700);
 for(const f of fs.readdirSync(path.join(x.base,'private')))assert.equal(fs.statSync(path.join(x.base,'private',f)).mode&0o777,0o600);
});
test('candidate, query and source quotas are hard, persistent, and cannot reset by reconnecting',t=>{
 const x=fixture(t);const {store,v}=x;const run=store.begin();const token=run.token;
 store.read(token,'source.md','source.md');store.search(token,'source.md','MOSFET');
 for(let i=1;i<=3;i++)store.read(token,'source.md',`2026-09-0${i}.md`);
 assert.throws(()=>store.read(token,'source.md','2026-09-04.md'),/candidate limit/);
 for(let i=0;i<3;i++)store.search(token,'source.md','MOSFET');
 assert.throws(()=>store.search(token,'source.md','MOSFET'),/search limit/);
 const other=new ReviewStore(v,'test',path.join(x.base,'private'),x.clock);
 try {
  assert.equal(other.begin().token,token);
  assert.throws(()=>other.read(token,'source.md','2026-09-04.md'),/candidate limit/);
  x.advance(REVIEW_LIMITS.lifetimeMs+1);
  assert.throws(()=>other.read(token,'source.md','source.md'),/expired/);
  assert.equal(other.begin().token,null);
 }finally{other.close();}
});
test('bounded writes preserve source, verify final read, and acknowledge own metadata without requeue',t=>{
 const x=fixture(t);const run=x.store.begin();const {a,b}=candidate(x,run.token);const saved=link(x,run.token,a,b);
 const updated=x.v.read(a.path);assert.ok(updated.content.startsWith(a.content));
 assert.ok(updated.content.includes('상태: AI 제안'));assert.equal(x.v.read(b.path).sha256,b.sha256);
 assert.throws(()=>x.store.ack(run.token,a.path,saved.sha256),/Read the final/);
 const final=x.store.read(run.token,a.path,a.path);x.store.ack(run.token,a.path,final.sha256);
 assert.equal(x.store.sync().bodyReads,0);x.advance(REVIEW_LIMITS.intervalMs+1);
 assert.equal(x.store.begin().token,null);
 assert.equal(x.store.listRelations().relations[0].state,'ai_proposed');
});
test('stale target and changed source cannot be written; exact evidence required',t=>{
 const x=fixture(t);const run=x.store.begin();const {a,b}=candidate(x,run.token);change(x.v,b.path);
 assert.throws(()=>link(x,run.token,a,b),/Conflict/);assert.equal(x.v.read(a.path).sha256,a.sha256);
});
test('removed and explicitly rejected relationships stay blocked across review runs',t=>{
 const x=fixture(t);let run=x.store.begin();let {a,b}=candidate(x,run.token);link(x,run.token,a,b);
 const saved=x.store.read(run.token,a.path,a.path);x.store.ack(run.token,a.path,saved.sha256);
 fs.writeFileSync(path.join(x.v.root,a.path),a.content+'\nUser removed the related block.');
 x.store.sync();let relation=x.store.listRelations().relations[0];assert.equal(relation.state,'removed');
 x.store.feedback(relation.id,'rejected');x.advance(REVIEW_LIMITS.intervalMs+1);run=x.store.begin();
 x.store.read(run.token,a.path,a.path);
 assert.ok(!x.store.search(run.token,a.path,'MOSFET').matches.some(n=>n.path===b.path));
 assert.equal(x.store.listRelations().relations[0].state,'rejected');
 assert.equal(x.store.feedback(relation.id,'deferred',x.clock()+10000).noteUnchanged,true);
 assert.ok(!x.store.search(run.token,a.path,'MOSFET').matches.some(n=>n.path===b.path));
 x.advance(10001);assert.ok(x.store.search(run.token,a.path,'MOSFET').matches.some(n=>n.path===b.path));
});
test('explicit reconsideration survives synchronization and offers a removed relationship again',t=>{
 const x=fixture(t);let run=x.store.begin();const {a,b}=candidate(x,run.token);link(x,run.token,a,b);
 const saved=x.store.read(run.token,a.path,a.path);x.store.ack(run.token,a.path,saved.sha256);
 fs.writeFileSync(path.join(x.v.root,a.path),a.content+'\nUser removed the related block.');
 x.store.sync();const relation=x.store.listRelations().relations[0];assert.equal(relation.state,'removed');
 x.store.feedback(relation.id,'reconsider');x.advance(REVIEW_LIMITS.intervalMs+1);run=x.store.begin();
 assert.equal(x.store.listRelations().relations[0].state,'reconsider');
 x.store.read(run.token,a.path,a.path);
 assert.ok(x.store.search(run.token,a.path,'MOSFET').matches.some(n=>n.path===b.path));
});
test('target content change invalidates relation; metadata-preserving rename retains identity',t=>{
 const x=fixture(t);const run=x.store.begin();const {a,b}=candidate(x,run.token);link(x,run.token,a,b);
 const final=x.store.read(run.token,a.path,a.path);x.store.ack(run.token,a.path,final.sha256);
 const id=x.store.listRelations().relations[0].target_id;
 x.v.rename(b.path,'renamed.md',b.sha256);x.store.sync();
 const r=x.store.listRelations().relations[0];assert.equal(r.target_id,id);assert.equal(r.target,'renamed.md');
 assert.equal(r.state,'needs_review'); // Old file path no longer resolves; no silent rewrite.
});
test('baseline imports existing managed links and respects pending legacy state',t=>{
 const x=setup(t);const a=x.v.create('a.md','Source quote.');const b=x.v.create('b.md','Target quote.');
 x.v.addRelated(a.path,b.path,a.sha256,b.sha256,'비교','reason','Source quote.','Target quote.');
 const legacy={vault:'test',notes:{'a.md':{stamp:x.v.metadata('a.md').stamp,pending:true},'b.md':{stamp:x.v.metadata('b.md').stamp,pending:false}}};
 assert.equal(x.store.sync(legacy).pending,1);
 assert.equal(x.store.listRelations().relations[0].state,'needs_review');
 assert.throws(()=>x.store.sync(legacy),/only initialize/);
});
test('source count, full-body byte bound and cumulative character budget are enforced',t=>{
 const x=setup(t);x.store.sync();
 for(let i=0;i<12;i++)x.v.create(`n${String(i).padStart(2,'0')}.md`,'a'.repeat(11000));
 x.v.create('oversize.md','x'.repeat(12001));const run=x.store.begin();
 assert.equal(run.sources.length,10);assert.equal(run.deferredLongNotes,1);
 const source=run.sources[0].path;
 for(let i=0;i<5;i++)x.store.read(run.token,source,source);
 assert.throws(()=>x.store.read(run.token,source,source),/character budget/);
 assert.equal(x.store.status(run.token).characters,55000);
 assert.throws(()=>x.store.read(run.token,'n11.md','n11.md'),/Source/);
});
test('weekly MCP omits generic writes and feedback; admin exposes feedback separately',async t=>{
 const x=fixture(t);const server=createReviewServer(x.store);const [a,b]=InMemoryTransport.createLinkedPair();
 const client=new Client({name:'review-test',version:'1'});await server.connect(b);await client.connect(a);
 try {
  const names=(await client.listTools()).tools.map(t=>t.name);
  assert.deepEqual(names.sort(),['review_info','review_begin','review_status','review_read','review_search','review_link','review_ack'].sort());
  assert.equal((await client.callTool({name:'review_feedback',arguments:{}})).isError,true);
  const result=await client.callTool({name:'review_begin',arguments:{}});assert.ok(!result.isError);assert.ok(JSON.parse(result.content[0].text).token);
 }finally{await client.close();await server.close();}
});

test('three writes are enforced and restart does not renew link allowance',t=>{
 const x=fixture(t);const run=x.store.begin();let a=x.store.read(run.token,'source.md','source.md');
 x.store.search(run.token,'source.md','MOSFET');let b;
 for(let i=1;i<=3;i++) {
  b=x.store.read(run.token,'source.md',`2026-09-0${i}.md`);
  link(x,run.token,a,b);a=x.store.read(run.token,'source.md','source.md');
 }
 assert.throws(()=>link(x,run.token,a,b),/link limit/);
 assert.equal(x.store.begin().token,run.token);assert.equal(x.store.status(run.token).sources[0].linksAdded,3);
});
test('changed evidence is queued for review, bad quotes and read-only writes are rejected',t=>{
 const x=fixture(t);const run=x.store.begin();const {a,b}=candidate(x,run.token);
 assert.throws(()=>x.store.link(run.token,a.path,b.path,a.sha256,b.sha256,'비교','reason','fabricated','fabricated'),/Evidence/);
 const saved=link(x,run.token,a,b);const final=x.store.read(run.token,a.path,a.path);x.store.ack(run.token,a.path,final.sha256);
 change(x.v,b.path,'\nAn important exception');x.store.sync();assert.equal(x.store.listRelations().relations[0].state,'needs_review');
 const ro=new ReviewStore(new Vault(x.v.root),'test',path.join(x.base,'private'),x.clock);
 try {assert.throws(()=>ro.link(run.token,a.path,b.path,saved.sha256,b.sha256,'비교','reason','x','y'),/read-only/);}finally{ro.close();}
});
test('ambiguous rename candidates are held, not silently given fresh permission',t=>{
 const x=setup(t);x.v.create('old-a.md','Same');x.v.create('old-b.md','Same');x.store.sync();
 fs.renameSync(path.join(x.v.root,'old-a.md'),path.join(x.v.root,'new-a.md'));
 fs.renameSync(path.join(x.v.root,'old-b.md'),path.join(x.v.root,'new-b.md'));
 const result=x.store.begin();assert.equal(result.heldIdentityCount,2);assert.equal(result.token,null);
});
test('oversized candidates return no partial body, and stale cached snippets are omitted',t=>{
 const x=fixture(t);x.v.create('large.md','MOSFET '+'a'.repeat(12000));const run=x.store.begin();
 x.store.read(run.token,'source.md','source.md');
 x.store.search(run.token,'source.md','aaaa');
 assert.throws(()=>x.store.read(run.token,'source.md','large.md'),/full-body limit/);
 change(x.v,'2026-09-01.md');
 assert.ok(!x.store.search(run.token,'source.md','MOSFET').matches.some(n=>n.path==='2026-09-01.md'));
});
test('database symlinks and state inside the vault are refused',t=>{
 const x=setup(t);assert.throws(()=>new ReviewStore(x.v,'test',path.join(x.v.root,'state')),/outside/);
 const target=path.join(x.base,'outside');fs.mkdirSync(target);
 const symlink=path.join(x.base,'symlink');fs.symlinkSync(target,symlink);
 assert.throws(()=>new ReviewStore(x.v,'test',symlink),/real directories/);
});
