import type { Agent } from './store';

/** Hires whose start outlived the main-process spawn watchdog (pty:spawn
 *  answered `pending`). The full card the Add-Agent form built is kept here, by
 *  agent id, so when main adopts the late start (hive:agentSpawned) the floor
 *  gets the character, accent, goal and model the human chose instead of a
 *  card rebuilt from the bare spawn descriptor. Module-level so it outlives the
 *  modal being closed. */
const staged = new Map<string, Agent>();

export function stagePendingSpawn(agent: Agent): void {
  staged.set(agent.id, agent);
}

export function isPendingSpawn(id: string): boolean {
  return staged.has(id);
}

/** The staged card for `id`, removed from the stage. */
export function takePendingSpawn(id: string): Agent | undefined {
  const a = staged.get(id);
  staged.delete(id);
  return a;
}
