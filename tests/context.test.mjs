import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ContextTools, contextSetup } from '../dist/context.js';
import { ReviewStore } from '../dist/review.js';
import { VaultRegistry } from '../dist/registry.js';

const marker = 'fixture-private-do-not-return';
const corpus = {
  'Study/타이머.md': '# 타이머 검토\nPWM 타이머는 분주비 64로 정정했다. 주기는 4ms이다.\n',
  'Study/Archived/타이머.md': '# 타이머 검토\n옛 메모의 PWM 타이머 분주비 32는 폐기되었다.\n',
  'Study/FPGA.md': '# 초안\nPWM은 FPGA 타이머에서 분주비가 영향을 준다.\n',
  'Study/공통.md': '# 모니터링\n센서 검증의 기준은 RMS 관측이다.\n',
  'Study/색인.md': '# 요약\nFTS5는 키워드 색인이다.\n',
  'Study/증폭기.md': '# 전압 이득\n측정 결과의 위상 여유는 62도였다.\n',
  'Study/원본.md': '# 연결의 출발점\n이 노트에서 비교할 수 있다.\n',
  'Study/숨김.md': '---\nprivate: ' + marker + '\n---\n# 점검\n<!-- ' + marker + ' -->\n%%\n' + marker + '\n%%\n' +
    '<!-- obsidian-mcp:related:start -->\n' + marker + '\n<!-- obsidian-mcp:related:end -->\n공개용 검토 문장.\n',
  'Study/긴메모.md': '# 긴 구간\n' + '가'.repeat(600) + ' 센서보정 정정값 ' + '나'.repeat(600) + '\n',
  'Private/비공개.md': '# 숨김\nPWM 타이머 분주비 ' + marker + '\n',
  'Canvases/보존.md': '# 보존\nPWM 타이머 분주비 ' + marker + '\n',
  '.obsidian/숨김.md': 'PWM 타이머 분주비 ' + marker + '\n',
};
const ids = { vault: 'study' };
const onLinux = process.platform === 'linux' && fs.existsSync('/proc/self/fd');
const launch = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const setup = (t, { readOnly = false, index = true, folders = ['Study'] } = {}) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-context-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const other = path.join(root, 'other');
  const directory = path.join(root, 'review');
  fs.mkdirSync(vault);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, '타이머.md'), 'PWM 타이머 분주비 ' + marker);
  for (const [rel, content] of Object.entries(corpus)) {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), content, 'utf8');
  }
  const configPath = path.join(root, 'config.json');
  const definitions = { study: { path: vault, readOnly }, other: { path: other } };
  fs.writeFileSync(configPath, JSON.stringify({ vaults: definitions }));
  const registry = new VaultRegistry(Object.entries(definitions).map(([id, options]) => ({ id, ...options })));
  const env = { VAULTS_CONFIG: configPath, CONTEXT_VAULT_ID: 'study', CONTEXT_REVIEW_DATA_DIR: directory,
    CONTEXT_SOURCE_FOLDERS: JSON.stringify(folders), CONTEXT_CANVAS_FOLDER: 'Canvases' };
  const store = () => new ReviewStore(registry.resolve('study').vault, 'study', directory);
  if (index) { const db = store(); try { db.sync(); } finally { db.close(); } }
  const canvasDir = path.join(vault, 'Canvases');
  const dbPath = () => path.join(directory, fs.readdirSync(directory).find(f => f.endsWith('.sqlite')));
  return { registry, root, vault, other, env, directory, canvasDir, store, dbPath };
};
const ok = result => {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return JSON.parse(result.content[0].text);
};
const rejected = (result, pattern) => {
  assert.equal(result.isError, true, JSON.stringify(result));
  if (pattern) assert.match(result.content[0].text, pattern);
};
const capture = async (t, env) => {
  const client = new Client({ name: 'context-fixture', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [launch], env, stderr: 'pipe' }));
  t.after(() => client.close());
  return {
    tools: () => client.listTools(),
    call: (name, args) => client.callTool({ name, arguments: args }),
    recall: async (query, extras = {}) => ok(await client.callTool({ name: 'recall_context', arguments: { ...ids, query, ...extras } })),
    export: (result_id, name, extra = {}) => client.callTool({ name: 'export_context_canvas', arguments: { ...ids, result_id, name, confirm_create: true, ...extra } }),
  };
};

