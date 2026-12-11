import type { Agent } from './store';

/** Starts that outlived the main-process spawn watchdog (pty:spawn answered
 *  `pending`; the caller passed `adoptLate`). The full card the caller built
 *  (Add-Agent form, Restore team / Reopen, the orchestrator bootstrap) is kept
 *  here, by agent id, so when main adopts the late start (hive:agentSpawned)
 *  the floor gets that card (character, accent, goal, model, command, god flag)
 *  instead of one rebuilt from the bare spawn descriptor. Module-level so it
 *  outlives the modal being closed. */
interface Staged {
  agent: Agent;
  /** The hire set a token cap for it; undo that if the start fails. */
  undoTokenCap?: boolean;
}
const staged = new Map<string, Staged>();

export function stagePendingSpawn(agent: Agent, opts: { undoTokenCap?: boolean } = {}): void {
  staged.set(agent.id, { agent, ...(opts.undoTokenCap ? { undoTokenCap: true } : {}) });
}

export function isPendingSpawn(id: string): boolean {
  return staged.has(id);
}

/** The staged entry for `id`, removed from the stage. */
export function takePendingSpawnEntry(id: string): Staged | undefined {
  const s = staged.get(id);
  staged.delete(id);
  return s;
}

/** The staged card for `id`, removed from the stage. */
export function takePendingSpawn(id: string): Agent | undefined {
  return takePendingSpawnEntry(id)?.agent;
}

/** What main reports about a start it adopted late (hive:agentSpawned). */
export interface AdoptedStart {
  cwd?: string;
  worktreePath?: string;
  ptyId?: string;
  isGod?: boolean;
  isAssistant?: boolean;
}

/** A known card (staged, or the restorable/archived entry for the same id)
 *  brought onto the floor for a start main adopted late: everything the caller
 *  knew is kept; only where it actually runs comes from main. */
export function adoptedAgent(base: Agent, rec: AdoptedStart, now: number = Date.now()): Agent {
  return {
    ...base,
    cwd: rec.cwd || base.cwd,
    worktreePath: rec.worktreePath ?? base.worktreePath,
    ptyId: rec.ptyId ?? base.ptyId,
    ...(rec.isGod ? { isGod: true } : {}),
    ...(rec.isAssistant ? { isAssistant: true } : {}),
    archived: false,
    status: 'idle',
    action: 'starting up',
    recentTextTs: now
  };
}
