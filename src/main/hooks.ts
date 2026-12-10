/**
 * HookServer — the bridge between `claude` lifecycle hooks and the harness.
 *
 * Each spawned agent is launched with `--settings` pointing its hooks at a tiny
 * shim (see HOOK_SHIM in hive.ts) that forwards the hook payload to the Unix
 * domain socket this server listens on. We then:
 *   - drive avatar state from PreToolUse/PostToolUse/Notification/etc., and
 *   - report lifecycle boundaries while renderer-side guarded queues deliver
 *     inbox work only after the session reaches a safe idle prompt.
 *
 * Runs in the Electron main process.
 */
import { SubagentTracker } from './subagents';
import { HookUsageTracker } from '../shared/hookUsage';
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { existsSync, rmSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Notification, type WebContents } from 'electron';
import type { HiveManager } from './hive';
import type { HarnessConfig } from './config';
import type { ControlRegistry } from './control';
import type { CircuitBreaker } from './breaker';
import { estimateCostUsd } from './pricing';
import { validateHookEvent, type HookEvent } from '../shared/hookEvents';
import { STEP_EVENTS, summarizeToolInput, redact, writtenPathsOf } from '../shared/agentSteps';
import { isAbsolute, join as joinPath } from 'node:path';
import { parseRateLimits, type RateLimits } from '../shared/rateLimits';
import { WEB_FETCH_HINT, webFetchFailed } from '../shared/browsePage';
import { rosterSignature } from '../shared/tokenDiet';
import { callWrittenFiles, guardToolCall } from '../shared/toolGuard';
import { HOOK_MAX_FRAME_BYTES } from '../shared/hookOffline';
import { homedir } from 'node:os';

/** Pipe instances the Windows hook server keeps waiting for clients. libuv's
 *  default is 4: with many agents (and the WSL bridge) calling at once, a
 *  fifth client found every instance taken and failed or waited. */
export const HOOK_PIPE_INSTANCES = 64;

/**
 * server.listen(sock), with HOOK_PIPE_INSTANCES pending instances on Windows.
 * Node reads NODE_PENDING_PIPE_INSTANCES when it creates a pipe server's
 * handle, inside listen() (lib/net.js createServerHandle); there is no listen
 * option for it. It is set only around that call, so agents and other
 * children never inherit it.
 */
export function listenHookServer(server: Pick<Server, 'listen'>, sock: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'win32') { server.listen(sock); return; }
  const prev = process.env.NODE_PENDING_PIPE_INSTANCES;
  process.env.NODE_PENDING_PIPE_INSTANCES = String(HOOK_PIPE_INSTANCES);
  try {
    server.listen(sock);
  } finally {
    if (prev === undefined) delete process.env.NODE_PENDING_PIPE_INSTANCES;
    else process.env.NODE_PENDING_PIPE_INSTANCES = prev;
  }
}

/** Maximum JSON payload bytes in one newline-delimited hook frame. */
const MAX_HOOK_FRAME_BYTES = HOOK_MAX_FRAME_BYTES; // the shims skip asking with a larger one (hookOffline.ts)

interface HookPayload {
  /** Ownership probe from ensureListening(): answered with { pong, instance }, never a hook. */
  ping?: string;
  hook_event_name?: string;
  agent_id?: string | null;
  /** Claude: the subagent a call was made in (its own agent_id), when it was. */
  subagent_id?: string;
  session_id?: string;
  transcript_path?: string;
  /** Status-line payloads only: the session's live context accounting. */
  context_window?: { total_input_tokens?: number; context_window_size?: number };
  cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  /** Claude: the tool call's id, the same on its Pre and Post events. */
  tool_use_id?: string;
  stop_hook_active?: boolean;
  /** Claude Stop: the text of the last assistant reply. */
  last_assistant_message?: string;
  /** PostToolUse: what the tool returned. PostToolUseFailure: its error. */
  tool_response?: unknown;
  error?: unknown;
  prompt?: string;
  source?: string;
  notification_type?: string;
  /** Notification hook text, e.g. "Claude is waiting for your input" (idle) vs a
   *  permission request. Used to tell "needs you" from "just done / lingering". */
  message?: string;
  /** CostSample payloads only (synthesized by the proxy-bridge sidecar for
   *  qwen). Raw token counts for one response, fed to the cost ledger. */
  model?: string;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_creation?: number;
  /** The CLI's own price for this response (Pi), when it reports one. */
  usd?: number;
}

/** Live health of the hook socket — the ONE endpoint every lifecycle hook,
 *  proxy-bridge emit and cost sample travels through. When nothing accepts on
 *  it the shims' connect() fails and they exit 0 with empty stdout, which the
 *  CLI reads as "allow": the breaker is inert, fleet.json never appears, no cost
 *  is recorded — and until #277 nothing said so. The beat writes this into
 *  fleet.json so an operator (or god) can see it without a debugger. */