test('stdio: opt-in tools, strict schemas, one-vault/folder scope, bounded current excerpts and no index writes', async t => {
  const f = setup(t);
  const before = fs.readFileSync(f.dbPath());
  const c = await capture(t, f.env);
  const { tools } = await c.tools();
  const recall = tools.find(tool => tool.name === 'recall_context');
  const exp = tools.find(tool => tool.name === 'export_context_canvas');
  assert.equal(recall.annotations.readOnlyHint, true);
  assert.equal(exp.annotations.destructiveHint, false);
  assert.equal(recall.inputSchema.additionalProperties, false);
  assert.equal(exp.inputSchema.additionalProperties, false);
  assert(!tools.some(tool => tool.name.startsWith('review_')));
  const q = await c.recall('전에 PWM 타이머 분주비에서 무슨 값을 쓰기로 했지?');
  assert.equal(q.status, 'ok');
  assert.equal(q.evidence.length, 3);
  assert.deepEqual(new Set(q.evidence.map(e => e.path)), new Set(['Study/타이머.md', 'Study/Archived/타이머.md', 'Study/FPGA.md']));
  assert(!JSON.stringify(q).includes(marker));
  assert(!JSON.stringify(q).includes(f.root));
  for (const e of q.evidence) {
    assert.match(e.sha256, /^[a-f0-9]{64}$/);
    assert.ok(corpus[e.path].split('\n')[e.line - 1].includes(e.excerpt));
    assert(Array.from(e.excerpt).length <= 300);
  }
  const long = await c.recall('센서보정', { limit: 1 });
  assert.match(long.evidence[0].excerpt, /센서보정/);
  assert(Array.from(long.evidence[0].excerpt).length <= 300);
  assert.equal((await c.recall('색인')).evidence[0].path, 'Study/색인.md');
  assert.equal((await c.recall('기준')).evidence[0].path, 'Study/공통.md'); // sub-token inside ‘기준은’
  assert.equal((await c.recall('검출절대아님')).status, 'no_evidence');
  assert.equal((await c.recall('fixture private do not return')).status, 'no_evidence');
  const absent = await c.recall('색인', { source: 'Study/아직없음.md' });
  assert.equal(absent.status, 'index_stale');
  const unsafe = await c.call('recall_context', { ...ids, query: 'PWM', source: 'Study/../Private/비공개.md' });
  rejected(unsafe, /scope/u);
  for (const args of [{ vault: 'other', query: 'PWM' }, { query: 'PWM' }, { ...ids, query: 'PWM', limit: 4 },
    { ...ids, query: 'PWM', path: '../x' }, { ...ids, query: ' ' }, { ...ids, query: 'a'.repeat(201) }]) {
    rejected(await c.call('recall_context', args));
  }
  assert.deepEqual(fs.readFileSync(f.dbPath()), before);
  assert.deepEqual(fs.readdirSync(f.directory), [path.basename(f.dbPath())]);
  assert.deepEqual(fs.readdirSync(f.canvasDir), ['보존.md']);
});

test('stdio: absent, corrupt, foreign and symlink indexes gracefully abstain without fallback or creation', async t => {
  const f = setup(t, { index: false });
  const c = await capture(t, f.env);
  assert.equal((await c.recall('PWM 타이머')).status, 'index_unavailable');
  assert.equal(fs.existsSync(f.directory), false);
  const index = f.store(); index.sync(); index.close();
  const db = new DatabaseSync(f.dbPath());
  db.prepare("UPDATE settings SET value='other' WHERE key='vault_identity'").run();
  db.close();
  assert.deepEqual((await c.recall('PWM')).evidence, []);
  assert.equal((await c.recall('PWM')).status, 'index_unavailable');
  if (onLinux) {
    const dbPath = f.dbPath();
    const moved = path.join(f.root, 'moved.sqlite');
    fs.renameSync(dbPath, moved);
    fs.symlinkSync(moved, dbPath);
    assert.equal((await c.recall('PWM')).status, 'index_unavailable');
    fs.unlinkSync(dbPath);
    fs.writeFileSync(dbPath, 'non-database bytes', { mode: 0o600 });
    assert.equal((await c.recall('PWM')).status, 'index_unavailable');
  }
});

