/**
 * Files an agent CLI loads as instructions, removed from the shared folders
 * every agent writes (research/, lists/).
 *
 * The god works with the office as its folder. Claude Code picks up a nested
 * CLAUDE.md and a nested .claude/ (skills, commands, agents) when it reads
 * files below it, and Gemini CLI a nested GEMINI.md / .gemini/: a worker that
 * writes research/x/CLAUDE.md or research/x/.claude/skills/evil/SKILL.md
 * would speak to the god as its own instructions. The main process renames
 * those names out of the way (a link included: the link moves, never what it
 * points at), keeping the content for the human to look at. Links to folders
 * are never walked into. No Electron, so node:test can run it.
 */
import type { Dirent } from 'node:fs';
import { lstat, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

/** Compared case-insensitively: on macOS and Windows `claude.md` opens as CLAUDE.md. */
export const CONTEXT_FILE_NAMES: readonly string[] = [
  'CLAUDE.md', 'CLAUDE.local.md', '.claude',
  'AGENTS.md', 'AGENTS.override.md', '.codex',
  'GEMINI.md', '.gemini',
  'QWEN.md', '.qwen', 'CRUSH.md', '.cursor'
];
const WANTED = new Set(CONTEXT_FILE_NAMES.map((n) => n.toLowerCase()));
/** Never walked into: big, and not where the god reads deliverables. */
const SKIP_DIRS = new Set(['.git', 'node_modules']);
/**
 * At the top of a swept folder, `.claude` is not moved as a whole: Claude
 * Code's sandbox mounts a placeholder `.claude/launch.json` in every folder a
 * sandboxed command may write (sandboxGuardedFiles.ts), and moving it brings
 * back the bwrap placeholder race. Everything else in that `.claude` goes.
 */
const TOP_KEEP: Record<string, readonly string[]> = { '.claude': ['launch.json'] };

/** The same names as Claude Code permission patterns below a folder
 *  (`**` also matches no folder at all): a file, or anything in a folder. */
export function contextDenyPatterns(): string[] {
  return CONTEXT_FILE_NAMES.map((n) => (n.startsWith('.') ? `**/${n}/**` : `**/${n}`));
}

/** What a swept name becomes; no CLI loads it. */
export const QUARANTINE_SUFFIX = '.quarantined';

export interface SweepResult { moved: string[]; truncated: boolean }

/**
 * Rename every CONTEXT_FILE_NAMES entry below each of `dirs` (any depth up to
 * `maxDepth`, `maxEntries` looked at in all) to `<name>.quarantined`
 * (`.quarantined-2`… when taken). A missing folder is skipped; a folder that
 * is itself a link is not walked, nor are .git and node_modules. `truncated`
 * says the limits stopped the walk (something deeper was not looked at). Off the main thread (research/ can be big,
 * and on a WSL floor every call crosses \\wsl.localhost). Best effort: an
 * error skips that entry.
 */
export async function sweepContextFiles(dirs: readonly string[], opts: { maxDepth?: number; maxEntries?: number } = {}): Promise<SweepResult> {
  const { maxDepth = 12, maxEntries = 50_000 } = opts;
  const moved: string[] = [];
  let seen = 0;
  let truncated = false;
  const quarantine = async (p: string, dir: string, name: string): Promise<void> => {
    const to = await freeName(dir, name);
    if (to) { try { await rename(p, to); moved.push(p); } catch { /* next sweep */ } }
  };
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) { truncated = true; return; }
    let entries: Dirent[];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > maxEntries) { truncated = true; return; }
      const p = join(dir, e.name);
      const lower = e.name.toLowerCase();
      if (WANTED.has(lower)) {
        const keep = depth === 0 && e.isDirectory() ? TOP_KEEP[lower] : undefined;
        if (!keep) { await quarantine(p, dir, e.name); continue; }
        // A real folder here (Dirent types come from lstat): its contents go,
        // the sandbox's placeholder stays.
        let inner: Dirent[] = [];
        try { inner = await readdir(p, { withFileTypes: true }); } catch { /* gone */ }
        for (const i of inner) {
          if (keep.includes(i.name.toLowerCase()) && i.isFile()) continue;
          await quarantine(join(p, i.name), p, i.name);
        }
        continue;
      }
      // Dirent types come from lstat: a link (a junction included) is not a
      // directory here, so it is never walked into.
      if (e.isDirectory() && !SKIP_DIRS.has(lower)) await walk(p, depth + 1);
    }
  };
  for (const d of dirs) {
    try { const st = await lstat(d); if (!st.isDirectory() || st.isSymbolicLink()) continue; } catch { continue; }
    await walk(d, 0);
  }
  return { moved, truncated };
}

async function freeName(dir: string, name: string): Promise<string | null> {
  for (let i = 1; i < 100; i++) {
    const p = join(dir, `${name}${QUARANTINE_SUFFIX}${i === 1 ? '' : `-${i}`}`);
    try { await lstat(p); } catch { return p; }
  }
  return null;
}
