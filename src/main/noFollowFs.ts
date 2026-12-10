/**
 * File operations for the main process inside folders an agent can write
 * (agents/<id>/, research/, lists/).
 *
 * The main process runs unsandboxed. An agent can put a symlink, a Windows
 * junction or a hard link where main expects one of its own files or folders
 * (`ln -s ~/.gemini outbox/.sent`, `ln ../B/memory.md identity.md`), and a
 * plain writeFileSync / renameSync / readFileSync then acts on the target:
 * main would write the agent's text anywhere the user can, or read the user's
 * files into a folder the agent reads. Everything here acts on the name, never
 * through it.
 *
 * removeNoFollow, ownFolder and writeOwnFile have the same names and meaning
 * as in sandboxGuardedFiles.ts (fix/sandbox-placeholder-race): when both land,
 * one of them can re-export the other.
 *
 * Checks and the operation that follows are two calls, so an agent racing the
 * main process can still swap a folder in between (Node has no openat or
 * renameat). Where the OS lets a single call refuse a link (O_NOFOLLOW and
 * O_EXCL on macOS/Linux) that is used; the rest narrows the window.
 */
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, writeSync
} from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

/** 0 where the OS has no such flag (Windows): the lstat check stands alone there. */
const O_NOFOLLOW: number = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

/**
 * Remove `p` without ever following a link: a link (a Windows junction
 * included) is unlinked, never emptied. Someone else's files could have put a
 * link where a folder of ours is wiped, pointing at the user's own folder.
 */
export function removeNoFollow(p: string): void {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(p); } catch { return; }
  if (st.isSymbolicLink()) {
    try { unlinkSync(p); } catch { rmdirSync(p); }
    return;
  }
  rmSync(p, { recursive: true, force: true });
}

/** A folder of the office's own inside an agent's folder: a link (or a file)
 *  left in its place is removed first, so nothing written into it lands
 *  elsewhere. */
export function ownFolder(p: string): void {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isDirectory()) removeNoFollow(p);
  } catch { /* missing */ }
  mkdirSync(p, { recursive: true });
}

/** Write a file of the office's own: whatever was at `p` (a symlink or a hard
 *  link to someone's file included) is replaced, never written through.
 *
 *  Same contract as writeOwnFile in sandboxGuardedFiles.ts (PR #300), done
 *  atomically: the content goes to a new temp file in the same folder
 *  (created exclusively, never through a link), then a rename puts it at `p`.
 *  A rename replaces a link without following it, and `p` is never missing
 *  in between (a crash leaves the old file, not none). A folder at `p` is
 *  removed first (a rename cannot replace one). */
