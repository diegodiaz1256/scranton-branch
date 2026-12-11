import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Clear a finished temp's hive folder (agents/<id>). What it learned outlives
 * it: Memory reads agents/<id>/memory.md for every agent in the registry,
 * archived temps included, so memory.md stays when it holds notes and the rest
 * (inbox, outbox, settings) goes. A memory that is only the empty template goes
 * too.
 *
 * The folder itself stays, empty: agents running now (the orchestrator, one
 * started in the office) list it in their sandbox's denyWrite
 * (hive.ts otherAgentDirs), and a missing path there makes Claude Code's
 * sandbox create and remove a placeholder on every Bash call, the race
 * that fails their calls ("bwrap: Can't find source path …").
 */
export function clearWorkerScratch(dir: string): void {
  let keep = false;
  try { keep = /^\s*[-*]\s+\S/m.test(readFileSync(join(dir, 'memory.md'), 'utf8')); } catch { /* no memory */ }
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!(keep && name === 'memory.md')) rmSync(join(dir, name), { recursive: true, force: true });
  }
}
