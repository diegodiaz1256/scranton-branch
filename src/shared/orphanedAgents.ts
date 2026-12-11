/**
 * Agents the startup migration archived (archiveOrphanedAgents in main: an
 * `archived:false` registry entry with no live terminal) that the renderer's
 * roster never knew about. A hire whose start outlived the spawn watchdog ran
 * without a card, so after a restart it was archived in the registry but shown
 * nowhere, and could not be reopened. These become entries of the renderer's
 * archived list (Manager -> Agents -> Archived), where Reopen brings them back.
 *
 * Pure, so it is unit-tested without Electron.
 */

/** What the renderer needs to show and reopen one of them. */
export interface OrphanedAgentCard {
  id: string;
  name: string;
  provider?: string;
  cwd: string;
  role?: string;
  /** Set when `cwd` is one of the app's isolated worktrees, so Reopen
   *  re-enters it instead of treating it as a plain folder. */
  worktreePath?: string;
}

/** True when `p` is inside `root` (either slash, case-insensitive: the app's
 *  worktrees live under its own home, so a false match is not a concern). */
function under(p: string, root: string): boolean {
  const n = (x: string): string => x.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const r = n(root);
  return !!r && n(p).startsWith(`${r}/`);
}

/** The registry fields this reads (a subset of RegistryAgent in main/hive.ts). */
export interface OrphanRegistryEntry {
  name?: string;
  provider?: string;
  cwd?: string;
  role?: string;
  archived?: boolean;
  isGod?: boolean;
  isAssistant?: boolean;
  supersededBy?: string;
  temp?: unknown;
  cwdValid?: boolean;
}

/**
 * @param agents  the registry's agents, by id
 * @param orphaned the ids archived at this boot because no terminal owned them
 * @param known   ids already on the renderer's roster (active, archived or restorable)
 * @param worktreesRoot where the app makes isolated worktrees (<harnessHome>/worktrees)
 */
export function orphanedAgentCards(
  agents: Record<string, OrphanRegistryEntry>,
  orphaned: readonly string[],
  known: ReadonlySet<string>,
  worktreesRoot?: string
): OrphanedAgentCard[] {
  const out: OrphanedAgentCard[] = [];
  for (const id of orphaned) {
    const a = agents[id];
    if (!a || known.has(id)) continue;
    // Still archived (nothing reopened it meanwhile), a regular agent (a temp's
    // hiring ended with the session; god and the assistant are never cards
    // here), not replaced by a re-hire, and with a folder to reopen in.
    if (!a.archived || a.isGod || a.isAssistant || a.supersededBy || a.temp) continue;
    if (typeof a.cwd !== 'string' || !a.cwd || a.cwdValid === false) continue;
    out.push({
      id,
      name: typeof a.name === 'string' && a.name.trim() ? a.name : id,
      ...(typeof a.provider === 'string' ? { provider: a.provider } : {}),
      cwd: a.cwd,
      ...(typeof a.role === 'string' && a.role.trim() ? { role: a.role } : {}),
      ...(worktreesRoot && under(a.cwd, worktreesRoot) ? { worktreePath: a.cwd } : {})
    });
  }
  return out;
}
