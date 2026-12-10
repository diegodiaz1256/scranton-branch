/**
 * The way agents on a WSL floor reach the app (Windows only).
 *
 * The app's hook server, MCP gateway and key broker listen on Windows
 * loopback only. Inside WSL2 "localhost" is the distro's own VM, so without
 * mirrored networking an agent there cannot reach them — and opening them to
 * the VM network would expose the key broker. Instead, per distro, the app runs
 * a small bridge INSIDE the distro over `wsl.exe`, and talks to it through that
 * process's stdin/stdout:
 *
 *   agent ──tcp──▶ bridge (127.0.0.1 inside WSL) ══stdio══▶ app ──▶ service
 *
 * The bridge listens on the same port numbers as the Windows services where it
 * can (so URLs handed to agents work unchanged) and on a free port for the hook
 * server (a named pipe on Windows): HIVE_SOCK=tcp://127.0.0.1:<port>. A port
 * already taken inside the distro means mirrored networking is on and the
 * Windows service is reachable directly: that one is skipped. A bridge that
 * dies while agents run is started again on its own, asking for the ports it
 * had (agents keep HIVE_SOCK for their whole life).
 *
 * Protocol: JSON lines. bridge → app: {t:'ready', ports}, {t:'o', c, n} (a
 * connection on listener n), {t:'d', c, b} (data, base64), {t:'x', c}
 * (closed). app → bridge: {t:'d', c, b}, {t:'x', c}. The bridge exits when its
 * stdin closes, so it never outlives the app.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { describeWslError, wslCommand } from './wsl';

/** Where a listener inside WSL leads on Windows: a TCP port or a named pipe. */
export type BridgeTarget = { port: number } | { path: string };

/** The Linux side, run with `node -e`. Plain Node, no dependencies. */
export const BRIDGE_SCRIPT = String.raw`
const net = require('net');
const listeners = JSON.parse(process.argv[1]);
const socks = new Map();
let next = 1;
// stdout is a pipe to the app: when it is full, stop reading the agents'
// sockets until it drains, instead of buffering without bound in memory.
let paused = false;
const out = (m) => {
  if (process.stdout.write(JSON.stringify(m) + '\n') || paused) return;
  paused = true;
  for (const s of socks.values()) s.pause();
  process.stdout.once('drain', () => { paused = false; for (const s of socks.values()) s.resume(); });
};
const bound = new Map();
const listen = (l, cb) => {
  // Asked again for a listener this bridge already has (the app lost track
  // of it): answer with it. Listening twice failed with EADDRINUSE, which the
  // app reads as "another program holds the port" and refuses the agent.
  if (bound.has(l.name)) return cb(bound.get(l.name));
  for (const p of bound.values()) if (l.port && p === l.port) return cb(p);
  const srv = net.createServer((s) => {
    const c = next++;
    socks.set(c, s);
    if (paused) s.pause();
    out({ t: 'o', c, n: l.name });
    s.on('data', (d) => out({ t: 'd', c, b: d.toString('base64') }));
    s.on('close', () => { if (socks.delete(c)) out({ t: 'x', c }); });
    s.on('error', () => {});
  });
  // prefer: the port an any-port listener had before this bridge restarted
  // (running agents still hold it). strict (a relaunch): that port, or the
  // fixed one, is waited for a few seconds (the dead bridge's node may still
  // hold it) and is otherwise a failure. Not strict: any port will do.
  let want = l.port || l.prefer || 0;
  let waits = 0;
  srv.on('error', (e) => {
    if (l.strict && want) {
      if (e.code === 'EADDRINUSE' && ++waits <= 20) { setTimeout(() => srv.listen(want, '127.0.0.1'), 250); return; }
      return cb('failed:' + e.code);
    }
    if (!l.port && want) { want = 0; srv.listen(0, '127.0.0.1'); return; }
    cb(e.code === 'EADDRINUSE' ? 'direct' : 'failed:' + e.code);
  });
  srv.listen(want, '127.0.0.1', () => { bound.set(l.name, srv.address().port); cb(srv.address().port); });
};
const ports = {};
let pending = listeners.length;
for (const l of listeners) listen(l, (p) => { ports[l.name] = p; if (--pending === 0) out({ t: 'ready', ports }); });
if (!pending) out({ t: 'ready', ports });
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.t === 'listen') { listen(m, (p) => out({ t: 'listening', n: m.name, p })); return; }
  if (m.t === 'ping') { out({ t: 'pong', id: m.id }); return; }
  const s = socks.get(m.c);
  if (!s) return;
  if (m.t === 'd') s.write(Buffer.from(m.b, 'base64'));
  else if (m.t === 'x') { socks.delete(m.c); s.end(); }
});
rl.on('close', () => process.exit(0));
`;

