import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Vault, VaultError } from './vault.js';
import { reviewFilename, reviewIdentity } from './review-identity.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const fail = (s: string): never => { throw new VaultError(s); };
const body = (s: string) => s.replace(/<!-- obsidian-mcp:related:start -->[\s\S]*?<!-- obsidian-mcp:related:end -->/g, '').trimEnd();
const visible = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/(`{3,}|~{3,})[\s\S]*?\1/g, '');
const hasLink = (text: string, target: string) => [...visible(text).matchAll(/\[\[([^\]]+)\]\]/g)]
  .some(m => m[1].split('|')[0].split('#')[0].replace(/\.md$/, '').trim() === target.replace(/\.md$/, ''));
type Row = Record<string, any>;
type Source = { path: string; stamp: string; done: boolean; candidates: string[]; offered: string[]; reads: Record<string, string>; queries: number; links: number; corrections: number };
type Run = { token: string; expires: number; started: number; characters: number; sources: Source[] };
export const REVIEW_LIMITS = { sources: 10, candidates: 3, links: 3, bytes: 12000, characters: 60000, queries: 4, lifetimeMs: 2 * 60 * 60 * 1000, intervalMs: 6 * 24 * 60 * 60 * 1000 };

/** All authority checks live here; a weekly MCP client cannot change these limits. */
export class ReviewStore {
  readonly db: DatabaseSync;
  constructor(readonly vault: Vault, readonly vaultId: string, directory: string, readonly now = () => Date.now()) {
    if (!path.isAbsolute(directory)) fail('REVIEW_DATA_DIR must be absolute.');
    const requested = path.resolve(directory);
    if (requested === path.parse(requested).root || requested === vault.root || requested.startsWith(vault.root + path.sep)) fail('Review storage must be a dedicated directory outside the vault.');
    // Refuse symlink ancestors so a configured private directory cannot redirect into a vault.
    let p = path.parse(directory).root;
    for (const piece of path.relative(p, directory).split(path.sep)) {
      p = path.join(p, piece);
      if (!fs.existsSync(p)) fs.mkdirSync(p, { mode: 0o700 });
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) fail('Review storage requires real directories.');
    }
    const dir = fs.realpathSync(directory);
    if (dir === vault.root || dir.startsWith(vault.root + path.sep)) fail('Review storage must be outside the vault.');
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, reviewFilename(vaultId, vault));
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      if (!fs.existsSync(file + suffix)) continue;
      const st = fs.lstatSync(file + suffix);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) fail('Unsafe review database file.');
      fs.chmodSync(file + suffix, 0o600);
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=DELETE;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, stamp TEXT NOT NULL, sha TEXT NOT NULL,
        body_sha TEXT NOT NULL, content TEXT NOT NULL, size INTEGER NOT NULL, pending INTEGER NOT NULL, present INTEGER NOT NULL, first_seen INTEGER NOT NULL, hold INTEGER NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(note_id UNINDEXED, path, heading, text, tokenize='unicode61');
      CREATE VIRTUAL TABLE IF NOT EXISTS substrings USING fts5(note_id UNINDEXED, path, heading, text, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS relations (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL, state TEXT NOT NULL,
        until_ms INTEGER, relation TEXT NOT NULL, reason TEXT NOT NULL, source_quote TEXT NOT NULL, target_quote TEXT NOT NULL,
        source_sha TEXT NOT NULL, target_sha TEXT NOT NULL, source_body_sha TEXT NOT NULL, target_body_sha TEXT NOT NULL, updated INTEGER NOT NULL,
        UNIQUE(source_id,target_id));
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, time INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);`);
    const schema = this.setting('schema');
    if (schema && schema !== '1') fail('Unsupported review schema.');
    const identity = reviewIdentity(vaultId, vault);
    const bound = this.setting('vault_identity');
    if (bound && bound !== identity) { this.db.close(); fail('Review database belongs to a different vault.'); }
    this.put('schema', '1');
    if (!bound) this.put('vault_identity', identity);
  }
  close() { this.db.close(); }
  private one(sql: string, ...params: any[]): Row | undefined { return this.db.prepare(sql).get(...params) as Row | undefined; }
  private all(sql: string, ...params: any[]): Row[] { return this.db.prepare(sql).all(...params) as Row[]; }
  private setting(key: string) { return this.one('SELECT value FROM settings WHERE key=?', key)?.value as string | undefined; }
  private put(key: string, value: string) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, value); }
  private event(kind: string, data: unknown) { this.db.prepare('INSERT INTO events(time,kind,data) VALUES (?,?,?)').run(this.now(), kind, JSON.stringify(data)); }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  private saveRun(run: Run) { this.put('run', JSON.stringify(run)); }
  private run(token: string): Run {
    const raw = this.setting('run');
    if (!raw) return fail('No active review run.');
    const run = JSON.parse(raw) as Run;
    if (token !== run.token || this.now() >= run.expires) fail('Review capability is invalid or expired.');
    return run;
  }
  private source(run: Run, source: string): Source {
    const s = run.sources.find(s => s.path === source && !s.done);
    if (!s) return fail('Source is not an unfinished member of this run.');
    return s;
  }
  private charge(run: Run, chars: number) {
    if (run.characters + chars > REVIEW_LIMITS.characters) fail('Run character budget exhausted.');
    run.characters += chars;
  }
  private note(p: string) {
    const n = this.one('SELECT * FROM notes WHERE path=? AND present=1 AND hold=0', p);
    if (!n) return fail('Note is not in the current index.');
    return n;
  }
  private index(n: Row, content: string) {
    for (const table of ['chunks', 'substrings']) this.db.prepare(`DELETE FROM ${table} WHERE note_id=?`).run(n.id);
    let heading = ''; let buffer = '';
    const flush = () => {
      if (!buffer.trim()) return;
      for (let at = 0; at < buffer.length; at += 3200) {
        const text = buffer.slice(at, at + 4000);
        for (const table of ['chunks', 'substrings']) this.db.prepare(`INSERT INTO ${table}(note_id,path,heading,text) VALUES (?,?,?,?)`).run(n.id, n.path, heading, text);
      }
      buffer = '';
    };
    for (const line of body(content).split(/\r?\n/)) {
      if (/^#{1,6}\s/.test(line)) { flush(); heading = line.replace(/^#+\s*/, ''); }
      buffer += line + '\n';
      if (buffer.length > 4000) flush();
    }
    flush();
  }
  private reconcile() {
    for (const r of this.all('SELECT * FROM relations')) {
      if (['rejected', 'removed', 'deferred', 'reconsider'].includes(r.state)) continue;
      const s = this.one('SELECT * FROM notes WHERE id=?', r.source_id)!;
      const t = this.one('SELECT * FROM notes WHERE id=?', r.target_id)!;
      let state = r.state;
      if (!s.present || !t.present) state = 'needs_review';
      else if (!hasLink(s.content, t.path)) state = ['pending_write', 'needs_review'].includes(r.state) ? 'needs_review' : 'removed';
      else if (s.body_sha !== r.source_body_sha || t.body_sha !== r.target_body_sha) state = 'needs_review';
      else if (r.state === 'pending_write') state = 'ai_proposed';
      if (state !== r.state) {
        this.db.prepare('UPDATE relations SET state=?,updated=? WHERE id=?').run(state, this.now(), r.id);
        this.event('relation_state', { id: r.id, previous: r.state, state, reason: 'index reconciliation' });
      }
    }
  }
  /** Local-only content reads; no body is returned to the caller. First sync is a baseline. */
  sync(legacy?: { vault: string; notes: Record<string, { stamp?: string; pending?: boolean }> }) {
    return this.tx(() => {
      const baseline = !this.setting('initialized');
      if (legacy && (!baseline || legacy.vault !== this.vaultId)) fail('Legacy state can only initialize its matching vault.');
      const metadata: ReturnType<Vault['metadata']>[] = []; const skipped = new Set<string>();
      let offset: number | null = 0;
      do {
        const p = this.vault.listMetadata('', offset, 200); metadata.push(...p.notes); p.skipped.forEach(x => skipped.add(x)); offset = p.next_offset;
      } while (offset !== null);
      const paths = new Set(metadata.map(n => n.path));
      let bodyReads = 0; let bytes = 0; let changed = 0; const renamedIds = new Set<string>();
      const previous = this.all('SELECT * FROM notes');
      const deleted = previous.filter(n => n.present && !paths.has(n.path) && ![...skipped].some(p => n.path === p || n.path.startsWith(p + '/')));
      for (const m of metadata) {
        let old = previous.find(n => n.path === m.path);
        if (old?.present && old.stamp === m.stamp) continue;
        let read;
        try { read = this.vault.read(m.path); bodyReads++; }
        catch { skipped.add(m.path); if (old) this.db.prepare('UPDATE notes SET present=0,pending=1 WHERE id=?').run(old.id); continue; }
        bytes += Buffer.byteLength(read.content);
        if (bytes > 64 * 1024 * 1024) fail('Index update exceeds 64 MiB; no index changes committed.');
        if (this.vault.metadata(m.path).stamp !== m.stamp) { skipped.add(m.path); continue; }
        // A rename is recognized only when exactly one disappearing and one arriving file share exact content.
        let hold = old?.hold || 0;
        if (!old) {
          const matches = deleted.filter(n => n.sha === read.sha256);
          const newMatches = metadata.filter(n => !previous.some(p => p.path === n.path) && n.size === m.size);
          if (matches.length === 1 && newMatches.length === 1) {
            old = matches[0]; deleted.splice(deleted.indexOf(old), 1); renamedIds.add(old.id);
          } else if (matches.length) hold = 1;
        }
        const pending = baseline ? Number(!!legacy && (!legacy.notes[m.path] || legacy.notes[m.path].pending || legacy.notes[m.path].stamp !== m.stamp)) : 1;
        const n = { id: old?.id || randomUUID(), path: m.path };
        this.db.prepare('INSERT OR REPLACE INTO notes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(n.id, m.path, m.stamp, read.sha256, digest(body(read.content)), read.content, m.size, pending, 1, old?.first_seen || this.now(), hold);
        this.index(n, read.content); changed++;
      }
      for (const n of deleted) {
        this.db.prepare('UPDATE notes SET present=0,pending=0 WHERE id=?').run(n.id);
        for (const table of ['chunks', 'substrings']) this.db.prepare(`DELETE FROM ${table} WHERE note_id=?`).run(n.id);
      }
      for (const id of renamedIds) this.db.prepare("UPDATE relations SET state='needs_review',updated=? WHERE (source_id=? OR target_id=?) AND state NOT IN ('rejected','removed','deferred')").run(this.now(), id, id);
      // Adopt pre-existing managed links conservatively, so deleting an older AI link is also remembered.
      for (const source of this.all('SELECT * FROM notes WHERE present=1')) {
        const block = source.content.match(/<!-- obsidian-mcp:related:start -->([\s\S]*?)<!-- obsidian-mcp:related:end -->/)?.[1];
        if (!block) continue;
        for (const match of block.matchAll(/^- \[\[([^\]]+)\]\]/gm)) {
          const targetPath = match[1].split('|')[0].split('#')[0].replace(/\.md$/, '') + '.md';
          const target = this.one('SELECT * FROM notes WHERE path=? AND present=1', targetPath);
          if (!target || source.id === target.id || this.one('SELECT id FROM relations WHERE source_id=? AND target_id=?', source.id, target.id)) continue;
          this.db.prepare('INSERT INTO relations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(), source.id, target.id, 'needs_review', null,
            'legacy', 'Existing managed link imported without claiming its evidence was reviewed.', '', '', source.sha, target.sha, source.body_sha, target.body_sha, this.now());
        }
      }
      this.reconcile(); this.put('initialized', '1');
      this.put('last_sync_iso', new Date(this.now()).toISOString());
      return { vault: this.vaultId, baselineEstablished: baseline, scanned: metadata.length, indexedChanges: changed, bodyReads, localBytesRead: bytes,
        pending: this.one('SELECT count(*) AS n FROM notes WHERE present=1 AND pending=1')!.n,
        deferredLongNotes: this.one('SELECT count(*) AS n FROM notes WHERE present=1 AND pending=1 AND size>?', REVIEW_LIMITS.bytes)!.n,
        heldIdentityCount: this.one('SELECT count(*) AS n FROM notes WHERE present=1 AND hold=1')!.n,
        relationStates: Object.fromEntries(this.all('SELECT state,count(*) AS count FROM relations GROUP BY state').map(r => [r.state, r.count])), skippedCount: skipped.size };
    });
  }
  begin() {
    const sync = this.sync();
    return this.tx(() => {
      const raw = this.setting('run'); const prior: Run | undefined = raw ? JSON.parse(raw) : undefined;
      if (prior && this.now() < prior.expires) return { ...sync, ...this.summary(prior), resumed: true };
      const selected = this.all('SELECT path,stamp FROM notes WHERE present=1 AND pending=1 AND hold=0 AND size<=? ORDER BY first_seen,path LIMIT 10', REVIEW_LIMITS.bytes);
      if (!selected.length) return { ...sync, token: null, sources: [], limits: REVIEW_LIMITS };
      if (prior && this.now() - prior.started < REVIEW_LIMITS.intervalMs) return { ...sync, token: null, sources: [], nextEligibleAt: prior.started + REVIEW_LIMITS.intervalMs, reason: 'Weekly budget already allocated.' };
      const run: Run = { token: randomUUID(), started: this.now(), expires: this.now() + REVIEW_LIMITS.lifetimeMs, characters: 0,
        sources: selected.map(n => ({ path: n.path, stamp: n.stamp, done: false, candidates: [], offered: [], reads: {}, queries: 0, links: 0, corrections: 0 })) };
      this.saveRun(run); return { ...sync, ...this.summary(run), resumed: false };
    });
  }
  private summary(run: Run) { return { token: run.token, expires: run.expires, characters: run.characters,
    sources: run.sources.map(s => ({ path: s.path, done: s.done, candidatesRead: s.candidates.length, linksAdded: s.links })), limits: REVIEW_LIMITS }; }
  status(token: string) { return this.summary(this.run(token)); }
  search(token: string, source: string, query: string, correction?: { original: string; reason: string }) {
    return this.tx(() => {
      const run = this.run(token); const s = this.source(run, source);
      if (!s.reads[source]) fail('Read the source before searching.');
      if (!query.trim() || query.length > 200) fail('Use a query of 1..200 characters.');
      if (s.queries >= REVIEW_LIMITS.queries) fail('Per-source search limit reached.');
      if (correction) {
        const current = this.vault.read(source);
        if (current.sha256 !== s.reads[source] || !correction.original.trim() || correction.original.length > 200 || !current.content.includes(correction.original) || !correction.reason.trim() || correction.reason.length > 500) fail('Correction source or reason is invalid.');
      }
      const terms = query.trim().split(/\s+/).slice(0, 8);
      const match = terms.map(t => '"' + t.replace(/"/g, '""') + '"').join(' OR ');
      let hits: Row[] = [];
      for (const table of ['chunks', 'substrings']) {
        const rows = this.all(`SELECT note_id,path,heading,text,bm25(${table}) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score LIMIT 25`, match);
        hits.push(...rows);
      }
      // Short Korean substrings may not form a trigram; scan only the local cached index, never source files.
      if (terms.some(t => t.length < 3)) hits.push(...this.all('SELECT note_id,path,heading,text FROM chunks WHERE instr(lower(text),lower(?))>0 LIMIT 25', query.trim()));
      const sourceId = this.note(source).id; const seen = new Set<string>(); const matches: Row[] = [];
      for (const hit of hits) {
        if (hit.path === source || seen.has(hit.path)) continue;
        seen.add(hit.path);
        const n = this.one('SELECT * FROM notes WHERE id=? AND present=1 AND hold=0', hit.note_id);
        if (!n || this.blocked(sourceId, n.id)) continue;
        try { if (this.vault.metadata(n.path).stamp !== n.stamp) continue; } catch { continue; }
        const lower = hit.text.toLocaleLowerCase(); const at = Math.max(0, ...terms.map(t => lower.indexOf(t.toLocaleLowerCase())));
        const excerpt = hit.text.slice(Math.max(0, at - 60), at + 240);
        matches.push({ path: n.path, heading: hit.heading, excerpt, sha256: n.sha, size: n.size, partial: true });
        if (matches.length === 5) break;
      }
      this.charge(run, matches.reduce((n, m) => n + m.excerpt.length + m.heading.length, 0));
      s.queries++; s.offered = [...new Set([...s.offered, ...matches.map(m => m.path)])];
      if (correction) this.event('search_correction', { path: source, sha256: s.reads[source], original: correction.original, proposed: query, reason: correction.reason, status: 'search-only' });
      this.saveRun(run); return { matches, charactersUsed: run.characters, queriesUsed: s.queries, keywordSearch: true };
    });
  }
  read(token: string, source: string, target: string) {
    return this.tx(() => {
      const run = this.run(token); const s = this.source(run, source);
      const candidate = target !== source;
      if (candidate && !s.offered.includes(target)) fail('Candidate must come from this source search results.');
      if (candidate && !s.candidates.includes(target) && s.candidates.length >= REVIEW_LIMITS.candidates) fail('Per-source candidate limit reached.');
      const m = this.vault.metadata(target);
      if (m.size > REVIEW_LIMITS.bytes) fail('Note exceeds the full-body limit; no truncated body is returned.');
      const note = this.vault.read(target);
      if (this.vault.metadata(target).stamp !== m.stamp) fail('Note changed during read.');
      if (Buffer.byteLength(note.content) > REVIEW_LIMITS.bytes) fail('Note grew beyond the body limit.');
      this.charge(run, note.content.length);
      s.reads[target] = note.sha256;
      if (candidate && !s.candidates.includes(target)) s.candidates.push(target);
      this.saveRun(run); return { ...note, vault: this.vaultId, charactersUsed: run.characters };
    });
  }
  private blocked(source: string, target: string) {
    const r = this.one('SELECT state,until_ms FROM relations WHERE source_id=? AND target_id=?', source, target);
    return !!r && (['rejected', 'removed', 'needs_review', 'confirmed', 'ai_proposed', 'pending_write'].includes(r.state) || r.state === 'deferred' && (!r.until_ms || r.until_ms > this.now()));
  }
  link(token: string, source: string, target: string, expected: string, targetExpected: string, relation: string, reason: string, sourceQuote: string, targetQuote: string) {
    if (this.vault.readOnly) fail('Vault is read-only.');
    // Reserve capacity and journal intent before touching a Markdown file: a crash cannot reset limits.
    const operation = this.tx(() => {
      const run = this.run(token); const s = this.source(run, source);
      if (!s.candidates.includes(target) || s.reads[source] !== expected || s.reads[target] !== targetExpected) fail('Read both current revisions through this review run before linking.');
      if (s.links >= REVIEW_LIMITS.links) fail('Per-source link limit reached.');
      const a = this.note(source); const b = this.note(target);
      if (this.blocked(a.id, b.id)) fail('Relationship is already tracked, excluded, held, or awaiting review.');
      const current = this.vault.read(source); const other = this.vault.read(target);
      if (current.sha256 !== expected || other.sha256 !== targetExpected) fail('Conflict: a reviewed note changed.');
      if (hasLink(current.content, target)) fail('Target is already linked; preserve the existing user link.');
      const escaped = (x: string) => x.replace(/[\\`*_{}\[\]<>]/g, '\\$&');
      const addedBytes = Buffer.byteLength([escaped(reason), escaped(sourceQuote), escaped(targetQuote), target, relation].join('')) + 400;
      if (Buffer.byteLength(current.content) + addedBytes > REVIEW_LIMITS.bytes) fail('Related entry would exceed the full-body verification limit; leave this source for manual review.');
      if (!body(current.content).includes(sourceQuote) || !body(other.content).includes(targetQuote)) fail('Evidence must come from user body, not AI-managed relationship text.');
      const id = this.one('SELECT id FROM relations WHERE source_id=? AND target_id=?', a.id, b.id)?.id || randomUUID();
      this.db.prepare('INSERT OR REPLACE INTO relations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, a.id, b.id, 'pending_write', null, relation, reason, sourceQuote, targetQuote, expected, targetExpected, digest(body(current.content)), digest(body(other.content)), this.now());
      s.links++; this.saveRun(run); this.event('write_intent', { id, source, target }); return { id };
    });
    let saved;
    try {
      saved = this.tx(() => {
        if (this.one('SELECT state FROM relations WHERE id=?', operation.id)?.state !== 'pending_write') fail('Relationship state changed before write.');
        const result = this.vault.addRelated(source, target, expected, targetExpected, relation, reason, sourceQuote, targetQuote);
        this.db.prepare('UPDATE relations SET state=?,updated=? WHERE id=?').run('ai_proposed', this.now(), operation.id);
        this.event('write_complete', { id: operation.id, sha256: result.sha256 });
        return result;
      });
    } catch (e) {
      this.tx(() => { this.db.prepare("UPDATE relations SET state='needs_review' WHERE id=? AND state='pending_write'").run(operation.id); this.event('write_failed', { id: operation.id }); });
      throw e;
    }
    return { path: saved.path, sha256: saved.sha256, relationshipId: operation.id, backup: (saved as { backup?: string }).backup, verifyAndAckRequired: true };
  }
  ack(token: string, source: string, expected: string) {
    return this.tx(() => {
      const run = this.run(token); const s = this.source(run, source);
      if (s.reads[source] !== expected) fail('Read the final source revision before acknowledging.');
      const before = this.vault.metadata(source); const note = this.vault.read(source);
      if (note.sha256 !== expected || this.vault.metadata(source).stamp !== before.stamp) fail('Source changed after review.');
      const n = this.note(source);
      this.db.prepare('UPDATE notes SET stamp=?,sha=?,body_sha=?,content=?,size=?,pending=0 WHERE id=?').run(before.stamp, expected, digest(body(note.content)), note.content, before.size, n.id);
      this.index(n, note.content); this.reconcile(); s.done = true; this.saveRun(run);
      return { acknowledged: source, sha256: expected, remaining: run.sources.filter(x => !x.done).length };
    });
  }
  listRelations(offset = 0, limit = 50) {
    const rows = this.all(`SELECT r.*,a.path AS source,b.path AS target FROM relations r JOIN notes a ON a.id=r.source_id JOIN notes b ON b.id=r.target_id ORDER BY r.updated DESC,r.id LIMIT ? OFFSET ?`, Math.min(limit, 100), offset);
    return { relations: rows, next_offset: rows.length === Math.min(limit, 100) ? offset + rows.length : null };
  }
  feedback(id: string, state: string, until?: number) {
    if (!['confirmed', 'rejected', 'deferred', 'needs_review', 'reconsider'].includes(state)) fail('Unsupported feedback state.');
    if (until !== undefined && (!Number.isFinite(until) || until <= this.now())) fail('Defer-until must be a future timestamp.');
    return this.tx(() => {
      const r = this.one('SELECT * FROM relations WHERE id=?', id);
      if (!r) fail('Unknown relationship id.');
      this.db.prepare('UPDATE relations SET state=?,until_ms=?,updated=? WHERE id=?').run(state, state === 'deferred' ? until || null : null, this.now(), id);
      this.event('user_feedback', { id, state, until });
      return { id, state, noteUnchanged: true, message: 'Status is stored privately; existing Markdown is not deleted or rewritten.' };
    });
  }
}
