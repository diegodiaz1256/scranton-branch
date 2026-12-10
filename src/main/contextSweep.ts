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
  'GEMINI.md', '.gemini'
];
const WANTED = new Set(CONTEXT_FILE_NAMES.map((n) => n.toLowerCase()));

/** The same names as Claude Code permission patterns below a folder
 *  (`**` also matches no folder at all): a file, or anything in a folder. */
export function contextDenyPatterns(): string[] {
  return CONTEXT_FILE_NAMES.map((n) => (n.startsWith('.') ? `**/${n}/**` : `**/${n}`));
}

/** What a swept name becomes; no CLI loads it. */
export const QUARANTINE_SUFFIX = '.quarantined';

export interface SweepResult { moved: string[] }

/**
 * Rename every CONTEXT_FILE_NAMES entry below each of `dirs` (any depth up to
 * `maxDepth`, `maxEntries` looked at in all) to `<name>.quarantined`
 * (`.quarantined-2`… when taken). A missing folder is skipped; a folder that
 * is itself a link is not walked. Off the main thread (research/ can be big,
 * and on a WSL floor every call crosses \\wsl.localhost). Best effort: an
 * error skips that entry.
 */
export async function sweepContextFiles(dirs: readonly string[], opts: { maxDepth?: number; maxEntries?: number } = {}): Promise<SweepResult> {
  const { maxDepth = 12, maxEntries = 50_000 } = opts;
  const moved: string[] = [];
  let seen = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || seen >= maxEntries) return;
    let entries: Dirent[];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > maxEntries) return;
      const p = join(dir, e.name);
      if (WANTED.has(e.name.toLowerCase())) {
        const to = await freeName(dir, e.name);
        if (to) { try { await rename(p, to); moved.push(p); } catch { /* next sweep */ } }
        continue;
      }
      // Dirent types come from lstat: a link (a junction included) is not a
      // directory here, so it is never walked into.
      if (e.isDirectory()) await walk(p, depth + 1);
    }
  };
  for (const d of dirs) {
    try { const st = await lstat(d); if (!st.isDirectory() || st.isSymbolicLink()) continue; } catch { continue; }
    await walk(d, 0);
  }
  return { moved };
}

async function freeName(dir: string, name: string): Promise<string | null> {
  for (let i = 1; i < 100; i++) {
    const p = join(dir, `${name}${QUARANTINE_SUFFIX}${i === 1 ? '' : `-${i}`}`);
    try { await lstat(p); } catch { return p; }
  }
  return null;
}