function assertJsonCanvas(canvas, files) {
  // Independent assertions on the JSON Canvas 1.0 subset emitted by our server.
  assert.deepEqual(Object.keys(canvas).sort(), ['edges', 'nodes']);
  assert.equal(canvas.nodes.length, files.length + 1);
  assert.equal(canvas.edges.length, files.length);
  assert.deepEqual(canvas.nodes.filter(n => n.type === 'file').map(n => n.file), files);
  assert.deepEqual(canvas.nodes.filter(n => n.type === 'text').map(n => n.text), ['기억 검토']);
  const nodes = new Map(canvas.nodes.map(n => [n.id, n]));
  assert.equal(new Set([...canvas.nodes, ...canvas.edges].map(item => item.id)).size, canvas.nodes.length + canvas.edges.length);
  for (const n of canvas.nodes) {
    assert([n.x, n.y, n.width, n.height].every(Number.isInteger));
    assert(n.width > 0 && n.height > 0);
  }
  for (const e of canvas.edges) {
    assert.equal(nodes.get(e.fromNode)?.type, 'text');
    assert.equal(nodes.get(e.toNode)?.type, 'file');
    assert.equal(e.fromSide, 'right');
    assert.equal(e.toSide, 'left');
    assert.match(e.label, /키워드 일치/u);
  }
}

test('stdio: one and three file nodes, no note/query copy, no overwrite, protocol-session and vault isolation', { skip: !onLinux }, async t => {
  const f = setup(t);
  const before = fs.readFileSync(f.dbPath());
  const c = await capture(t, f.env);
  const other = await capture(t, f.env);
  const multiple = await c.recall('PWM 타이머 분주비 비밀질문검증');
  assert.equal(multiple.evidence.length, 3);
  const filename = '타이머 기록.canvas';
  rejected(await other.export(multiple.result_id, filename), /session/u);
  rejected(await c.export(multiple.result_id, filename, { vault: 'other' }), /vault/u);
  rejected(await c.export(multiple.result_id, filename, { confirm_create: false }));
  rejected(await c.export(multiple.result_id, filename, { content: { nodes: [], edges: [] } }));
  for (const bad of ['../escape.canvas', '/escape.canvas', '.hidden.canvas', 'sub/a.canvas', 'to\\dest.canvas', 'replace.md', 'con.canvas']) {
    rejected(await c.export(multiple.result_id, bad));
  }
  assert.deepEqual(fs.readdirSync(f.canvasDir), ['보존.md']);
  const saved = ok(await c.export(multiple.result_id, filename));
  assert.deepEqual(saved, { vault: 'study', path: 'Canvases/' + filename, source_count: 3, created: true });
  const payload = fs.readFileSync(path.join(f.canvasDir, filename), 'utf8');
  assertJsonCanvas(JSON.parse(payload), multiple.evidence.map(e => e.path));
  assert.ok(!payload.includes('비밀질문검증'));
  for (const e of multiple.evidence) assert(!payload.includes(e.excerpt));
  rejected(await c.export(multiple.result_id, '다른.canvas'), /already used/u);
  const one = await c.recall('FTS5', { limit: 1 });
  const existing = await c.export(one.result_id, filename);
  rejected(existing, /exists|Overwrite/u);
  assert.equal(fs.readFileSync(path.join(f.canvasDir, filename), 'utf8'), payload);
  const dangling = path.join(f.root, 'outside.canvas');
  fs.symlinkSync(dangling, path.join(f.canvasDir, '링크.canvas'));
  rejected(await c.export(one.result_id, '링크.canvas'), /exists|Overwrite/u);
  assert.equal(fs.existsSync(dangling), false);
  assert.equal(fs.readFileSync(path.join(f.canvasDir, '보존.md'), 'utf8'), corpus['Canvases/보존.md']);
  const single = ok(await c.export(one.result_id, '한개.canvas'));
  assertJsonCanvas(JSON.parse(fs.readFileSync(path.join(f.vault, single.path), 'utf8')), ['Study/색인.md']);
  assert(!fs.readdirSync(f.canvasDir).some(p => p.startsWith('.')));
  assert.deepEqual(fs.readFileSync(f.dbPath()), before);
  for (const [file, content] of Object.entries(corpus)) assert.equal(fs.readFileSync(path.join(f.vault, file), 'utf8'), content);
});