function sameTarget(a: BridgeTarget, b: BridgeTarget): boolean {
  return 'path' in a ? 'path' in b && a.path === b.path : 'port' in b && a.port === b.port;
}

export interface BridgePorts { [name: string]: number | 'direct' | string }

/** Tries after a failed connect to the Windows service, and the pause before
 *  each (ms). Under load a named pipe can be busy, or briefly missing while
 *  the hook server binds again; one failed connect used to close the agent's
 *  connection at once, which its hook read as "the office did not answer". */
export const OPEN_RETRY_MS = [200, 300, 400, 500];

/**
 * One bridged connection's Windows end. A connect that fails is tried again
 * (OPEN_RETRY_MS) before the connection is given up; what the agent sends
 * meanwhile is held and written once connected. Only a failure before
 * connecting is retried: once data has flowed, a retry could replay it.
 * failed: no connection after the retries, or one that took a request and
 * closed without a byte back. answered: the first byte back.
 */
export class TargetConn {
  private sock: Socket | null = null;
  private held: Buffer[] = [];
  private connected = false;
  private ending = false;
  private closed = false;
  private tries = 0;
  private sent = false;
  private received = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;

  constructor(
    private readonly dial: () => Socket,
    private readonly on: { data: (d: Buffer) => void; close: () => void; failed?: () => void; answered?: () => void },
    private readonly retryMs: readonly number[] = OPEN_RETRY_MS
  ) { this.go(); }

  private go(): void {
    this.timer = null;
    if (this.closed) return;
    let s: Socket;
    try { s = this.dial(); } catch { this.dialFailed(); return; }
    this.sock = s;
    if (this.paused) s.pause();
    s.on('connect', () => {
      if (this.sock !== s) return;
      this.connected = true;
      if (this.held.length) this.sent = true;
      for (const b of this.held) s.write(b);
      this.held = [];
      if (this.ending) s.end();
    });
    s.on('data', (d: Buffer) => {
      if (this.sock !== s) return;
      if (!this.received) { this.received = true; this.on.answered?.(); }
      this.on.data(d);
    });
    s.on('error', () => {
      if (this.sock !== s) return;
      if (this.connected) { s.destroy(); return; }
      this.sock = null; // its 'close' is no longer this connection's
      s.destroy();
      this.dialFailed();
    });
    s.on('close', () => {
      if (this.sock !== s) return;
      if (this.sent && !this.received && !this.closed) this.on.failed?.();
      this.finish();
    });
  }

  private dialFailed(): void {
    const wait = this.retryMs[this.tries++];
    if (wait === undefined || this.closed) { this.on.failed?.(); this.finish(); return; }
    this.timer = setTimeout(() => this.go(), wait);
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.held = [];
    this.on.close();
  }

  write(b: Buffer): void {
    if (this.closed) return;
    if (this.connected && this.sock) { this.sent = true; this.sock.write(b); }
    else this.held.push(b);
  }

  /** The agent hung up: end once what it sent is written. */
  end(): void {
    if (this.closed) return;
    this.ending = true;
    if (this.connected && this.sock) this.sock.end();
  }

  /** Stop reading from the Windows service (the bridge's stdin is full) / go on. */
  pause(): void { this.paused = true; this.sock?.pause(); }
  resume(): void { this.paused = false; this.sock?.resume(); }

  /** The bridge is gone: drop the connection without reporting it. */
  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.held = [];
    this.sock?.destroy();
  }
}

