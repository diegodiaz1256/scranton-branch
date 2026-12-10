/**
 * Real files where Claude Code's sandbox would put placeholders.
 *
 * Claude Code's sandbox (bubblewrap on Linux and in a WSL floor) keeps some
 * configuration files read-only in every folder a sandboxed command may
 * write. When one of them is missing, each sandboxed Bash call creates an
 * empty placeholder, mounts it and removes it afterwards. In a folder several
 * agents (or one agent's parallel Bash calls) write, one call's cleanup
 * deletes the placeholder another call is about to mount, and that call fails
 * before it runs: "bwrap: Can't find source path …/palace/.claude/launch.json",
 * "… Can't get type of source …/worktrees/<id>/.mcp.json". Retrying worked.
 *
 * With the file really there the sandbox mounts it read-only and never
 * creates or removes it. The files written here are valid and inert: an
 * .mcp.json that declares no servers (agents get theirs through
 * --mcp-config) and a .claude/launch.json with no configurations.
 *
 * Which names Claude Code guards is not published as a list; these two are
 * the ones seen failing in the field (the hive root's .mcp.json was the first,
 * hive.ts ensureHive). Add a name here when a log shows another one.
 */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface GuardedFile {
  /** Relative to the folder, `/`-separated. */
  path: string;
  content: string;
}

export const MCP_JSON: GuardedFile = { path: '.mcp.json', content: '{ "mcpServers": {} }\n' };
export const LAUNCH_JSON: GuardedFile = { path: '.claude/launch.json', content: '{ "version": "0.0.1", "configurations": [] }\n' };

/** For the office's own shared folders (the hive root, the palace). */
export const OFFICE_GUARDED_FILES: readonly GuardedFile[] = [MCP_JSON, LAUNCH_JSON];

/** For an agent's worktree: a checkout of the human's project, so only what
 *  was seen failing there (a launch.json would be read as the project's own
 *  preview configuration). */
export const WORKTREE_GUARDED_FILES: readonly GuardedFile[] = [MCP_JSON];

/**
 * Write each file into `dir` where it is missing or empty (an empty one is a
 * placeholder a sandbox left behind). A file with content is never touched.
 * `dir` itself must exist: nothing is created for a folder that is not there.
 * Returns the relative paths written. Best effort: an error skips that file.
 */
export function ensureGuardedFiles(dir: string, files: readonly GuardedFile[]): string[] {
  try { if (!statSync(dir).isDirectory()) return []; } catch { return []; }
  const written: string[] = [];
  for (const f of files) {
    const file = join(dir, ...f.path.split('/'));
    let size = -1;
    try { size = statSync(file).size; } catch { /* missing */ }
    if (size > 0) continue;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, f.content, 'utf8');
      written.push(f.path);
    } catch { /* next spawn */ }
  }
  return written;
}