export function writeOwnFile(p: string, content: string | Uint8Array, mode = 0o666): void {
  try { const st = lstatSync(p); if (st.isDirectory() && !st.isSymbolicLink()) removeNoFollow(p); } catch { /* missing */ }
  const tmp = join(dirname(p), `.${basename(p)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, mode);
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  try {
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } catch (e) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* best-effort */ }
    throw e;
  }
  closeSync(fd);
  try { renameWithRetry(tmp, p); } catch (e) {
    try { unlinkSync(tmp); } catch { /* best-effort */ }
    // Windows: a scanner or reader holding `p` refuses the replace (EPERM,
    // EBUSY). A plain file of our own there is rewritten in place instead;
    // anything else (a link) is not followed.
    const code = (e as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
      let plain = false;
      try { plain = isPlainFile(lstatSync(p)); } catch { /* missing */ }
      if (plain) { writeFileSync(p, buf, { mode }); return; }
    }
    throw e;
  }
}

const pause = (ms: number): void => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } };
function renameWithRetry(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try { renameSync(from, to); return; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || i >= 3 || !(code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) throw e;
      pause(20 * (i + 1));
    }
  }
}

/**
 * Append to a file of the office's own (a log). Never through a link or a
 * hard link: such a name is replaced by a new file holding `header` and the
 * text. A missing file is created the same way.
 */
export function appendOwnFile(p: string, text: string, header = ''): void {
  let st: ReturnType<typeof lstatSync> | null = null;
  try { st = lstatSync(p); } catch { /* missing */ }
  if (st && isPlainFile(st)) {
    let fd: number | null = null;
    try { fd = openSync(p, constants.O_WRONLY | constants.O_APPEND | O_NOFOLLOW); } catch { fd = null; }
    if (fd !== null) {
      try {
        const now = fstatSync(fd);
        if (isPlainFile(now) && sameFile(now, st)) {
          const buf = Buffer.from(text, 'utf8');
          let off = 0;
          while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
          return;
        }
      } finally { closeSync(fd); }
    }
  }
  writeOwnFile(p, header + text);
}

function sameFile(a: { ino: number; dev: number }, b: { ino: number; dev: number }): boolean {
  return a.ino === b.ino && a.dev === b.dev;
}

const caseFold = process.platform === 'win32' || process.platform === 'darwin';
/** Both real paths the same way: native for both, else the JS walk for
 *  both (the native call can refuse a \\wsl.localhost path, and the two can
 *  spell the same folder differently). */
function realPair(p: string, base: string): [string, string] | null {
  try { return [realpathSync.native(p), realpathSync.native(base)]; } catch { /* next */ }
  try { return [realpathSync(p), realpathSync(base)]; } catch { return null; }
}

/** `child` is `parent` or below it, both compared as given. */
export function isInsidePath(child: string, parent: string): boolean {
  const a = caseFold ? child.toLowerCase() : child;
  const b = caseFold ? parent.toLowerCase() : parent;
  const rel = relative(b, a);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** `p` is a real folder (not a link or junction) whose real path is inside
 *  `base`'s real path. Checks only; changes nothing. */
export function isOwnDir(p: string, base: string): boolean {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch { return false; }
  const pair = realPair(p, base);
  return !!pair && isInsidePath(pair[0], pair[1]);
}

/**
 * `base/segs...` as a chain of real folders: each step that is a link, a
 * junction or a file is removed (the link only, never what it points at) and
 * made a folder. `base` itself is trusted as it is (it may sit behind a link
 * the user made, like a hive root) and never replaced; created when missing.
 * Throws when the result does not resolve inside `base`.
 */
export function ownDirUnder(base: string, ...segs: string[]): string {
  mkdirSync(base, { recursive: true });
  let p = base;
  for (const s of segs) {
    p = join(p, s);
    ownFolder(p);
  }
  if (!isOwnDir(p, base)) throw new Error(`${p} resolves outside ${base}`);
  return p;
}

/** A regular file with no other name (a hard link to someone's file has two). */
export function isPlainFile(st: { isFile(): boolean; nlink: number }): boolean {
  return st.isFile() && st.nlink <= 1;
}

/**
 * Read `p` only when it is a plain file of its own: null for a link, a
 * junction, a hard link (nlink > 1), a folder or a missing file. Opened with
 * O_NOFOLLOW where the OS has it, then checked on the open file itself.
 */
export function readOwnFile(p: string): string | null {
  let before: ReturnType<typeof lstatSync>;
  try { before = lstatSync(p); if (!isPlainFile(before)) return null; } catch { return null; }
  let fd: number;
  try { fd = openSync(p, constants.O_RDONLY | O_NOFOLLOW); } catch { return null; }
  try {
    // The file opened is the one checked (O_NOFOLLOW is 0 on Windows: a link
    // swapped in between would open its target, another file).
    const st = fstatSync(fd);
    if (!isPlainFile(st) || !sameFile(st, before)) return null;
    return readFileSync(fd, 'utf8');
  } catch { return null; } finally { closeSync(fd); }
}

/** readOwnFile off the main thread. */
export async function readOwnFileAsync(p: string): Promise<string | null> {
  let h: Awaited<ReturnType<typeof openAsync>>;
  try { h = await openAsync(p, constants.O_RDONLY | O_NOFOLLOW); } catch { return null; }
  try {
    const st = await h.stat();
    if (!isPlainFile(st)) return null;
    // O_NOFOLLOW is 0 on Windows: the open followed a link if there was one.
    let named: ReturnType<typeof lstatSync>;
    try { named = lstatSync(p); } catch { return null; }
    if (!isPlainFile(named) || !sameFile(st, named)) return null;
    return await h.readFile('utf8');
  } catch { return null; } finally { await h.close(); }
}

/** Move `from` into `destDir` as `name` only while `destDir` is still a real
 *  folder inside `base`. A rename never follows `from` itself (a link moves as
 *  a link). False when the destination is not ours (nothing moved). */
export function renameInto(from: string, destDir: string, name: string, base: string): boolean {
  if (!isOwnDir(destDir, base)) return false;
  renameSync(from, join(destDir, name));
  return true;
}

/**
 * A request queue in a folder an agent writes (agents/<id>/team,
 * spawn-requests/…): its `*.json` names, sorted, when `dir` is a real folder
 * inside `base`. A link in place of the queue is removed (never what it
 * points at) and the queue reads as empty. Read each file with readOwnFile
 * and settle it with settleQueueFile.
 */
export function queueFiles(dir: string, base: string): string[] {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(dir); } catch { return []; }
  if (st.isSymbolicLink()) { try { removeNoFollow(dir); } catch { /* next pass */ } return []; }
  if (!isOwnDir(dir, base)) return [];
  try { return readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
}

/**
 * Move a handled request `dir/<name>` into `dir/<sub>` (.done, .failed) only
 * while that is a real folder inside `base` (a link left there is replaced
 * first). When it cannot be moved there, the request's name is removed (the
 * name only), so a poison file never loops and never lands elsewhere.
 */
export function settleQueueFile(dir: string, name: string, sub: string, base: string): void {
  const fp = join(dir, name);
  try {
    const rel = relative(base, dir);
    const target = ownDirUnder(base, ...(rel ? rel.split(sep) : []), sub);
    if (renameInto(fp, target, name, base)) return;
  } catch { /* below */ }
  try { removeNoFollow(fp); } catch { /* next pass */ }
}