export class WslBridge {
  private proc: ChildProcess | null = null;
  private socks = new Map<number, TargetConn>();
  private ready: Promise<BridgePorts> | null = null;
  /** Where each listener ended up inside WSL (from 'ready' and 'listening'). */
  private ports: BridgePorts = {};
  private waiting = new Map<string, (p: number | string) => void>();
  /** Listen requests in flight, by listener name. Two agents starting at once
   *  both ask for the gateway: they must share one answer. With a single
   *  resolver per name, the second request replaced the first, whose agent
   *  then waited forever (the orchestrator never started). */
  private pendingListens = new Map<string, Promise<number | string>>();
  /** How long a new bridge may take to say 'ready'. */
  startTimeoutMs = 30_000;
  /** The port each any-port listener (the hook server) last bound inside WSL.
   *  A relaunched bridge asks for it again: running agents keep that port in
   *  HIVE_SOCK, and a new one would leave their hooks talking to nothing. */
  private boundBefore = new Map<string, number>();
  /** Set by stop(): an exit after it is not relaunched. */
  private stopped = false;
  /** A bridge that agents already used is started again when it dies, without
   *  waiting for the next agent to start; tries since the last 'ready'. */
  private everReady = false;
  private relaunches = 0;
  private relaunchTimer: ReturnType<typeof setTimeout> | null = null;
  /** The next start() is a relaunch: every port agents hold must come back. */
  private relaunching = false;
  /** A port agents hold changed anyway (the bridge could not get it back):
   *  agents started before keep a HIVE_SOCK or URL that leads nowhere. */
  onPortMoved?: (name: string, before: number, now: number | string) => void;
  /** Pause before relaunch n (ms); none left: wait for the next agent. */
  relaunchMs: readonly number[] = [1000, 2000, 5000, 10_000, 30_000];
  /** Whether anything still needs the bridge (live agents in the distro).
   *  False: a bridge that died is left down (a `wsl --shutdown` must not
   *  start the distro again for nobody). */
  keepAlive: () => boolean = () => true;
  /** Told when, within hookWindowMs, at least hookAlertAfter connections to
   *  the hook server got no answer and they outnumber the answered ones (the
   *  agents' hooks then refuse unchecked calls); at most once per
   *  hookAlertCooldownMs. Counts connection attempts: a hook retries one
   *  tool call several times. */
  onHooksDown?: (misses: number, windowMs: number) => void;
  hookAlertAfter = 12;
  hookWindowMs = 30_000;
  hookAlertCooldownMs = 10 * 60_000;
  private hookEvents: Array<{ at: number; ok: boolean }> = [];
  /** A bridge whose wsl.exe is alive but that no longer answers (a hung VM,
   *  a stuck pipe) is not an exit, so nothing relaunched it: agents' hooks
   *  went unanswered until the app restarted. Every heartbeatMs the bridge
   *  is pinged; with no line from it for heartbeatTimeoutMs, it is killed,
   *  and its exit relaunches it on the same ports. */
  heartbeatMs = 15_000;
  heartbeatTimeoutMs = 20_000;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  /** The bridge's stdin is full: the Windows sockets wait for it to drain. */
  private stdinFull = false;
  private lastHookAlertAt = 0;

  constructor(
    readonly distro: string,
    /** Listener name → where it leads, plus the port to try inside WSL (0 = any). */
    private readonly listeners: Array<{ name: string; port: number; target: BridgeTarget }>,
    private readonly log: (m: string) => void = () => {}
  ) {}