export interface HookSocketHealth {
  /** HIVE_SOCK — where the shims connect. null while the hive has no root. */
  path: string | null;
  /** True only while our server is listening AND (POSIX) the path still
   *  resolves to the socket we bound — a socket FILE can exist while nothing
   *  accepts on it, so existence proves nothing. */
  listening: boolean;
  /** Epoch ms of the current bind; null when not listening. */
  since: number | null;
  /** The last bind/verify failure — 'EADDRINUSE', 'ENOENT', 'REPLACED',
   *  'NOROOT', … — or null when healthy. */
  lastError: string | null;
  /** Bind attempts since the last successful listen (0 when healthy). */
  attempts: number;
  /** Listeners this process had to abandon because a stranger took the path
   *  (see detach()) — a non-zero count is worth a look. */
  orphans: number;
}

/** Back-off between automatic re-bind attempts after a failure. Once spent, the
 *  beat still calls ensureListening() on its own cadence, so the server never
 *  stops trying — it just stops toasting. */
const BIND_RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000];

/** Identity of the socket FILE we bound — enough to tell, synchronously, whether
 *  the path still leads to it (APFS/NTFS never reuse inode numbers). */
interface FileMark { dev: number; ino: number }
const markOf = (p: string): FileMark | null => {
  try { const st = statSync(p); return { dev: st.dev, ino: st.ino }; } catch { return null; }
};
const sameMark = (a: FileMark | null, b: FileMark | null): boolean =>
  !!a && !!b && a.dev === b.dev && a.ino === b.ino;

/** Who answers at the path: nobody (missing, or a stale file from a crashed
 *  run), a stranger (another live instance — never touched), or us. `busy` is
 *  "no verdict before the timeout": the probe talks to our own listener on our
 *  own event loop, so a main thread blocked past the timeout (a synchronous git
 *  call while a worker's worktree is created) reads exactly like a slow stranger.
 *  A path nobody listens on fails fast with an error, so a timeout is never
 *  "nobody" — it is "ask again on the next beat". */
type PathOwner = 'nobody' | 'other' | 'self' | 'busy';

export class HookServer {
  private server: Server | null = null;
  /** Each agent's last submitted prompt (redacted), for keepHumanPrompt. */
  private lastPrompts = new Map<string, { text: string; ts: number }>();
  /** Subagents agents start (main/subagents.ts), listed in Temps. */
  readonly subagents = new SubagentTracker();
  /** Usage and last activity agents report through their hook bridges, for
   *  engines without Claude's OTel (fleet.json reads it). */
  readonly usage = new HookUsageTracker();
  /** Called when that list changes. */
  onSubagentsChanged?: () => void;
  /** Each status tick that carried usage windows, with the agent it came from
   *  (main's usage-window notices, usageAlerts.ts). */
  onRateLimits?: (agentId: string | undefined, rl: RateLimits) => void;
  /** An agent's name and face for its desktop notifications (set by main). */
  notifyAs: ((agentId: string) => { name?: string; icon?: Electron.NativeImage }) | null = null;
  /** The last prompt an agent received, if recent. */
  lastPrompt(agentId: string, withinMs = 300_000): { text: string; ts: number } | null {
    const p = this.lastPrompts.get(agentId);
    return p && Date.now() - p.ts <= withinMs ? p : null;
  }
  /** This process's identity, echoed back by the ownership ping so a probe can
   *  tell "our listener" from "some other live instance" at the same path. */
  private readonly instanceId = randomUUID();
  /** The socket FILE we bound (POSIX), so stop() and the beat can tell our
   *  socket from one another instance created at the same path (#277). */
  private mark: FileMark | null = null;
  private bound: { path: string; since: number } | null = null;
  /** Listeners abandoned because a stranger owns the path now. Closing one would
   *  make libuv unlink(2) the PATH — by name, not by inode — and take the
   *  stranger's live socket with it. Kept unref()ed until the process exits. */
  private orphans: Server[] = [];
  private lastError: string | null = null;
  private bindAttempts = 0;
  private binding = false;
  private retryTimer: NodeJS.Timeout | null = null;
  /** One toast per outage, not one per retry. */
  private alerted = false;
  /** Set by stop(): the beat must not re-bind while the hive is being moved or
   *  the app is quitting — only start() re-arms. */
  private stopped = false;
  /** agentId → the live session's transcript file, learned from hook payloads.
   *  Lets the harness read per-agent telemetry (e.g. current context size)
   *  even when several agents share one cwd. */
  private transcriptPaths = new Map<string, string>();
  /** agentId → the latest context-window accounting from the statusLine shim
   *  (current tokens + the REAL window size — 200k vs 1M, which nothing else
   *  exposes). The renderer already gets this pushed live on `hive:contextUpdate`;
   *  we also retain the last value here so a main-side read (the voice read-layer's
   *  get_agent_detail / list_agents) can report "how full is each agent's context"
   *  without depending on a renderer round-trip. */
  private contextById = new Map<string, { tokens: number; limit: number; ts: number }>();
  /** The subscription's usage windows, from the latest status tick that had
   *  them (shared/rateLimits.ts). One account behind every Claude agent, so one
   *  value for the app; null for API-key users. */
  rateLimits: RateLimits | null = null;
  /** The goal last delivered to each agent's current session. Goals are durable
   *  roster state, so repeating an unchanged multi-kilobyte briefing on every
   *  prompt only bloats the transcript. One entry per agent is sufficient: an
   *  agent has one live session, and a new session id replaces the old entry. */
  private deliveredGoalByAgent = new Map<string, { sessionId: string | null; goal: string | null }>();
  /** The roster signature last given to the orchestrator, per session (tokenDiet.ts). */
  private deliveredRosterByAgent = new Map<string, { sessionId: string | null; sig: string }>();

