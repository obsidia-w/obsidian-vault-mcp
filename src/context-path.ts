import * as fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Vault, VaultError } from './vault.js';

const fail = (message: string): never => { throw new VaultError(message); };
const nofollow = fs.constants.O_NOFOLLOW;
const directory = fs.constants.O_DIRECTORY;

const fdPath = (fd: number, name?: string) => '/proc/self/fd/' + fd + (name ? '/' + name : '');
const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino;

export function canvasSupported() {
  return process.platform === 'linux' && fs.existsSync('/proc/self/fd') && !!nofollow && !!directory;
}

/** Open each component from an already-pinned, no-follow parent, never from a caller path. */
function pinnedDir(absolute: string) {
  let fd = fs.openSync('/', fs.constants.O_RDONLY | nofollow | directory);
  try {
    for (const name of absolute.split('/').filter(Boolean)) {
      const next = fs.openSync(fdPath(fd, name), fs.constants.O_RDONLY | nofollow | directory);
      fs.closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function checkCurrent(absolute: string, pinned: number) {
  const current = pinnedDir(absolute);
  try {
    if (!sameFile(fs.fstatSync(current, { bigint: true }), fs.fstatSync(pinned, { bigint: true }))) {
      fail('The vault directory changed. Nothing was exported.');
    }
  } finally { fs.closeSync(current); }
}

/** Return only a current regular file of the indexed identity/revision. */
export function readIndexedNote(vault: Vault, relative: string, stamp: string, sha: string) {
  if (!canvasSupported()) {
    if (vault.metadata(relative).stamp !== stamp) fail('Source changed.');
    const note = vault.read(relative);
    if (note.sha256 !== sha || vault.metadata(relative).stamp !== stamp) fail('Source changed.');
    return note.content;
  }

  const absolute = path.join(vault.root, vault.relative(relative));
  const parent = path.dirname(absolute);
  const fd = pinnedDir(parent);
  try {
    const filename = path.basename(absolute);
    const file = fs.openSync(fdPath(fd, filename), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | nofollow);
    try {
      const st = fs.fstatSync(file, { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || st.size > 1048576n) fail('Invalid source.');
      const isCurrent = (s: fs.BigIntStats) => [s.mtimeNs, s.ctimeNs, s.size, s.dev, s.ino].join(':') === stamp && s.nlink === 1n;
      if (!isCurrent(st)) fail('Source changed.');
      // One bounded allocation even if another local process grows the file while it is open.
      const bytes = Buffer.alloc(Number(st.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = fs.readSync(file, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      checkCurrent(parent, fd);
      if (length !== Number(st.size) || !isCurrent(fs.fstatSync(file, { bigint: true }))
          || !isCurrent(fs.lstatSync(fdPath(fd, filename), { bigint: true }))) fail('Source changed.');
      const payload = bytes.subarray(0, length);
      if (createHash('sha256').update(payload).digest('hex') !== sha) fail('Source changed.');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload);
    } finally { fs.closeSync(file); }
  } finally { fs.closeSync(fd); }
}

export function publishCanvas(vault: Vault, folder: string, name: string, contents: string, recheck: () => void) {
  if (vault.readOnly) fail('Canvas export is disabled for a read-only vault.');
  if (!canvasSupported()) fail('Canvas export currently requires Linux with /proc/self/fd.');
  const relative = vault.relative(folder + '/' + name, false);
  const absolute = path.join(vault.root, folder);
  let fd: number;
  try { fd = pinnedDir(absolute); } catch { return fail('The configured canvas folder must already exist and contain no symlinks.'); }
  const staged = fdPath(fd, '.obsidian-mcp-' + randomUUID() + '.tmp');
  const destination = fdPath(fd, name);
  let stageCreated = false;
  let published = false;
  let stageIdentity: fs.BigIntStats | undefined;
  try {
    checkCurrent(absolute, fd);
    const file = fs.openSync(staged, 'wx', 0o600);
    stageCreated = true;
    try {
      fs.writeFileSync(file, contents, 'utf8');
      fs.fsyncSync(file);
      stageIdentity = fs.fstatSync(file, { bigint: true });
    } finally { fs.closeSync(file); }
    recheck();
    checkCurrent(absolute, fd);
    if (!sameFile(stageIdentity, fs.lstatSync(staged, { bigint: true }))) fail('Canvas staging file changed.');
    fs.linkSync(staged, destination); // atomic publish to a new filename: no replacement, including dangling symlinks
    published = true;
    checkCurrent(absolute, fd);
    if (!sameFile(stageIdentity, fs.lstatSync(destination, { bigint: true }))) fail('Canvas destination changed.');
    return relative;
  } catch (error) {
    if (published && stageIdentity) {
      try {
        if (sameFile(stageIdentity, fs.lstatSync(destination, { bigint: true }))) fs.unlinkSync(destination);
      } catch { /* A concurrently removed or replaced file does not belong to us. */ }
    }
    throw error;
  } finally {
    try { if (stageCreated) fs.unlinkSync(staged); } finally { fs.closeSync(fd); }
  }
}
