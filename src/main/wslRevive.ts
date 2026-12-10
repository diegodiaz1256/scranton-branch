/**
 * Agents brought back after their WSL distro went away (Windows only).
 *
 * When the WSL VM restarts (`wsl --shutdown`, a WSL update, an idle shutdown
 * or a crash) every wsl.exe running an agent in that distro exits at once,
 * and their terminals just said "process exited": the user had to restart
 * each agent by hand. This watcher tells that apart from one agent ending on
 * its own: several agents of one distro ending within `windowMs`, or one
 * ending while the distro is no longer running. Then it waits for the distro
 * to answer again (starting it) and hands the ids to `revive`, which resumes
 * each agent's session (the renderer's auto-revive, power:resume).
 *
 * Rate-limited per distro: at most `maxRevives` revives per `rateWindowMs`,
 * so a distro that keeps dying is not restarted in a loop.
 *
 * Electron-free, for tests.
 */
import { execFile } from 'node:child_process';
import { parseDistroList } from './wsl';

export interface WslReviveDeps {
  /** Is the distro running now? null when WSL did not say. */
  isRunning: (distro: string) => Promise<boolean | null>;
  /** Start the distro (or check it answers); true when it does. */
  bringUp: (distro: string) => Promise<boolean>;
  /** Resume these agents' terminals (pty ids). */
  revive: (distro: string, ids: string[]) => void;
  /** Tell the user what happened. */
  notify: (title: string, body: string) => void;
  log?: (m: string) => void;
}

export class WslReviveWatcher {
  /** Exits closer together than this are one event. */
  windowMs = 4000;
  /** Wait after the first exit before judging (the others arrive). */
  settleMs = 1500;
  /** Pauses before each try to bring the distro back. */
  bringUpMs: readonly number[] = [1000, 3000, 10_000, 30_000];
  maxRevives = 3;
  rateWindowMs = 10 * 60_000;

  private exits = new Map<string, { distro: string; ids: Set<string>; first: number; timer: ReturnType<typeof setTimeout> }>();
  private revives = new Map<string, number[]>();
  private busy = new Set<string>();

  constructor(private readonly deps: WslReviveDeps, private readonly now: () => number = Date.now) {}

  /** A terminal running an agent inside `distro` ended on its own. */
  exited(id: string, distro: string): void {
    const key = distro.toLowerCase();
    const cur = this.exits.get(key);
    if (cur && this.now() - cur.first <= this.windowMs) { cur.ids.add(id); return; }
    if (cur) clearTimeout(cur.timer);
    const entry = { distro, ids: new Set([id]), first: this.now(), timer: setTimeout(() => { void this.judge(key); }, this.settleMs) };
    entry.timer.unref?.();
    this.exits.set(key, entry);
  }

  /** Settles when the judgement (and any revive) is done; for tests. */
  private pending: Promise<void> = Promise.resolve();
  idle(): Promise<void> { return this.pending; }

  private judge(key: string): Promise<void> {
    const e = this.exits.get(key);
    if (!e) return Promise.resolve();
    this.exits.delete(key);
    const run = (async () => {
      const ids = [...e.ids];
      let distroWent = ids.length >= 2;
      if (!distroWent) distroWent = (await this.deps.isRunning(e.distro).catch(() => null)) === false;
      if (!distroWent) return;
      if (this.busy.has(key)) return;
      const t = this.now();
      const recent = (this.revives.get(key) ?? []).filter((at) => t - at < this.rateWindowMs);
      if (recent.length >= this.maxRevives) {
        this.deps.log?.(`[wsl-revive] ${e.distro}: not reviving again (${recent.length} times in ${Math.round(this.rateWindowMs / 60_000)} min)`);
        this.deps.notify('WSL keeps stopping', `${e.distro} stopped again and its agents were not restarted. Restart them when WSL is stable.`);
        return;
      }
      this.busy.add(key);
      try {
        this.deps.log?.(`[wsl-revive] ${e.distro} went away with ${ids.length} agent(s): waiting for it`);
        let up = false;
        for (const wait of this.bringUpMs) {
          await new Promise((r) => setTimeout(r, wait));
          if (await this.deps.bringUp(e.distro).catch(() => false)) { up = true; break; }
        }
        if (!up) {
          this.deps.notify('WSL did not come back', `${e.distro} stopped and does not answer. Its ${ids.length} agent(s) were not restarted.`);
          return;
        }
        recent.push(this.now());
        this.revives.set(key, recent);
        this.deps.notify('WSL restarted', `${e.distro} stopped and is back: resuming ${ids.length} agent(s).`);
        this.deps.revive(e.distro, ids);
      } finally { this.busy.delete(key); }
    })();
    this.pending = this.pending.then(() => run, () => run);
    return run;
  }
}

/** Is `distro` running? (`wsl.exe -l --running -q`). null when wsl.exe failed. */
export function wslIsRunning(distro: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-l', '--running', '-q'], { encoding: 'buffer', windowsHide: true, timeout: 15_000 }, (err, stdout) => {
      // With nothing running, wsl.exe exits non-zero and says so.
      if (err && !(stdout && stdout.length)) { resolve((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as { killed?: boolean }).killed ? null : false); return; }
      resolve(parseDistroList(stdout).some((d) => d.toLowerCase() === distro.toLowerCase()));
    });
  });
}

/** Start `distro` (a no-op command inside it); true when it answered. */
export function wslBringUp(distro: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-d', distro, '--cd', '/', '--exec', 'true'], { windowsHide: true, timeout: 60_000 }, (err) => resolve(!err));
  });
}
