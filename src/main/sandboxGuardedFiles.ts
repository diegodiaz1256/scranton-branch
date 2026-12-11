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
 * "… Can't get type of source …/hive/.mcp.json". Retrying worked.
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
import { lstatSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isPlainFile, ownFolder, writeOwnFile } from './noFollowFs';

export interface GuardedFile {
  /** Relative to the folder, `/`-separated. */
  path: string;
  content: string;
}

export const MCP_JSON: GuardedFile = { path: '.mcp.json', content: '{ "mcpServers": {} }\n' };
export const LAUNCH_JSON: GuardedFile = { path: '.claude/launch.json', content: '{ "version": "0.0.1", "configurations": [] }\n' };

/** For the office's own shared folders (the hive root, the palace). Never
 *  written into a project checkout or an agent's worktree (hive.ts
 *  guardSharedDirs says why). */
export const OFFICE_GUARDED_FILES: readonly GuardedFile[] = [MCP_JSON, LAUNCH_JSON];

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
    // Never through a link (an agent may write these folders): a plain file
    // with content stays; a link, a hard link or an empty placeholder is
    // replaced by our own, and a linked parent (.claude) by a real folder.
    let keep = false;
    try { const st = lstatSync(file); keep = isPlainFile(st) && st.size > 0; } catch { /* missing */ }
    if (keep) continue;
    try {
      const parent = dirname(file);
      if (parent !== dir) ownFolder(parent);
      writeOwnFile(file, f.content);
      written.push(f.path);
    } catch { /* next spawn */ }
  }
  return written;
}

/**
 * What Codex reads from its home (CODEX_HOME) that the office never writes
 * there: instructions (AGENTS.md, AGENTS.override.md), custom prompts, skills,
 * exec-policy rules, a hooks file and a .env. An agent's CODEX_HOME sits in
 * the hive, which every agent's shell may write, so these are removed on every
 * spawn: whatever is there came from someone else. Codex puts its own system
 * skills back into skills/ when it starts. The office's config.toml is
 * rewritten every spawn; auth.json and packages/ are checked separately.
 * The list follows Codex's documentation; the repo has not verified each name
 * against a live Codex.
 */
export const CODEX_HOME_FOREIGN: readonly string[] = ['AGENTS.md', 'AGENTS.override.md', 'prompts', 'skills', 'rules', 'hooks.json', '.env'];

/** One implementation of these, shared with the rest of main: noFollowFs.ts
 *  (never follows a link, a junction or a hard link someone else left). */
export { ownFolder, removeNoFollow, writeOwnFile } from './noFollowFs';
