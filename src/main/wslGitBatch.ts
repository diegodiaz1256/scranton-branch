/**
 * Read-only git calls into a WSL repo, several per wsl.exe (Windows only).
 *
 * The git panels poll every 4 s, and one refresh asks for the branch, the
 * status, the log, the branch list and the upstream at once: seven wsl.exe
 * starts, ~120-250 ms each, every 4 s, per open panel. Calls for the same repo
 * that arrive within a few milliseconds of each other go out as ONE wsl.exe
 * that runs them in turn; a call identical to one already queued (two panels
 * on one repo) shares its answer.
 *
 * Framing: for each call the script prints `\x1e<exit> <stdout bytes>
 * <stderr bytes>\n`, then the stdout bytes, then the stderr bytes. Lengths,
 * not separators, because `git status -z` output holds NULs and any byte.
 *
 * Electron-free, for tests.
 */
import { spawn } from 'node:child_process';
import { WSL_GIT_PATH } from './wsl';

export interface GitRun { code: number; stdout: Buffer; stderr: Buffer }

/** Runs each group of arguments (`<count> arg…`) as `git arg…`, in order. */
export const WSL_GIT_BATCH_SCRIPT = [
  WSL_GIT_PATH,
  't=$(mktemp -d) || exit 97',
  "trap 'rm -rf \"$t\"' EXIT",
  'while [ $# -gt 0 ]; do n=$1; shift; git "${@:1:n}" >"$t/o" 2>"$t/e"; rc=$?; shift "$n"; printf \'\\036%s %s %s\\n\' "$rc" "$(wc -c <"$t/o")" "$(wc -c <"$t/e")"; cat "$t/o" "$t/e"; done'
].join('; ');

/** The script's arguments for these calls: each prefixed by its length. */
export function batchArgs(calls: string[][]): string[] {
  return calls.flatMap((c) => [String(c.length), ...c]);
}

/** Split the script's output into one result per call (fewer when it was cut short). */
export function parseBatchOutput(out: Buffer): GitRun[] {
  const runs: GitRun[] = [];
  let at = 0;
  while (at < out.length && out[at] === 0x1e) {
    const nl = out.indexOf(0x0a, at);
    if (nl < 0) break;
    const m = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(out.subarray(at + 1, nl).toString('latin1').trim());
    if (!m) break;
    const o = Number(m[2]);
    const e = Number(m[3]);
    if (nl + 1 + o + e > out.length) break;
    runs.push({ code: Number(m[1]), stdout: out.subarray(nl + 1, nl + 1 + o), stderr: out.subarray(nl + 1 + o, nl + 1 + o + e) });
    at = nl + 1 + o + e;
  }
  return runs;
}

/** Start the batch for `calls` in `linuxCwd` inside `distro`; resolve with the raw output. */
export type BatchRunner = (distro: string, linuxCwd: string, calls: string[][], timeoutMs: number) => Promise<Buffer>;

export const runBatchInWsl: BatchRunner = (distro, linuxCwd, calls, timeoutMs) => new Promise((resolve, reject) => {
  const p = spawn('wsl.exe', ['-d', distro, '--cd', linuxCwd, '--exec', 'bash', '-c', WSL_GIT_BATCH_SCRIPT, 'bash', ...batchArgs(calls)], { windowsHide: true });
  const chunks: Buffer[] = [];
  let err = '';
  const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
  p.stdout.on('data', (d: Buffer) => chunks.push(d));
  p.stderr.on('data', (d) => { err = (err + String(d)).slice(-2000); });
  p.on('error', (e) => { clearTimeout(timer); reject(e); });
  p.on('close', (code) => {
    clearTimeout(timer);
    const out = Buffer.concat(chunks);
    // A batch cut short still hands over the calls it finished.
    if (out.length || code === 0) resolve(out);
    else reject(new Error(err.replace(/\0/g, '').trim() || `wsl.exe exited ${code}`));
  });
});

interface Queued { args: string[]; key: string; timeoutMs: number; waiters: Array<{ resolve: (r: GitRun) => void; reject: (e: Error) => void }> }

/** Queues calls per (distro, cwd) for `windowMs`, then runs them as one batch. */
export class WslGitBatcher {
  private queues = new Map<string, { distro: string; cwd: string; calls: Queued[]; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly runner: BatchRunner = runBatchInWsl, private readonly windowMs = 15) {}

  /** Calls queued or running, by repo + arguments: a poll that comes round
   *  again while WSL is still answering the last one (a slow, loaded VM) joins
   *  it instead of stacking another wsl.exe behind it. */
  private inflight = new Map<string, Promise<GitRun>>();

  run(distro: string, linuxCwd: string, args: string[], timeoutMs = 8000): Promise<GitRun> {
    const qk = `${distro.toLowerCase()}\n${linuxCwd}`;
    const key = JSON.stringify(args);
    const ik = `${qk}\n${key}`;
    const running = this.inflight.get(ik);
    if (running) return running;
    let q = this.queues.get(qk);
    if (!q) {
      const fresh = { distro, cwd: linuxCwd, calls: [] as Queued[], timer: setTimeout(() => this.flush(qk), this.windowMs) };
      this.queues.set(qk, fresh);
      q = fresh;
    }
    const call: Queued = { args, key, timeoutMs, waiters: [] };
    q.calls.push(call);
    const p = new Promise<GitRun>((resolve, reject) => { call.waiters.push({ resolve, reject }); });
    this.inflight.set(ik, p);
    const forget = (): void => { if (this.inflight.get(ik) === p) this.inflight.delete(ik); };
    p.then(forget, forget);
    return p;
  }

  private flush(qk: string): void {
    const q = this.queues.get(qk);
    if (!q) return;
    this.queues.delete(qk);
    const calls = q.calls;
    // Calls run one after another: the batch gets the longest single budget
    // plus a little per extra call.
    const budget = Math.max(...calls.map((c) => c.timeoutMs)) + 1000 * (calls.length - 1);
    this.runner(q.distro, q.cwd, calls.map((c) => c.args), budget).then((out) => {
      const runs = parseBatchOutput(out);
      calls.forEach((c, i) => {
        const r = runs[i];
        for (const w of c.waiters) {
          if (r) w.resolve(r);
          else w.reject(new Error('git did not finish (timed out or WSL stopped)'));
        }
      });
    }, (e: unknown) => {
      const err = e instanceof Error ? e : new Error(String(e));
      for (const c of calls) for (const w of c.waiters) w.reject(err);
    });
  }
}