test('stdio: read-only, no-evidence, stale, rejected and symlink source/destination do not create Canvas', { skip: !onLinux }, async t => {
  const f = setup(t);
  const c = await capture(t, f.env);
  const source = 'Study/원본.md';
  const target = 'Study/색인.md';
  const candidate = await c.recall('FTS5', { source });
  assert.equal(candidate.evidence[0].path, target);
  const index = f.store();
  const entries = index.db.prepare('SELECT * FROM notes WHERE path=?');
  const a = entries.get(source), b = entries.get(target);
  const relationId = randomUUID();
  index.db.prepare('INSERT INTO relations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    relationId, a.id, b.id, 'confirmed', null, 'comparison', 'fixture', 'one', 'two', a.sha, b.sha, a.body_sha, b.body_sha, Date.now());
  index.feedback(relationId, 'rejected');
  index.close();
  rejected(await c.export(candidate.result_id, '거절.canvas'), /changed/u);
  assert.equal((await c.recall('FTS5', { source })).status, 'no_evidence');
  const unanchored = await c.recall('FTS5');
  assert.equal(unanchored.status, 'ok'); // A rejected pair does not hide the note itself.
  fs.writeFileSync(path.join(f.vault, target), '# 새 기록\nFTS5가 수정되었다.\n');
  rejected(await c.export(unanchored.result_id, '오래됨.canvas'), /changed/u);
  assert.equal((await c.recall('FTS5')).status, 'index_stale');
  const live = 'Study/공통.md';
  fs.unlinkSync(path.join(f.vault, live));
  fs.symlinkSync(path.join(f.other, '타이머.md'), path.join(f.vault, live));
  assert.equal((await c.recall('RMS')).status, 'index_stale');
  const current = await c.recall('타이머');
  fs.renameSync(f.canvasDir, f.canvasDir + '_backup');
  fs.symlinkSync(f.other, f.canvasDir, 'dir');
  rejected(await c.export(current.result_id, '위험.canvas'), /symlinks/u);
  assert.deepEqual(fs.readdirSync(f.other), ['타이머.md']);
  assert.deepEqual(fs.readdirSync(f.canvasDir + '_backup'), ['보존.md']);
  const ro = setup(t, { readOnly: true });
  const readOnly = await capture(t, ro.env);
  const r = await readOnly.recall('PWM');
  assert.equal(r.status, 'ok');
  assert.equal(r.result_id, null);
  rejected(await readOnly.export(randomUUID(), '읽기.canvas'), /read-only/u);
  assert.deepEqual(fs.readdirSync(ro.canvasDir), ['보존.md']);
});

test('capability TTL, bounded storage, and no output-folder mode', { skip: !onLinux }, t => {
  const f = setup(t);
  let now = Date.now();
  const time = () => now;
  const enabled = contextSetup(f.env);
  const tools = new ContextTools(f.registry, enabled, time);
  const call = () => tools.recall({ ...ids, query: 'FTS5', limit: 1 });
  const first = call();
  assert.match(first.result_id, /^[a-f0-9-]+$/u);
  for (let i = 0; i < 64; i++) call();
  const attempt = result_id => tools.export({ ...ids, result_id, name: '유효기간.canvas', confirm_create: true });
  assert.throws(() => attempt(first.result_id), /invalid/u);
  const fresh = call();
  now += 10 * 60_000;
  assert.throws(() => attempt(fresh.result_id), /expired/u);
  const reads = new ContextTools(f.registry, { ...enabled, canvasFolder: undefined }, time);
  assert.equal(reads.recall({ ...ids, query: 'FTS5', limit: 1 }).result_id, null);
  assert.deepEqual(fs.readdirSync(f.canvasDir), ['보존.md']);
});

test('synthetic Korean retrieval baseline reports hit@3, abstention and excerpt characters', t => {
  const f = setup(t);
  const tools = new ContextTools(f.registry, contextSetup(f.env));
  const examples = [
    ['전에 PWM 타이머 분주비에서 무슨 값을 쓰기로 했지?', 'Study/타이머.md'],
    ['RMS 센서 검증 기준은?', 'Study/공통.md'],
    ['FTS5 키워드 색인', 'Study/색인.md'],
    ['위상 여유', 'Study/증폭기.md'],
    ['센서보정 정정값', 'Study/긴메모.md'],
    ['태풍연동화성터널', null],
    ['열기구의 달착륙과 사과우주선', null],
  ];
  const scores = { context: { hits: 0, abstained: 0, characters: 0 }, literal: { hits: 0, abstained: 0, characters: 0 } };
  for (const [query, expected] of examples) {
    const result = tools.recall({ ...ids, query, limit: 3 });
    const baseline = f.registry.resolve('study').vault.search(query, 'Study', 0, 3);
    for (const [label, values] of [['context', result.evidence], ['literal', baseline.matches]]) {
      const metrics = scores[label];
      metrics.characters += values.reduce((n, e) => n + Array.from(e.excerpt).length, 0);
      if (expected) metrics.hits += Number(values.some(e => e.path === expected));
      else metrics.abstained += Number(values.length === 0);
    }
  }
  t.diagnostic(JSON.stringify({ questions: examples.length, answerable: 5, unanswerable: 2, ...scores }));
  assert.equal(scores.context.hits, 5);
  assert.equal(scores.context.abstained, 2);
});
