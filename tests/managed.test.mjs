import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Vault } from '../dist/vault.js';
function setup(t) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'managed-notes-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const v=new Vault(root,{readOnly:false});
 const target=v.create('계단.md','# 계단\n계단을 오르는 운동 기록.');
 return {v,target};
}
function add(v,source,target) { return v.addRelated(source.path,target.path,source.sha256,target.sha256,'비교','두 운동 기록의 상황을 비교한다.','오늘 게단을 올랐다.','계단을 오르는 운동 기록.'); }
test('managed links preserve typo, YAML, tables, code, CRLF and suffix; duplicates do not write',t=>{
 const {v,target}=setup(t);
 const original='---\r\ntags: [운동]\r\ncustom: preserve\r\n---\r\n# 운동\r\n오늘 게단을 올랐다.\r\n| A | B |\r\n|---|---|\r\n```js\r\nconst x = 1;\r\n```\r\n';
 let source=v.create('일기.md',original);
 source=add(v,source,target);
 assert.ok(source.content.startsWith(original));
 assert.ok(source.content.includes('<!-- obsidian-mcp:related:start -->\r\n## 관련 노트'));
 assert.ok(source.content.includes('  - 상태: AI 제안'));
 assert.ok(source.backup);
 const same=add(v,source,target); assert.equal(same.sha256,source.sha256); assert.equal(same.backup,undefined);
 source=v.append(source.path,'\n## 사용자가 쓴 뒷부분\n보존',source.sha256);
 const other=v.create('다른 운동.md','계단을 오르는 운동 기록.');
 const before=source.content; const pos=before.indexOf('<!-- obsidian-mcp:related:end -->');
 const after=add(v,source,other);
 assert.equal(after.content.slice(0,pos),before.slice(0,pos));
 assert.ok(after.content.endsWith(before.slice(pos)));
 assert.equal(v.read(target.path).sha256,target.sha256);
});
test('unmanaged links remain untouched and invalid evidence, stale revisions and readonly fail',t=>{
 const {v,target}=setup(t);
 const manual=v.create('manual.md','오늘 게단을 올랐다.\n## 내가 쓴 관련 노트\n[[계단|기존 링크]]');
 assert.equal(add(v,manual,target).content,manual.content);
 const source=v.create('source.md','오늘 게단을 올랐다.');
 assert.throws(()=>v.addRelated(source.path,target.path,source.sha256,target.sha256,'비교','이유','없는 인용','계단을 오르는 운동 기록.'),/Source evidence/);
 assert.throws(()=>v.addRelated(source.path,target.path,source.sha256,'0'.repeat(64),'비교','이유','오늘 게단을 올랐다.','계단을 오르는 운동 기록.'),/target changed/);
 assert.throws(()=>add(new Vault(v.root),source,target),/disabled/);
 assert.throws(()=>add(v,{...source,sha256:'0'.repeat(64)},target),/Conflict/);
 assert.equal(v.read(source.path).content,source.content);
});
test('ambiguous markers and unclosed code are rejected without changing source',t=>{
 const {v,target}=setup(t);
 const start='<!-- obsidian-mcp:related:start -->'; const end='<!-- obsidian-mcp:related:end -->';
 for (const [i,body] of [start,`${start}\n${end}\n${start}\n${end}`,`${end}\n${start}`,`\`\`\`\n${start}\n${end}\n\`\`\``,`prefix ${start}\n${end}`,'```'].entries()) {
  const source=v.create(`${i}.md`,'오늘 게단을 올랐다.\n'+body);
  assert.throws(()=>add(v,source,target)); assert.equal(v.read(source.path).content,source.content);
 }
});
