import * as fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isMap, parseDocument } from 'yaml';

export class VaultError extends Error {}
const fail = (message: string): never => { throw new VaultError(message); };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 10000;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
export type Note = { path: string; content: string; sha256: string };
export type Options = { readOnly?: boolean; dailyFolder?: string; timeZone?: string };

/** A single-user vault boundary. Local OS users and sync tools must be trusted. */
export class Vault {
  readonly root: string;
  readonly readOnly: boolean;
  readonly dailyFolder: string;
  readonly timeZone: string;
  constructor(root: string, options: Options = {}) {
    if (!path.isAbsolute(root)) fail('VAULT_PATH must be an absolute directory path.');
    this.root = fs.realpathSync(root);
    if (!fs.statSync(this.root).isDirectory() || this.root === path.parse(this.root).root)
      fail('Choose a dedicated vault directory, not a filesystem root.');
    this.readOnly = options.readOnly ?? true;
    this.dailyFolder = options.dailyFolder ?? 'Daily';
    this.relative(this.dailyFolder, false);
    this.timeZone = options.timeZone ?? 'Asia/Seoul';
    new Intl.DateTimeFormat('en', { timeZone: this.timeZone }).format();
  }
  relative(input: string, note = true): string {
    if (typeof input !== 'string' || input.length > 500 || !input || path.isAbsolute(input) ||
        /[\\\x00-\x1f\x7f:*?"<>|#\[\]%]/u.test(input)) fail('Use a vault-relative path with forward slashes.');
    const parts = input.split('/');
    if (parts.some(p => !p || p.startsWith('.') || p.trim() !== p || p.endsWith('.'))) fail('Hidden, empty, or traversal path segments are forbidden.');
    if (note && !input.endsWith('.md')) fail('Only .md notes are supported.');
    return parts.join('/');
  }
  private internal(name: string): string {
    const p = path.join(this.root, name);
    try { fs.mkdirSync(p, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const stat = fs.lstatSync(p);
    if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(p) !== p) fail('Unsafe internal storage directory.');
    return p;
  }
  private resolve(input: string, note = true, parents = false): string {
    const rel = this.relative(input, note);
    const parts = rel.split('/');
    let current = this.root;
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      let st: fs.Stats;
      try { st = fs.lstatSync(current); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        if (i < parts.length - 1 && parents) { fs.mkdirSync(current, { mode: 0o700 }); st = fs.lstatSync(current); }
        else if (i === parts.length - 1) return current;
        else throw Object.assign(new VaultError('Parent folder does not exist.'), { code: 'ENOENT' });
      }
      if (st!.isSymbolicLink()) fail('Symbolic links are forbidden inside the vault.');
      if (i < parts.length - 1 && !st!.isDirectory()) fail('A path component is not a directory.');
      if (st!.isFile() && st!.nlink !== 1) fail('Hard-linked notes are forbidden.');
      if (!st!.isFile() && !st!.isDirectory()) fail('Special files are forbidden.');
      if (!fs.realpathSync(current).startsWith(this.root + path.sep)) fail('Path escaped vault.');
    }
    return current;
  }
  read(input: string): Note {
    const p = this.resolve(input);
    const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BYTES) fail('Note must be a regular, unlinked file of at most 1 MiB.');
      const buffer = fs.readFileSync(fd);
      if (buffer.byteLength > MAX_BYTES) fail('Note exceeds 1 MiB.');
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer); }
      catch { return fail('Note is not valid UTF-8.'); }
      return { path: input, content, sha256: hash(content) };
    } finally { fs.closeSync(fd); }
  }
  private writeLock<T>(fn: () => T): T {
    if (this.readOnly) fail('Writes are disabled. Set READ_ONLY=false explicitly.');
    const lock = path.join(this.root, '.obsidian-mcp-lock');
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') fail('Vault is busy or has a stale .obsidian-mcp-lock. See README recovery steps.'); throw e; }
    try { return fn(); } finally { fs.rmdirSync(lock); }
  }
  private checkContent(content: string) {
    if (Buffer.byteLength(content) > MAX_BYTES || content.includes('\0')) fail('Content must be UTF-8 text of at most 1 MiB, without NUL.');
  }
  private backup(note: Note): string {
    const dir = this.internal('.obsidian-mcp-backups');
    const id = `${Date.now()}-${randomUUID()}.json`;
    fs.writeFileSync(path.join(dir, id), JSON.stringify({ ...note, savedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
    return id;
  }
  private save(input: string, content: string, previous?: Note): Note & { backup?: string } {
    this.checkContent(content);
    const dest = this.resolve(input, true, true);
    const tmp = path.join(path.dirname(dest), `.obsidian-mcp-${randomUUID()}.tmp`);
    let backup: string | undefined;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      if (previous) {
        if (this.read(input).sha256 !== previous.sha256) fail('Conflict: note changed during edit. Read it again.');
        backup = this.backup(previous);
        // A second check narrows the external-editor race; this is not an OS sandbox.
        if (this.read(input).sha256 !== previous.sha256) fail('Conflict: note changed during backup.');
        fs.renameSync(tmp, dest);
      } else {
        fs.linkSync(tmp, dest); // exclusive publication: never overwrite an existing note
      }
    } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
    return { path: input, content, sha256: hash(content), ...(backup ? { backup } : {}) };
  }
  create(input: string, content: string) { return this.writeLock(() => this.save(input, content)); }
  private edit(input: string, expected: string, fn: (content: string) => string) {
    return this.writeLock(() => {
      const old = this.read(input);
      if (old.sha256 !== expected) fail('Conflict: expected_sha256 is stale. Read the note again.');
      const content = fn(old.content);
      return content === old.content ? old : this.save(input, content, old);
    });
  }
  append(input: string, content: string, expected: string) {
    return this.edit(input, expected, old => old + (old && !old.endsWith('\n') ? '\n' : '') + content);
  }
  updateSection(input: string, heading: string, content: string, expected: string) {
    if (!heading.trim() || /[\r\n]/.test(heading)) fail('heading must be a single nonempty heading title.');
    return this.edit(input, expected, old => {
      const eol = old.includes('\r\n') ? '\r\n' : '\n';
      const lines = old.replace(/\r\n/g, '\n').split('\n');
      const headings: { line: number; level: number; title: string }[] = [];
      let fence = ''; let fenceLength = 0; let frontmatter = lines[0] === '---';
      for (let i = 0; i < lines.length; i++) {
        if (frontmatter) { if (i > 0 && /^(---|\.\.\.)$/.test(lines[i])) frontmatter = false; continue; }
        const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
        if (f) {
          if (!fence) { fence = f[1][0]; fenceLength = f[1].length; }
          else if (f[1][0] === fence && f[1].length >= fenceLength && !f[2].trim()) fence = '';
          continue;
        }
        if (fence) continue;
        const h = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
        if (h) headings.push({ line: i, level: h[1].length, title: h[2] });
      }
      const found = headings.filter(h => h.title === heading);
      if (found.length !== 1) fail('Heading must occur exactly once outside code blocks (ATX # headings only).');
      const start = found[0];
      const end = headings.find(h => h.line > start.line && h.level <= start.level)?.line ?? lines.length;
      const body = content.replace(/\r\n/g, '\n').replace(/\n*$/, '').split('\n');
      return [...lines.slice(0, start.line + 1), ...body, '', ...lines.slice(end)].join(eol);
    });
  }
  rename(from: string, to: string, expected: string) {
    return this.writeLock(() => {
      if (from === to) fail('Source and destination must differ.');
      const old = this.read(from);
      if (old.sha256 !== expected) fail('Conflict: expected_sha256 is stale.');
      const src = this.resolve(from); const dest = this.resolve(to, true, true);
      if (fs.existsSync(dest)) fail('Destination already exists; overwrite is forbidden.');
      const backup = this.backup(old);
      fs.linkSync(src, dest);
      try { fs.unlinkSync(src); } catch (e) { fs.unlinkSync(dest); throw e; }
      return { from, to, sha256: old.sha256, backup, warning: 'Incoming links are not rewritten. Run find_backlinks before renaming and update affected notes explicitly.' };
    });
  }
  list(folder = '', offset = 0, limit = 100) {
    const all = this.scan(folder);
    return { notes: all.notes.slice(offset, offset + limit), total: all.notes.length, next_offset: offset + limit < all.notes.length ? offset + limit : null, skipped: all.skipped };
  }
  metadata(input: string) {
    const p = this.resolve(input);
    const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(MAX_BYTES)) fail('Note must be a regular, unlinked file of at most 1 MiB.');
      return { path: input, size: Number(st.size), modified_at: new Date(Number(st.mtimeNs / 1000000n)).toISOString(),
        stamp: `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.dev}:${st.ino}` };
    } finally { fs.closeSync(fd); }
  }
  listMetadata(folder = '', offset = 0, limit = 100) {
    const all = this.scan(folder); const skipped = [...all.skipped];
    const notes = all.notes.slice(offset, offset + limit).flatMap(file => {
      try { return [this.metadata(file)]; } catch { skipped.push(file); return []; }
    });
    return { notes, total: all.notes.length, next_offset: offset + limit < all.notes.length ? offset + limit : null, skipped };
  }
  folders(folder = '', offset = 0, limit = 100) {
    const all = this.scan(folder);
    return { folders: all.folders.slice(offset, offset + limit), total: all.folders.length, next_offset: offset + limit < all.folders.length ? offset + limit : null, skipped: all.skipped };
  }
  private scan(folder = '') {
    const base = folder ? this.resolve(folder, false) : this.root;
    const notes: string[] = []; const folders: string[] = []; const skipped: string[] = [];
    let count = 0;
    const walk = (dir: string, rel: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (++count > MAX_ENTRIES) fail('Scan exceeds 10000 entries. Narrow the folder.');
        if (ent.name.startsWith('.')) continue;
        const child = rel ? `${rel}/${ent.name}` : ent.name;
        try { this.relative(child, false); } catch { skipped.push(child); continue; }
        if (ent.isSymbolicLink()) { skipped.push(child); continue; }
        if (ent.isDirectory()) { folders.push(child); walk(this.resolve(child, false), child); }
        else if (ent.isFile() && ent.name.endsWith('.md')) notes.push(child);
      }
    };
    walk(base, folder);
    return { notes: notes.sort(), folders: folders.sort(), skipped };
  }
  private scanContents(folder = '') {
    const all = this.scan(folder); const notes: Note[] = []; const skipped = [...all.skipped];
    let bytes = 0;
    for (const file of all.notes) {
      let note: Note;
      try { note = this.read(file); } catch { skipped.push(file); continue; }
      bytes += Buffer.byteLength(note.content);
      if (bytes > MAX_SCAN_BYTES) fail('Scan exceeds 64 MiB. Narrow the folder.');
      notes.push(note);
    }
    return { notes, skipped };
  }
  search(query: string, folder = '', offset = 0, limit = 50) {
    const { notes, skipped } = this.scanContents(folder); const q = query.toLocaleLowerCase();
    const matches = notes.filter(n => n.path.toLocaleLowerCase().includes(q) || n.content.toLocaleLowerCase().includes(q));
    return { matches: matches.slice(offset, offset + limit).map(n => {
      const at = Math.max(0, n.content.toLocaleLowerCase().indexOf(q));
      return { path: n.path, sha256: n.sha256, excerpt: n.content.slice(Math.max(0, at - 80), at + 240) };
    }), total: matches.length, next_offset: offset + limit < matches.length ? offset + limit : null, skipped };
  }
  link(from: string, to: string, expected: string, label?: string, reason?: string) {
    this.relative(from); this.relative(to);
    if (from === to) fail('Self-links are not supported.');
    this.read(to);
    if (label && /[\[\]|\r\n]/.test(label)) fail('Invalid link label.');
    if (reason !== undefined && (!reason.trim() || reason.length > 500 || /[\x00-\x1f\x7f]/.test(reason)))
      fail('Link reason must be one nonempty line of at most 500 characters.');
    const link = `[[${to.slice(0, -3)}${label ? '|' + label : ''}]]`;
    return this.edit(from, expected, old => {
      // Canonical vault-root wiki targets are independent of alias and heading.
      // Ignore fenced code, inline code and HTML comments when checking duplicates.
      let fence = ''; let length = 0;
      const visible = old.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/).filter(line => {
        const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (match) {
          if (!fence) { fence = match[1][0]; length = match[1].length; }
          else if (match[1][0] === fence && match[1].length >= length && !match[2].trim()) fence = '';
          return false;
        }
        return !fence;
      }).join('\n').replace(/(`+)[\s\S]*?\1/g, '');
      const duplicate = [...visible.matchAll(/\[\[([^\]]+)\]\]/g)].some(m =>
        m[1].split('|')[0].split('#')[0].trim().replace(/\.md$/, '') === to.slice(0, -3));
      if (duplicate) return old;
      const eol = old.includes('\r\n') ? '\r\n' : '\n';
      const plainReason = reason?.trim().replace(/[\\`*_{}\[\]<>]/g, '\\$&');
      const line = plainReason ? `- ${link} — ${plainReason}` : link;
      return old + (old.endsWith('\n') || !old ? '' : eol) + line + eol;
    });
  }
  addRelated(from: string, to: string, expected: string, targetExpected: string,
      relation: string, reason: string, sourceQuote: string, targetQuote: string) {
    this.relative(from); this.relative(to);
    if (from === to) fail('Self-links are not supported.');
    if (!['선행 개념', '설명 확장', '적용·예시', '비교', '근거·반례'].includes(relation)) fail('Unknown relationship type.');
    for (const value of [reason, sourceQuote, targetQuote]) {
      if (!value.trim() || value.length > 500 || /[\x00-\x1f\x7f]/.test(value)) fail('Reasons and evidence must be nonempty single lines of at most 500 characters.');
    }
    const target = this.read(to);
    if (target.sha256 !== targetExpected) fail('Conflict: target changed after review.');
    if (!target.content.includes(targetQuote)) fail('Target evidence is not present in the current note.');
    return this.edit(from, expected, old => {
      if (!old.includes(sourceQuote)) fail('Source evidence is not present in the current note.');
      const start = '<!-- obsidian-mcp:related:start -->';
      const end = '<!-- obsidian-mcp:related:end -->';
      const starts = [...old.matchAll(/<!-- obsidian-mcp:related:start -->/g)];
      const ends = [...old.matchAll(/<!-- obsidian-mcp:related:end -->/g)];
      if (starts.length !== ends.length || starts.length > 1 || (starts.length && starts[0].index! >= ends[0].index!))
        fail('Managed markers are missing, duplicated, or reversed. Repair the boundaries first.');
      // Reject markers in code examples or inline text instead of changing an ambiguous region.
      let fence = ''; let fenceLength = 0;
      for (const line of old.split(/\r?\n/)) {
        const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (f) {
          if (!fence) { fence = f[1][0]; fenceLength = f[1].length; }
          else if (f[1][0] === fence && f[1].length >= fenceLength && !f[2].trim()) fence = '';
        }
        if ((line.includes(start) || line.includes(end)) && (fence || (line !== start && line !== end)))
          fail('Managed markers must be standalone lines outside code blocks.');
      }
      if (!starts.length && fence) fail('Close the unfinished code block before adding related notes.');
      if (starts.length) {
        const close = ends[0].index!;
        if (close + end.length < old.length && !/^[\r\n]/.test(old.slice(close + end.length))) fail('Managed end marker is not standalone.');
      }
      // Preserve existing user links, including those outside the managed area.
      const visible = old.replace(/<!--[\s\S]*?-->/g, '').replace(/(`{3,}|~{3,})[\s\S]*?\1/g, '').replace(/(`+)[^\n]*?\1/g, '');
      const duplicate = [...visible.matchAll(/\[\[([^\]]+)\]\]/g)].some(m =>
        m[1].split('|')[0].split('#')[0].trim().replace(/\.md$/, '') === to.slice(0, -3));
      if (duplicate) return old;
      if (this.read(to).sha256 !== targetExpected) fail('Conflict: target changed during review.');
      const eol = old.includes('\r\n') ? '\r\n' : '\n';
      const plain = (value: string) => value.replace(/[\\`*_{}\[\]<>]/g, '\\$&');
      const entry = [`- [[${to.slice(0, -3)}]]`, `  - 관계: ${relation}`, `  - 이유: ${plain(reason)}`,
        `  - 근거: 현재 본문 “${plain(sourceQuote)}” · 대상 본문 “${plain(targetQuote)}”`, '  - 상태: AI 제안', ''].join(eol);
      if (!starts.length) return old + (old && !old.endsWith('\n') ? eol : '') + eol + start + eol + '## 관련 노트' + eol + eol + entry + end + eol;
      const pos = ends[0].index!;
      return old.slice(0, pos) + entry + old.slice(pos);
    });
  }
  backlinks(target: string, folder = '', offset = 0, limit = 50) {
    this.read(target);
    const { notes, skipped } = this.scanContents(folder);
    const allPaths = this.scan().notes;
    const exact = target.slice(0, -3); const basename = path.posix.basename(exact);
    const uniqueBasename = allPaths.filter(p => path.posix.basename(p, '.md') === basename).length === 1;
    const matches: { path: string; links: string[] }[] = [];
    for (const note of notes) {
      const links: string[] = [];
      // Lightweight lexical link scan; see README limitations for code/comments and aliases.
      for (const m of note.content.matchAll(/\[\[([^\]]+)\]\]|\[[^\]]*\]\(([^)]+)\)/g)) {
        let raw = (m[1] ?? m[2]).split('|')[0].split('#')[0].trim();
        if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
        try { raw = decodeURIComponent(raw); } catch { continue; }
        raw = raw.replace(/\.md$/, '');
        const relative = path.posix.normalize(path.posix.join(path.posix.dirname(note.path), raw));
        const hit = m[1] ? raw === exact || relative === exact || (raw === basename && uniqueBasename) : relative === exact;
        if (hit) links.push(m[0]);
      }
      if (links.length) matches.push({ path: note.path, links });
    }
    return { matches: matches.slice(offset, offset + limit), total: matches.length, next_offset: offset + limit < matches.length ? offset + limit : null, skipped, lexical_scan: true };
  }
  tags(input: string, tags: string[], expected: string) {
    if (tags.some(t => !/^[\p{L}\p{N}_\/-]+$/u.test(t) || /^\d+$/.test(t))) fail('Invalid Obsidian tag. Omit #; use letters, numbers, _, -, /.');
    return this.edit(input, expected, old => {
      const eol = old.includes('\r\n') ? '\r\n' : '\n';
      const unique = [...new Set(tags)];
      if (/^---\r?\n/.test(old)) {
        const match = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/.exec(old);
        if (!match) fail('Unclosed YAML frontmatter.');
        const doc = parseDocument(match![1]);
        if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) fail('Invalid YAML frontmatter.');
        try { doc.set('tags', unique); } catch { return fail('Frontmatter must be a YAML mapping.'); }
        return `---${eol}${doc.toString().replace(/\n/g, eol)}---${eol}` + old.slice(match![0].length);
      }
      return `---${eol}tags: ${JSON.stringify(unique)}${eol}---${eol}` + old;
    });
  }
  daily(date: string | undefined, action: 'get' | 'create' | 'append', content = '', expected?: string) {
    const parts = new Intl.DateTimeFormat('en', { timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts();
    const value = (t: string) => parts.find(p => p.type === t)!.value;
    const day = date ?? `${value('year')}-${value('month')}-${value('day')}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) fail('Use a real date in YYYY-MM-DD format.');
    const file = `${this.dailyFolder}/${day}.md`;
    if (action === 'get') return this.read(file);
    if (action === 'append') { if (!expected) fail('expected_sha256 is required for append.'); return this.append(file, content, expected!); }
    return this.writeLock(() => {
      try { return this.read(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      return this.save(file, `# ${day}\n\n## 오늘 할 일\n\n- [ ] \n\n## 기록\n\n${content}\n\n## 회고\n\n`);
    });
  }
}