  constructor(
    private hive: HiveManager,
    private getWebContents: () => WebContents | null,
    private getConfig: () => HarnessConfig,
    /** #7C — operator control state. Optional so tests can omit it. */
    private control?: ControlRegistry,
    /** Circuit breaker (Lane A #6.6b) — fed the hook-derived signals (session id,
     *  repeated identical tool calls). Optional so the server still runs without it. */
    private breaker?: CircuitBreaker,
    /** Standing goal text for an agent (from the durable roster). Optional so
     *  tests can omit it; when set, injected at session start and when changed. */
    private getStandingGoal?: (agentId: string) => string | null,
    /** Optional observer of every hook boundary (agentId, event, message). The
     *  worker inbox-wake watchdog (workerWake.ts) feeds on this to learn when an
     *  agent is parked on a permission/HITL prompt so it never types into it. */
    private onEvent?: (agentId: string | undefined, event: string, message: string | undefined) => void
  ) {}

  /** Bind the hook socket. Asynchronous and safe to call repeatedly — a
   *  listening server is left alone. Before #277 this returned SILENTLY when the
   *  hive had no root yet, and left the outcome of listen() to a console.error
   *  nobody reads: either way the whole control plane could be dead for a
   *  session with nothing logged. Now every outcome is logged (console and the
   *  hive's log.jsonl), failures are retried, and the beat keeps verifying. */
  start(): void {
    this.stopped = false;
    void this.ensureListening();
  }

  /** The hook socket's live state — the beat writes it into fleet.json. */
  health(): HookSocketHealth {
    const listening = !!this.server?.listening && this.bound !== null;
    return {
      path: this.hive.sockPath(),
      listening,
      since: listening && this.bound ? this.bound.since : null,
      lastError: this.lastError,
      attempts: this.bindAttempts,
      orphans: this.orphans.length
    };
  }

  /** Make sure something is listening at HIVE_SOCK, and that it is US. Called
   *  by start() and then from the beat. Three outcomes:
   *    - not bound (never, or the last bind failed) → bind, with back-off;
   *    - bound, but the path no longer leads to our socket → we are "listening"
   *      on an orphaned inode while every shim's connect() fails: log it as lost
   *      and re-bind — unless a LIVE server owns the path now, which is never
   *      stolen;
   *    - bound and verified → nothing to do. */
  async ensureListening(): Promise<HookSocketHealth> {
    if (this.stopped || this.binding) return this.health();
    const sock = this.hive.sockPath();
    if (!sock) {
      if (this.lastError !== 'NOROOT') {
        this.lastError = 'NOROOT';
        console.warn('[hive] hook socket not bound: the hive has no root yet (the beat will retry)');
      }
      return this.health();
    }
    if (this.server?.listening && this.bound) {
      // Cheap check first (POSIX): the file at the path is still the one we bound.
      if (this.mark && sameMark(this.mark, markOf(sock))) return this.health();
      // Definitive check: does connecting to the path reach US?
      const owner = await this.probe(sock);
      if (owner === 'self') { this.mark = markOf(sock); return this.health(); }
      // No answer in time is not evidence of loss. Detaching here used to strand
      // a Windows floor for the rest of the session: the abandoned listener
      // still holds the pipe name, so every re-bind failed with EADDRINUSE.
      if (owner === 'busy') return this.health();
      const code = owner === 'other' ? 'REPLACED' : 'ENOENT';
      this.detach(owner === 'other');
      console.error(`[hive] hook socket LOST (${code}): ${sock} no longer reaches our listener — every hook has been allowed meanwhile`);
      this.hive.appendLog({ kind: 'hooks', state: 'lost', path: sock, code });
      if (owner === 'other') { this.bindAttempts += 1; this.fail(sock, 'EADDRINUSE', 'another process is listening there now'); return this.health(); }
    }
    await this.bind(sock);
    return this.health();
  }

