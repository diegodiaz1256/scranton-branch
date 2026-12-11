/**
 * The `.gitignore` main keeps in each agent's folder, so `mempalace mine` and
 * the hive's git history skip what is not memory: the Claude Code hooks config
 * (a large JSON blob that swamps the wake-up digest), the cursor, raw
 * inbox/outbox message JSON, and a Codex worker's private CODEX_HOME (which
 * once took the hive's .git to 7.5GB; see hive.ts). One copy, used by hive.ts
 * when an agent spawns and by memory.ts on every mine cycle.
 */
import { join } from 'node:path';
import { readOwnFile, writeOwnFile } from './noFollowFs';

export const MINE_IGNORE_LINES: readonly string[] = ['settings.json', 'cursor.json', 'inbox/', 'outbox/', '.codex/'];

/** Idempotently ensure `<agentDir>/.gitignore` excludes the non-memory files.
 *  Writes only the missing lines (append-only), so it is safe every cycle.
 *  The agent can write its folder: a link or hard link in place of the file
 *  is neither read nor written through (noFollowFs.ts). */
export function ensureMineIgnore(agentDir: string): void {
  const path = join(agentDir, '.gitignore');
  const existing = readOwnFile(path) ?? '';
  const have = new Set(existing.split('\n').map((l) => l.trim()));
  const missing = MINE_IGNORE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return; // already covered — don't rewrite every cycle
  const prefix = existing && !existing.endsWith('\n') ? existing + '\n' : existing;
  try { writeOwnFile(path, prefix + missing.join('\n') + '\n'); } catch { /* best-effort */ }
}
