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
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync
} from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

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
 *  link to someone's file included) is removed first, never written through.
 *  The new file is created exclusively, so a link put back in between makes
 *  the write fail instead of following it. */
export function writeOwnFile(p: string, content: string | Uint8Array, mode = 0o666): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;
  for (let attempt = 0; ; attempt++) {
    removeNoFollow(p);
    let fd: number;
    try { fd = openSync(p, flags, mode); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 2) continue;
      throw e;
    }
    try {
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    } finally { closeSync(fd); }
    return;
  }
}

const caseFold = process.platform === 'win32' || process.platform === 'darwin';
function realOrNull(p: string): string | null {
  // The JS walk as a fallback: the native call can refuse a \\wsl.localhost path.
  try { return realpathSync.native(p); } catch { /* next */ }
  try { return realpathSync(p); } catch { return null; }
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
  const real = realOrNull(p);
  const realBase = realOrNull(base);
  return !!real && !!realBase && isInsidePath(real, realBase);
}

/**
 * `base/segs...` as a chain of real folders: each step that is a link, a
 * junction or a file is removed (the link only, never what it points at) and
 * made a folder. `base` itself must be a real folder (it is never replaced).
 * Throws when the result does not resolve inside `base`.
 */
export function ownDirUnder(base: string, ...segs: string[]): string {
  try {
    if (lstatSync(base).isSymbolicLink()) throw new Error(`${base} is a link`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    mkdirSync(base, { recursive: true });
  }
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
  try { if (!isPlainFile(lstatSync(p))) return null; } catch { return null; }
  let fd: number;
  try { fd = openSync(p, constants.O_RDONLY | O_NOFOLLOW); } catch { return null; }
  try {
    if (!isPlainFile(fstatSync(fd))) return null;
    return readFileSync(fd, 'utf8');
  } catch { return null; } finally { closeSync(fd); }
}

/** readOwnFile off the main thread. */
export async function readOwnFileAsync(p: string): Promise<string | null> {
  let h: Awaited<ReturnType<typeof openAsync>>;
  try { h = await openAsync(p, constants.O_RDONLY | O_NOFOLLOW); } catch { return null; }
  try {
    if (!isPlainFile(await h.stat())) return null;
    // O_NOFOLLOW is 0 on Windows: the open followed a link if there was one.
    if (!O_NOFOLLOW) { try { if (lstatSync(p).isSymbolicLink()) return null; } catch { return null; } }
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