  private async bind(sock: string): Promise<void> {
    this.binding = true;
    try {
      this.bindAttempts += 1;
      if (process.platform !== 'win32' && existsSync(sock)) {
        // A file left by a crashed run is normal and is cleared. A file a LIVE
        // stranger accepts on is theirs: report it, never steal it.
        const owner = await this.probe(sock);
        if (owner === 'other' || owner === 'busy') { this.fail(sock, 'EADDRINUSE', 'another process is listening there'); return; }
        try { rmSync(sock); } catch { /* listen() below reports it */ }
      }
      const server = createServer((conn) => this.serve(conn));
      const outcome = new Promise<string | null>((resolve) => {
        server.once('listening', () => resolve(null));
        server.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
      });
      // listen() binds the path — and creates the socket file — synchronously;
      // only the 'listening' event is deferred. Publish the handle and record
      // which file is ours right here, before anything else can run: a caller
      // that looks straight after start() sees the server, and a file that
      // replaces ours later can never be mistaken for it.
      listenHookServer(server, sock);
      this.server = server;
      this.mark = process.platform === 'win32' ? null : markOf(sock);
      this.bound = { path: sock, since: Date.now() };
      const err = await outcome;
      if (this.server !== server) return; // stop() or a re-bind took this handle over meanwhile
      if (err !== null) {
        this.server = null;
        this.mark = null;
        this.bound = null;
        try { server.close(); } catch { /* noop */ }
        this.fail(sock, err, 'listen() failed');
        return;
      }
      server.on('error', (e) => console.error('[hive] hook server error:', e));
      this.lastError = null;
      this.bindAttempts = 0;
      this.alerted = false;
      console.log(`[hive] hook server listening on ${sock}`);
      this.hive.appendLog({ kind: 'hooks', state: 'listening', path: sock });
    } finally {
      this.binding = false;
    }
  }