  /** Start (once) and resolve with the ports agents should use inside WSL. */
  start(): Promise<BridgePorts> {
    if (this.ready) return this.ready;
    this.stopped = false;
    if (this.relaunchTimer) { clearTimeout(this.relaunchTimer); this.relaunchTimer = null; }
    const strict = this.relaunching;
    this.relaunching = false;
    this.ready = new Promise<BridgePorts>((resolve, reject) => {
      const spec = JSON.stringify(this.listeners.map((l) => this.spec(l, strict)));
      const inv = wslCommand(this.distro, '/', 'node', ['-e', BRIDGE_SCRIPT, spec]);
      const p = spawn(inv.file, inv.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.proc = p;
      let settled = false;
      // A bridge that never said 'ready' is killed and forgotten: keeping it
      // (and its rejected promise) refused every later agent until a restart.
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (this.proc === p) { this.proc = null; this.ready = null; this.ports = {}; this.relaunchLater(); }
        try { p.kill(); } catch { /* gone */ }
        reject(new Error(`${describeWslError('timed out', this.distro)} (the bridge into ${this.distro} did not start in ${Math.round(this.startTimeoutMs / 1000)}s)`));
      }, this.startTimeoutMs);
      let lastSeen = Date.now();
      let errTail = '';
      p.stderr?.on('data', (d) => {
        errTail = (errTail + String(d)).slice(-600);
        this.log(`[wsl-bridge ${this.distro}] ${String(d).trim()}`);
      });
      // wsl.exe itself could not start (missing, or blocked by security software).
      p.on('error', (e) => {
        this.log(`[wsl-bridge ${this.distro}] spawn failed: ${e.message}`);
        this.proc = null;
        this.ready = null;
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error(describeWslError(e, this.distro))); }
      });
      p.on('exit', (code) => {
        this.log(`[wsl-bridge ${this.distro}] exited (${code})`);
        // A bridge that was already replaced must not wipe its successor's
        // state (its exit can be reported after the new one started).
        if (this.proc !== p) {
          if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`the WSL bridge into ${this.distro} was replaced`)); }
          return;
        }
        for (const s of this.socks.values()) s.destroy();
        this.socks.clear();
        this.stopHeartbeat();
        this.stdinFull = false;
        this.proc = null;
        this.ready = null; // next start() launches a fresh one
        this.ports = {};
        for (const w of this.waiting.values()) w('failed:exited');
        this.waiting.clear();
        this.pendingListens.clear();
        this.relaunchLater();
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`the WSL bridge into ${this.distro} stopped (exit ${code}). ${errTail.trim() ? describeWslError(errTail, this.distro) : 'It ended without a message: security software may have stopped it, or node is missing inside the distro.'}`)); }
      });
      createInterface({ input: p.stdout! }).on('line', (line) => {
        // A line still buffered from a bridge that was killed or replaced must
        // not touch its successor's ports, counters or connection ids.
        if (this.proc !== p) return;
        lastSeen = Date.now();
        let m: { t: string; c?: number; n?: string; b?: string; ports?: BridgePorts };
        try { m = JSON.parse(line); } catch { return; }
        if (m.t === 'ready' && m.ports) {
          // A relaunch that could not take back a port agents hold is a failed
          // relaunch (tried again later), not a silent move to a new port.
          const lost = strict ? [...this.boundBefore].filter(([n, port]) => m.ports![n] !== undefined && m.ports![n] !== port) : [];
          if (lost.length) {
            this.log(`[wsl-bridge ${this.distro}] relaunch could not get back ${lost.map(([n, port]) => `${n} port ${port} (${m.ports![n]})`).join(', ')}`);
            if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`the WSL bridge into ${this.distro} could not take back its ports`)); }
            try { p.kill(); } catch { /* gone */ }
            return;
          }
          this.ports = { ...m.ports };
          for (const [n, port] of Object.entries(m.ports)) this.remember(n, port);
          this.everReady = true;
          this.relaunches = 0;
          this.startHeartbeat(p, () => lastSeen, (t) => { lastSeen = t; });
          if (!settled) { settled = true; clearTimeout(timer); resolve(m.ports); }
        } else if (m.t === 'listening' && m.n) {
          const p = (m as { p?: number | string }).p ?? 'failed';
          this.ports[m.n] = p;
          this.remember(m.n, p);
          this.waiting.get(m.n)?.(p);
          this.waiting.delete(m.n);
        } else if (m.t === 'o' && Number.isSafeInteger(m.c) && (m.c as number) > 0 && !this.socks.has(m.c as number)) {
          // A connection id is opened once: a repeated one must not rewire a live socket.
          this.open(m.c as number, m.n ?? '');
        } else if (m.t === 'd' && typeof m.c === 'number' && m.b) {
          this.socks.get(m.c)?.write(Buffer.from(m.b, 'base64'));
        } else if (m.t === 'x' && typeof m.c === 'number') {
          const s = this.socks.get(m.c);
          this.socks.delete(m.c);
          s?.end();
        }
      });
    });
    return this.ready;
  }

  /**
   * Make sure `l` is bridged, adding it to a running bridge when it is new (a
   * service that started after the first agent, a Slack reply server, an
   * agent's own proxy sidecar), and resolve with where it listens inside WSL.
   * A listener is known by its name; a known name with a new target is led
   * there from now on.
   */
  async ensure(l: { name: string; port: number; target: BridgeTarget }): Promise<number | string> {
    // Same listener, new destination (the hook server's pipe is per office):
    // lead the port agents already hold to the new one. Connections are
    // routed by listener at connect time, so only new ones follow.
    const known = this.listeners.find((x) => x.name === l.name);
    if (known && !sameTarget(known.target, l.target)) {
      this.log(`[wsl-bridge ${this.distro}] ${l.name} now leads to ${'path' in l.target ? l.target.path : `port ${l.target.port}`}`);
      known.target = l.target;
    }
    // A listener that did not bind last time (port taken, error) is tried again.
    if (this.ready && typeof this.ports[l.name] === 'string') {
      const i = this.listeners.findIndex((x) => x.name === l.name);
      if (i >= 0) this.listeners.splice(i, 1);
      delete this.ports[l.name];
    }
    if (!this.listeners.some((x) => x.name === l.name)) {
      this.listeners.push(l);
      if (this.ready) {
        await this.ready;
        if (!(l.name in this.ports)) {
          const p = await this.listenNow(l);
          if (typeof p === 'string' && p.startsWith('failed')) this.log(`[wsl-bridge ${this.distro}] ${l.name}: ${p}`);
          return p;
        }
      }
    }
    const ports = await this.start();
    const got = this.ports[l.name] ?? ports[l.name];
    if (got !== undefined) return got;
    // Known but not bound by the running bridge: it was restarted after
    // exiting, or started while this listener was being added. Ask it now
    // instead of failing the agent's start ("failed:unknown").
    return this.listenNow(l);
  }

  /** Ask the running bridge for a listener; concurrent asks for one name
   *  share the same request and answer. */
  private listenNow(l: { name: string; port: number }): Promise<number | string> {
    const inFlight = this.pendingListens.get(l.name);
    if (inFlight) return inFlight;
    const p = new Promise<number | string>((resolve) => {
      let done = false;
      const finish = (v: number | string) => { if (done) return; done = true; this.pendingListens.delete(l.name); resolve(v); };
      this.waiting.set(l.name, finish);
      this.send({ t: 'listen', ...this.spec(l) });
      setTimeout(() => { if (this.waiting.get(l.name) === finish) this.waiting.delete(l.name); finish('failed:timeout'); }, 10_000).unref?.();
    });
    this.pendingListens.set(l.name, p);
    return p;
  }

  /** What the Linux half is asked to listen on for `l`. */
  private spec(l: { name: string; port: number }, strict = false): { name: string; port: number; prefer?: number; strict?: boolean } {
    const before = this.boundBefore.get(l.name);
    return {
      name: l.name,
      port: l.port,
      ...(!l.port && before ? { prefer: before } : {}),
      ...(strict && before ? { strict: true } : {})
    };
  }

  private remember(name: string, port: number | string): void {
    const before = this.boundBefore.get(name);
    if (before !== undefined && before !== port) {
      this.log(`[wsl-bridge ${this.distro}] ${name} moved from port ${before} to ${port}: agents started before cannot reach it`);
      try { this.onPortMoved?.(name, before, port); } catch { /* best-effort */ }
    }
    if (typeof port === 'number') this.boundBefore.set(name, port);
  }

  /** The bridge died (or never came up) after agents had used it: start it
   *  again with every listener, on the same ports, after a pause. */
  private relaunchLater(): void {
    if (this.stopped || !this.everReady || this.relaunchTimer) return;
    const wait = this.relaunchMs[this.relaunches];
    if (wait === undefined) { this.log(`[wsl-bridge ${this.distro}] not relaunched after ${this.relaunches} tries; the next agent start tries again`); return; }
    this.relaunches++;
    this.relaunchTimer = setTimeout(() => {
      this.relaunchTimer = null;
      if (this.stopped || this.ready || !this.keepAlive()) return;
      this.log(`[wsl-bridge ${this.distro}] relaunching (try ${this.relaunches})`);
      this.relaunching = true;
      this.start().catch((e) => this.log(`[wsl-bridge ${this.distro}] relaunch failed: ${e instanceof Error ? e.message : String(e)}`));
    }, wait);
    this.relaunchTimer.unref?.();
  }

  private send(m: unknown): void {
    const stdin = this.proc?.stdin;
    if (!stdin) return;
    try {
      if (stdin.write(JSON.stringify(m) + '\n') || this.stdinFull) return;
    } catch { return; /* bridge gone */ }
    // Full: what the Windows services send waits in their sockets, not in
    // this process's memory, until the bridge has read what it has.
    this.stdinFull = true;
    for (const s of this.socks.values()) s.pause();
    stdin.once('drain', () => {
      this.stdinFull = false;
      for (const s of this.socks.values()) s.resume();
    });
  }

  /** Ping the running bridge `p`; kill it when it has said nothing for
   *  heartbeatTimeoutMs. A tick that came late (the computer slept) starts
   *  the count again instead of reading the sleep as a hang. */
  private startHeartbeat(p: ChildProcess, seen: () => number, reset: (t: number) => void): void {
    this.stopHeartbeat();
    let lastTick = Date.now();
    let n = 0;
    this.heartbeat = setInterval(() => {
      if (this.proc !== p) { this.stopHeartbeat(); return; }
      const now = Date.now();
      if (now - lastTick > this.heartbeatMs * 3) reset(now);
      lastTick = now;
      if (now - seen() > this.heartbeatTimeoutMs) {
        this.log(`[wsl-bridge ${this.distro}] no answer for ${Math.round((now - seen()) / 1000)}s: killing it to relaunch`);
        this.stopHeartbeat();
        try { p.kill(); } catch { /* gone */ }
        return;
      }
      this.send({ t: 'ping', id: ++n });
    }, this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
  }

  private open(c: number, name: string): void {
    const l = this.listeners.find((x) => x.name === name);
    if (!l) { this.send({ t: 'x', c }); return; }
    const target = l.target;
    const s = new TargetConn(
      () => ('path' in target ? connect(target.path) : connect(target.port, '127.0.0.1')),
      {
        data: (d) => this.send({ t: 'd', c, b: d.toString('base64') }),
        close: () => { if (this.socks.delete(c)) this.send({ t: 'x', c }); },
        ...(name === 'hooks' ? { failed: () => this.hookEvent(false), answered: () => this.hookEvent(true) } : {})
      }
    );
    if (this.stdinFull) s.pause();
    this.socks.set(c, s);
  }

  /** A hook connection from WSL answered by the office, or not (no
   *  connection after the retries, or closed with nothing said). */
  private hookEvent(ok: boolean): void {
    const now = Date.now();
    this.hookEvents.push({ at: now, ok });
    while (this.hookEvents.length && now - this.hookEvents[0].at > this.hookWindowMs) this.hookEvents.shift();
    if (ok) return;
    const misses = this.hookEvents.filter((e) => !e.ok).length;
    if (misses < this.hookAlertAfter || misses <= this.hookEvents.length - misses) return;
    if (this.lastHookAlertAt && now - this.lastHookAlertAt < this.hookAlertCooldownMs) return;
    this.lastHookAlertAt = now;
    this.log(`[wsl-bridge ${this.distro}] the office is not answering WSL hooks (${misses} unanswered in ${Math.round(this.hookWindowMs / 1000)}s)`);
    try { this.onHooksDown?.(misses, this.hookWindowMs); } catch { /* best-effort */ }
  }

  stop(): void {
    this.stopped = true;
    this.stopHeartbeat();
    this.stdinFull = false;
    if (this.relaunchTimer) { clearTimeout(this.relaunchTimer); this.relaunchTimer = null; }
    for (const s of this.socks.values()) s.destroy();
    this.socks.clear();
    try { this.proc?.stdin?.end(); } catch { /* gone */ }
    try { this.proc?.kill(); } catch { /* gone */ }
    this.proc = null;
    this.ready = null;
    this.ports = {};
  }
}