  /** A bind (or verify) failed: say so where an operator can find it, schedule
   *  a retry, and — once the back-off is spent — toast once per outage. */
  private fail(sock: string, code: string, detail: string): void {
    this.lastError = code;
    console.error(`[hive] hook socket bind FAILED (${code}) at ${sock}: ${detail} — attempt ${this.bindAttempts}. Until this recovers every agent hook is ALLOWED and no cost is recorded.`);
    this.hive.appendLog({ kind: 'hooks', state: 'bind-failed', path: sock, code, attempt: this.bindAttempts });
    const i = Math.max(0, this.bindAttempts - 1);
    if (i < BIND_RETRY_MS.length) {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.ensureListening(); }, BIND_RETRY_MS[i]);
      this.retryTimer.unref();
    } else if (!this.alerted) {
      this.alerted = true;
      this.notify('Hive hooks are down', `Nothing is listening at ${sock} (${code}). Every agent hook is being allowed and no cost is recorded until this recovers.`);
    }
  }

  /** One shim connection: a bounded, newline-delimited JSON frame in (#399),
   *  a JSON reply out. The ownership ping is answered here and never reaches
   *  handle(). */
  private serve(conn: Socket): void {
    let pending = Buffer.alloc(0);
    const rejectOversizedFrame = (bytes: number): void => {
      this.hive.appendLog({
        kind: 'hook-frame-rejected',
        reason: 'frame-too-large',
        bytes,
        limit: MAX_HOOK_FRAME_BYTES,
      });
      conn.destroy();
    };
    conn.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const nl = pending.indexOf(0x0a);
      if (nl === -1) {
        if (pending.length > MAX_HOOK_FRAME_BYTES) rejectOversizedFrame(pending.length);
        return; // wait for the full line
      }
      // The byte limit covers the JSON payload and excludes its newline.
      if (nl > MAX_HOOK_FRAME_BYTES) {
        rejectOversizedFrame(nl);
        return;
      }
      // Hook shims send one newline-delimited request per connection and stop writing.
      // conn.end() below closes the connection after that single frame is handled.
      const frame = pending.subarray(0, nl).toString('utf8');
      let payload: HookPayload = {};
      try { payload = JSON.parse(frame); } catch { /* ignore */ }
      if (typeof payload.ping === 'string') { conn.end(JSON.stringify({ pong: payload.ping, instance: this.instanceId })); return; }
      let res: unknown = {};
      try { res = this.handle(payload); } catch (e) {
        console.error('[hive] hook handler failed:', e);
        // A tool call the office failed to check is not let through unchecked.
        res = payload.hook_event_name === 'PreToolUse' && payload.agent_id
          ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The office could not check this call (its guard hit an error). Try again in a moment; if it keeps happening, tell the human.' } }
          : {};
      }
      conn.end(JSON.stringify(res ?? {}));
    });
    conn.on('error', () => { /* shim hung up — ignore */ });
  }

  /** Connect to the path and ask who is there. */
  private probe(sock: string, timeoutMs = 750): Promise<PathOwner> {
    return new Promise((resolve) => {
      let settled = false;
      let connected = false;
      let data = '';
      const nonce = randomUUID();
      const finish = (v: PathOwner): void => {
        if (!settled) { settled = true; resolve(v); }
        try { c.destroy(); } catch { /* noop */ }
      };
      const c = createConnection(sock, () => { connected = true; c.write(JSON.stringify({ ping: nonce }) + '\n'); });
      c.setEncoding('utf8');
      c.on('data', (d) => { data += d; });
      c.on('end', () => {
        try {
          const r = JSON.parse(data) as { pong?: string; instance?: string };
          finish(r.pong === nonce && r.instance === this.instanceId ? 'self' : 'other');
        } catch { finish('other'); }
      });
      c.on('error', () => finish(connected ? 'other' : 'nobody'));
      setTimeout(() => finish('busy'), timeoutMs).unref();
    });
  }

  /** Let go of the current listener. Closing it is right ONLY while the path
   *  still leads to our socket (or to nothing): libuv unlink(2)s the path by NAME
   *  on close, so closing a listener whose path a live stranger has since bound
   *  deletes THEIR socket — the app is up, hooks.sock is gone, every hook
   *  allows, nothing is logged (#277). In that case the handle is abandoned
   *  instead: unreachable by path, one fd, reclaimed at exit. */
  private detach(orphan: boolean): void {
    const s = this.server;
    this.server = null;
    this.mark = null;
    this.bound = null;
    if (!s) return;
    if (orphan) {
      try { s.unref(); } catch { /* noop */ }
      this.orphans.push(s);
      return;
    }
    try { s.close(); } catch { /* noop */ }
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    // Synchronous (quit and relaunch paths cannot wait for a probe): the file
    // at the path is ours → close, and libuv removes it; missing → close, the
    // unlink is a no-op; a DIFFERENT file → someone else bound the path after
    // us, leave their socket alone and abandon ours.
    const sock = this.bound?.path ?? null;
    const now = sock && process.platform !== 'win32' ? markOf(sock) : null;
    const stranger = !!this.mark && !!now && !sameMark(this.mark, now);
    this.detach(stranger);
  }

  /** The transcript file of an agent's CURRENT session, if any hook has fired. */
  transcriptPath(agentId: string): string | undefined {
    return this.transcriptPaths.get(agentId);
  }

  /** The latest context-window accounting for an agent (current tokens + the real
   *  window size), or undefined if no statusLine tick has fired for it yet. */
  contextFor(agentId: string): { tokens: number; limit: number; ts: number } | undefined {
    return this.contextById.get(agentId);
  }

  private handle(p: HookPayload): unknown {
    const agentId = p.agent_id ?? undefined;
    const event = p.hook_event_name ?? 'Unknown';
    this.onEvent?.(agentId, event, p.message);
    if (agentId) this.usage.noteEvent(agentId, event, p.tool_name);
    if (agentId && typeof p.transcript_path === 'string' && p.transcript_path) {
      this.transcriptPaths.set(agentId, p.transcript_path);
    }

    // Status-line payloads carry the session's EXACT context accounting —
    // current tokens AND the real window size (200k vs 1M, which nothing else
    // exposes). Forward to the renderer for the agent-card context gauge.
    // Handled FIRST and returned early: this is pure telemetry from the
    // statusLine shim, not a real hook boundary — it must never trip the
    // HALT gate or feed the breaker's loop detector below. The early return
    // also (deliberately) skips recordSession for status ticks: a statusLine
    // payload's session_id adds nothing the real hooks don't already record,
    // and telemetry should never write to the registry. transcript_path IS
    // still captured above, where every payload shape benefits from it.
    if (event === 'Status') {
      const rl = parseRateLimits((p as { rate_limits?: unknown }).rate_limits);
      if (rl) {
        this.rateLimits = rl;
        this.getWebContents()?.send('hive:rateLimits', rl);
        try { this.onRateLimits?.(agentId, rl); } catch (e) { console.error('[hooks] onRateLimits:', e); }
      }
      const cw = p.context_window;
      if (agentId && cw && typeof cw.total_input_tokens === 'number'
        && typeof cw.context_window_size === 'number' && cw.context_window_size > 0) {
        // Retain for main-side reads (voice get_agent_detail / list_agents) …
        this.contextById.set(agentId, {
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size,
          ts: Date.now()
        });
        // … and forward live to the renderer's agent-card context gauge.
        this.getWebContents()?.send('hive:contextUpdate', {
          agentId,
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size
        });
      }
      return {};
    }

    // 7C.3 — a graceful operator HALT overrides everything (incl. the inbox
    // drain below): stop the agent CLEANLY at this hook boundary rather than
    // killing the PTY. session_id is in the payload for a later --resume.
    if (agentId && this.control?.shouldHalt(agentId)) {
      this.emit(agentId, event, p);
      return { continue: false, stopReason: 'Halted by the operator from the floor.' };
    }

    // Capture the Claude Code session id for idempotent --resume + cost dedup
    // (Lane A #6.6a). Cheap: recordSession writes only when it changes.
    if (agentId && p.session_id) this.hive.recordSession(agentId, p.session_id);

    // CostSample — synthesized by the proxy-bridge sidecar (qwen) on every
    // response with usage. Persist it to the SAME cost ledger as Claude's OTel
    // path, keyed by the synthesized session_id, then return early so cost stays
    // OUT of the Claude-only OTel/breaker/drain paths below. `usd` is the fallback
    // per-model estimate (a local model normally costs ~$0, but the row keeps the
    // accounting schema uniform). Pure telemetry — never feeds the loop detector.
    // Each sample is ONE response; the ledger row is the session's running total
    // (the shape Claude's rows have and the lifetime fold expects), summed in
    // `usage`, which is also where fleet.json reads these agents' tokens.
    if (event === 'CostSample') {
      if (agentId && p.session_id) {
        const input = p.input ?? 0;
        const output = p.output ?? 0;
        const cacheRead = p.cache_read ?? 0;
        const cacheCreation = p.cache_creation ?? 0;
        this.hive.appendCostLedger(this.usage.addCost(agentId, p.session_id, {
          input,
          output,
          cacheRead,
          cacheCreation,
          model: p.model ?? '',
          // The CLI's own figure when it gives one (Pi knows its providers'
          // prices, and a local model costs 0); else the per-model estimate.
          usd: typeof p.usd === 'number' && Number.isFinite(p.usd) && p.usd >= 0 ? p.usd : estimateCostUsd(p.model, {
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheCreation
          })
        }));
      }
      return {};
    }

    // Feed the breaker its hook-derived loop signal: a tool that actually ran.
    // A repeated identical (name+input) PostToolUse is the runaway-loop tell.
    if (event === 'PostToolUse' && agentId) {
      this.breaker?.recordToolUse(agentId, p.tool_name, p.tool_input);
    }

    // A human just spoke to this agent (issue #376): stamp the third progress
    // clock the no-progress arm reads. A conversation is prose in, prose out —
    // no hive file changes, no tool spans — which the arm otherwise reads as
    // "generating tokens without coordinating". A runaway loop is ONE prompt
    // followed by many tool calls, so this clock goes stale exactly when it
    // should and blinds nothing.
    if (event === 'UserPromptSubmit' && agentId) {
      this.breaker?.recordUserPrompt(agentId);
    }

    // Compaction exemption (issue #109): PreCompact opens it so the compaction
    // token burst can't trip the Δoutput arms; PostCompact — or any SessionStart,
    // since a fresh session makes in-flight compaction state moot — closes it
    // down to the trailing grace (a no-op when nothing was compacting).
    if (event === 'PreCompact' && agentId) this.breaker?.recordCompactStart(agentId);
    if ((event === 'PostCompact' || event === 'SessionStart') && agentId) {
      this.breaker?.recordCompactEnd(agentId);
    }

    // A subagent ending is not its caller ending its turn: no "finished" notice.
    if (event === 'SubagentStop') { this.emit(agentId, event, p); return {}; }
    if (event === 'Stop' && agentId) {
      // Respect any upstream Stop hook that already re-entered this boundary.
      if (p.stop_hook_active) { this.emit(agentId, event, p); return {}; }
      // Never turn unread hive mail into a forced continuation at Stop. That old
      // path bypassed terminal-draft/HITL safety and could spend credits while a
      // user was answering a question. Inbox files remain durable; the renderer
      // wakes the agent later through its guarded idle-only delivery path.
      this.notify(agentId ?? 'Agent', 'finished — idle', agentId);
      this.emit(agentId, event, p);
      return {};
    }

    // Git off and its folders (Capabilities): refused here, for every CLI whose
    // hook can refuse a call, before the operator gate below.
    if (event === 'PreToolUse' && agentId) {
      const policy = this.hive.guardFor?.(agentId);
      // p.cwd: where its shell is now (relative paths resolve there, not in
      // the folder it was started in).
      const v = policy ? guardToolCall(p.tool_name, p.tool_input, policy, homedir(), typeof p.cwd === 'string' ? p.cwd : undefined) : null;
      if (v) {
        this.emitControl(agentId, p.tool_name, v.reason);
        this.emit(agentId, event, p, true);
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: v.reason
          }
        };
      }
    }

    // 7C.1 — HITL gate: deny a tool call at the PreToolUse boundary when the
    // agent is paused or this tool is gated. Race-free (immediate return, no
    // renderer round-trip → can't hit the shim timeout). Slow human APPROVAL is
    // deliberately left to Claude's native permission prompt.
    if (event === 'PreToolUse' && agentId && this.control) {
      const d = this.control.toolDecision(agentId, p.tool_name ?? '');
      if (d.deny) {
        this.emitControl(agentId, p.tool_name, d.reason);
        this.emit(agentId, event, p);
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: d.reason ?? 'Denied by operator.'
          }
        };
      }
    }

    // 7C.2 — mid-run steering: inject queued operator guidance as context on the
    // next eligible hook (no fragile typing into the TUI). Delivered once.
    // Merged with the roster line below so the two injections never displace each
    // other (only ONE additionalContext can be returned per hook).
    let steer: string | null = null;
    if ((event === 'UserPromptSubmit' || event === 'PostToolUse') && agentId && this.control) {
      steer = this.control.takeSteer(agentId) ?? null;
    }

    // Keep god's roster CURRENT. fleet.json is always fresh on disk, but god's
    // context is not: after a restart it resumes a transcript describing the old
    // floor and messages agents that are long gone. Push the live roster in as
    // additionalContext at the start of each session and on every prompt, so god
    // knows the floor all the time instead of only when it remembers to Read.
    // God-only and one line — every other agent is unaffected.
    const wantsRoster = (event === 'SessionStart' || event === 'UserPromptSubmit')
      && !!agentId && this.hive.isGod(agentId);
    // Hand the roster the LIVE context-window occupancy (contextById) so each
    // agent line can carry a `ctx NN%` — god then sees whose context is nearly
    // full when it routes work, instead of guessing from cumulative token spend.
    let roster = wantsRoster
      ? this.hive.rosterContext((id) => this.contextFor(id))
      : null;
    // Only when it tells something new (a session start, or who is on the floor,
    // their roles, holds, inbox, breaker or a nearly full context changed): it
    // used to ride on every prompt, inbox nudges included.
    if (roster && agentId) {
      const sig = rosterSignature(roster);
      const sessionId = p.session_id ?? null;
      const last = this.deliveredRosterByAgent.get(agentId);
      if (event !== 'SessionStart' && last && last.sessionId === sessionId && last.sig === sig) roster = null;
      else this.deliveredRosterByAgent.set(agentId, { sessionId, sig });
    }

    // Standing goal (hire Briefing) — durable roster field, re-read every cycle so
    // an Edit Agent save is picked up on the next UserPromptSubmit without
    // restarting the worker. Deliver it once at SessionStart, then only when its
    // value changes; repeating an unchanged briefing on every prompt can make it
    // one of the largest elements in a long transcript. Kept out of
    // --append-system-prompt (volatile-free cache invariant); lives on the live
    // hook channel instead.
    const wantsGoal = (event === 'SessionStart' || event === 'UserPromptSubmit') && !!agentId;
    const goalRaw = wantsGoal ? (this.getStandingGoal?.(agentId) ?? null) : null;
    let goal: string | null = null;
    if (wantsGoal) {
      const sessionId = p.session_id ?? null;
      const delivered = this.deliveredGoalByAgent.get(agentId);
      const newSession = !delivered || delivered.sessionId !== sessionId;
      const changed = !!delivered && delivered.sessionId === sessionId && delivered.goal !== goalRaw;
      if (event === 'SessionStart' || newSession || changed) {
        this.deliveredGoalByAgent.set(agentId, { sessionId, goal: goalRaw });
        if (goalRaw) {
          goal = `<goal>\n${goalRaw}\n</goal>`;
        } else if (changed && delivered?.goal) {
          // Silence would leave the old briefing alive in the model's context.
          // Explicitly revoke it when the operator clears the durable field.
          goal = '<goal>\n[Cleared by the operator. Stop following the previous standing goal.]\n</goal>';
        }
      }
    }

    // A WebFetch that got no page: tell the agent about the office browser now,
    // at the moment it needs it, instead of in its prompt.
    const webHint = p.tool_name === 'WebFetch' && webFetchFailed(event, p.error, p.tool_response) ? WEB_FETCH_HINT : null;

    if (steer || roster || goal || webHint) {
      this.emit(agentId, event, p);
      return {
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: [webHint, roster, goal, steer].filter(Boolean).join('\n\n')
        }
      };
    }

    // A Notification hook that means "the agent is blocked waiting for the user"
    // (idle prompt) deserves a desktop toast too — distinct from a permission
    // request, which surfaces natively in the agent's own Claude Code session
    // (approvable remotely via /remote-control).
    if (
      event === 'Notification' &&
      (p.notification_type === 'idle' ||
        (p.message ?? '').toLowerCase().includes('waiting for your input'))
    ) {
      this.notify(agentId ?? 'Agent', p.message ?? 'needs your attention', agentId);
    }

    // Forward everything else to the renderer so avatars reflect real activity.
    this.emit(agentId, event, p);
    return {};
  }

  /** Fire a native desktop notification — gated on the user's `notifications`
   *  setting. Only the OS toast is gated; the hive:hookEvent emit is always sent
   *  so avatars/UI stay live regardless. Best-effort: never throw into the hook. */
  private notify(title: string, body: string, agentId?: string): void {
    if (!this.getConfig().notifications) return;
    try {
      if (!Notification.isSupported()) return;
      // The agent's name rather than its id, and its face as the icon.
      const who = agentId ? this.notifyAs?.(agentId) : undefined;
      new Notification({ title: who?.name ?? title, body, ...(who?.icon ? { icon: who.icon } : {}) }).show();
    } catch { /* notifications unsupported on this platform — ignore */ }
  }

  /** Tell the renderer a tool call was gated/denied (#7C.1) so it can surface it
   *  (toast / control strip) — distinct from the avatar hook stream. */
  private emitControl(agentId: string, tool: string | undefined, reason: string | undefined): void {
    this.getWebContents()?.send('control:approvalRequest', { agentId, tool, reason });
  }

  /** Told about every step-worthy event as it happens (main links deliverables to tasks). */
  onStep?: (agentId: string, e: HookEvent) => void;

  /** Recent step-worthy events per agent, for the steps timeline (memory only). */
  private readonly stepLog = new Map<string, HookEvent[]>();

  /** What an agent has done lately, oldest first. */
  stepsFor(agentId: string): HookEvent[] {
    return [...(this.stepLog.get(agentId) ?? [])];
  }

  /** Forget an agent's steps (it left the floor). */
  clearSteps(agentId: string): void {
    this.stepLog.delete(agentId);
  }

  private writtenFiles(agentId: string | undefined, p: HookPayload): string[] {
    let cwd = p.cwd;
    if (!cwd && agentId) { try { cwd = this.hive.registry().agents[agentId]?.cwd; } catch { /* no registry */ } }
    // Write tools and shell writes (`echo … >> research/x.md`); a Linux path
    // from an agent inside WSL stays one (main maps it later).
    return callWrittenFiles(p.tool_name, p.tool_input, cwd);
  }

  private emit(agentId: string | undefined, event: string, p: HookPayload, blocked = false): void {
    // For the steps timeline: what the tool was asked to do (redacted, short), or
    // the words of a prompt. Kept in memory only, never written to disk.
    if (event === 'UserPromptSubmit' && agentId && p.prompt) this.lastPrompts.set(agentId, { text: redact(p.prompt).slice(0, 8000), ts: Date.now() });
    const detail = event === 'UserPromptSubmit'
      ? (p.prompt ? redact(p.prompt).slice(0, 400) : undefined)
      : STEP_EVENTS.has(event) ? summarizeToolInput(p.tool_name, p.tool_input) || undefined : undefined;
    // Which files a write writes, for any CLI, made absolute against the folder
    // the agent works in (Codex and OpenCode patches name them relatively).
    // Post too: some CLIs only report a tool once it ran (Codex builds, the qwen proxy, grok).
    const files = (event === 'PreToolUse' || event === 'PostToolUse') && !blocked ? this.writtenFiles(agentId, p) : [];
    const payload: HookEvent = {
      agentId,
      event,
      tool: p.tool_name,
      notificationType: p.notification_type,
      source: p.source,
      message: p.message,
      blocked,
      ...(detail ? { detail } : {}),
      ...(files.length ? { files } : {}),
      ...(event === 'Stop' && typeof p.last_assistant_message === 'string' && p.last_assistant_message.trim()
        ? { reply: redact(p.last_assistant_message).slice(0, 2000) } : {}),
      ts: Date.now()
    };
    if (!validateHookEvent(payload)) {
      console.warn('[hive] rejected invalid hook event:', event);
      return;
    }
    // A blocked call never started a subagent.
    if (!blocked && this.subagents.onHook(agentId, event, p)) {
      try { this.onSubagentsChanged?.(); } catch (e) { console.error('[hooks] onSubagentsChanged:', e); }
    }
    if (agentId && STEP_EVENTS.has(event)) {
      const log = this.stepLog.get(agentId) ?? [];
      log.push(payload);
      if (log.length > 600) log.splice(0, log.length - 600);
      this.stepLog.set(agentId, log);
      try { this.onStep?.(agentId, payload); } catch (e) { console.error('[hooks] onStep:', e); }
    }
    this.getWebContents()?.send('hive:hookEvent', payload);
  }
}
