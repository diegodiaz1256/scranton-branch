/**
 * Offices that run inside WSL (Windows only).
 *
 * Where an office lives decides where it runs: a floor at
 * `\\wsl.localhost\<distro>\home\you\offices\x` (or `\\wsl$\…`) is a WSL
 * floor — its agents, git and tools run inside that distro — and a floor at
 * `G:\…` runs on Windows as before. Nothing else records the choice, so a WSL
 * floor opened from "recent" is still a WSL floor.
 *
 * The app itself stays on Windows. It reads the office through the UNC path
 * (main's file IO is unchanged) and starts processes inside the distro through
 * `wsl.exe`, translating paths on the way in.
 *
 * Electron-free and mostly pure, for tests.
 */
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface WslLocation { distro: string; linuxPath: string }

const UNC = /^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]([^\\/]+)([\\/].*)?$/i;

/** The distro and Linux path of a `\\wsl.localhost\…` / `\\wsl$\…` path, else null. */
export function parseWslPath(p: string | null | undefined): WslLocation | null {
  if (!p) return null;
  const m = UNC.exec(p.trim());
  if (!m) return null;
  const rest = (m[3] ?? '/').replace(/\\/g, '/').replace(/\/+/g, '/');
  const linuxPath = rest.length > 1 ? rest.replace(/\/$/, '') : '/';
  return { distro: m[2], linuxPath };
}

/** Where an agent with this folder runs: in the distro of a `\\wsl.localhost\…`
 *  folder, or, on a WSL floor (`floorDistro`), in that distro for a Windows
 *  folder too (C:\x → /mnt/c/x). A floor's agents all run in its distro: the hive
 *  sets them up for it (hooks, bubblewrap), so starting one on Windows because
 *  its folder is C:\… ran pi's bubblewrap through cmd.exe ("the command line is
 *  too long"). The folder stays a Windows path for the app, which cannot reach
 *  /mnt/c through \\wsl.localhost. */
export function agentWslPlace(cwd: string | null | undefined, floorDistro?: string | null): WslLocation | null {
  const w = parseWslPath(cwd);
  if (w) return w;
  if (!floorDistro || !cwd || !/^[A-Za-z]:[\\/]/.test(cwd.trim())) return null;
  return { distro: floorDistro, linuxPath: toLinuxPath(cwd.trim(), floorDistro) ?? cwd };
}

let floorDistroSource: () => string | null | undefined = () => null;
/** Where code without the hive at hand (transcripts) learns the floor's distro. */
export function setWslFloorSource(source: () => string | null | undefined): void { floorDistroSource = source; }
/** The open floor's distro when it is a WSL floor (on Windows), else null. */
export function wslFloorDistro(): string | null { try { return floorDistroSource() ?? null; } catch { return null; } }

export function isWslPath(p: string | null | undefined): boolean {
  return parseWslPath(p) !== null;
}

/** The Windows (UNC) path of a Linux path inside a distro. */
export function toWslUnc(distro: string, linuxPath: string): string {
  const clean = linuxPath.replace(/\/+$/, '') || '/';
  return `\\\\wsl.localhost\\${distro}${clean === '/' ? '\\' : clean.replace(/\//g, '\\')}`;
}

/**
 * A path as a process inside `distro` sees it: its own UNC paths become Linux
 * paths, Windows drive paths become /mnt/<drive>/…, anything else is returned
 * unchanged. Another distro's UNC path has no Linux equivalent: null.
 */
export function toLinuxPath(p: string, distro: string): string | null {
  const w = parseWslPath(p);
  if (w) return w.distro.toLowerCase() === distro.toLowerCase() ? w.linuxPath : null;
  const d = /^([A-Za-z]):[\\/]?(.*)$/.exec(p);
  if (d) {
    const rest = d[2].replace(/\\/g, '/').replace(/\/+$/, '');
    return `/mnt/${d[1].toLowerCase()}${rest ? `/${rest}` : ''}`;
  }
  return p;
}

/**
 * A path an agent INSIDE `distro` wrote (a request file, a hook payload) as
 * the Windows app must open it: `/home/u/x` → `\\wsl.localhost\<distro>\home\u\x`,
 * `~` / `~/x` under the distro user's home, `/mnt/c/x` → `C:\x`. Anything else
 * (already a Windows or UNC path, or relative) is returned unchanged.
 */
export function fromLinuxPath(p: string, distro: string, home?: () => string | null): string {
  const t = p.trim();
  if (t === '~' || t.startsWith('~/')) {
    const h = home?.();
    if (!h) return t;
    return t === '~' ? h : `${h.replace(/[\\/]+$/, '')}\\${t.slice(2).replace(/\//g, '\\')}`;
  }
  const mnt = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(t);
  if (mnt) return `${mnt[1].toUpperCase()}:\\${(mnt[2] ?? '').replace(/\//g, '\\')}`;
  if (t.startsWith('/')) return toWslUnc(distro, t);
  return t;
}

/** Rewrite every UNC path of `distro` inside a string (prompts, settings, env
 *  values), and every Windows drive path to its /mnt/<drive> path: inside the
 *  distro that is the only way to reach it (the app's resources, userData). A
 *  quoted drive path may hold spaces ("C:\Program Files\…"); an unquoted one
 *  ends at the first space. The same holds for a UNC path of `distro`. */
export function linuxizeText(text: string, distro: string): string {
  // The distro name must end there: distro `Ubuntu` is not `Ubuntu-22.04`
  // (no name character, nor a dot followed by one, may come next), while
  // punctuation after it is fine: "(\\wsl.localhost\Ubuntu)." or "…\Ubuntu, then".
  const unc = `[\\\\/]{2}(?:wsl\\.localhost|wsl\\$)[\\\\/]${distro.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`;
  const quoted = new RegExp(`(["'\`])${unc}((?:[\\\\/][^"'\`\\r\\n]*)?)\\1`, 'gi');
  const re = new RegExp(`${unc}((?:[\\\\/][^\\s"'\`<>|]*)?)`, 'gi');
  const linux = (rest: string): string => (rest ? rest.replace(/\\/g, '/') : '/');
  const drive = (d: string, rest: string): string => {
    const r = rest.replace(/\\/g, '/').replace(/\/+$/, '');
    return `/mnt/${d.toLowerCase()}${r ? `/${r}` : ''}`;
  };
  return text
    .replace(quoted, (_m, q: string, rest: string) => `${q}${linux(rest)}${q}`)
    .replace(re, (_m, rest: string) => linux(rest))
    .replace(/(["'`])([A-Za-z]):\\([^"'`\r\n]*)\1/g, (_m, q: string, d: string, rest: string) => `${q}${drive(d, rest)}${q}`)
    .replace(/(^|[\s=(:,;])([A-Za-z]):\\([^\s"'`<>|]*)/g, (_m, pre: string, d: string, rest: string) => `${pre}${drive(d, rest)}`);
}

/** An environment value for a process inside `distro`. A value that IS one
 *  path (KG_ROOT, KG_CLI, HIVE_ROOT…), a drive path or a UNC path, may hold
 *  spaces and is translated whole; anything else goes through linuxizeText. */
export function linuxizeEnvValue(v: string, distro: string): string {
  if (!v.includes(';') && (/^[A-Za-z]:[\\/]/.test(v) || parseWslPath(v))) return toLinuxPath(v, distro) ?? v;
  return linuxizeText(v, distro);
}

/** Whole paths (dropped files) for an agent inside `distro`: each becomes its
 *  Linux path, spaces and all; with no distro, or for another distro's files
 *  (no Linux path here), the path is kept. Non-strings are dropped. */
export function agentSidePaths(paths: unknown[], distro: string | null | undefined): string[] {
  const list = paths.filter((p): p is string => typeof p === 'string' && p.length > 0);
  return distro ? list.map((p) => toLinuxPath(p, distro) ?? p) : list;
}

/** Does this text name a Windows path linuxizeText would rewrite (a drive
 *  path or a WSL UNC path)? Cheap, for every write into a terminal. */
export function hasWindowsPath(text: string): boolean {
  return text.includes(':\\') || /[\\/]{2}wsl(?:\.localhost|\$)[\\/]/i.test(text);
}

/** Output of wsl.exe as text. wsl.exe's own messages are UTF-16LE (with a
 *  BOM or not), what the Linux side prints is UTF-8: UTF-16 is told apart by
 *  its NUL high bytes, which plain text never has. Decoding UTF-16 as UTF-8
 *  garbled every non-ASCII letter ("distribución") and left NULs between
 *  the rest, so describeWslError's patterns missed localized errors. */
export function decodeWslOutput(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Buffer.isBuffer(raw)) return raw == null ? '' : String(raw);
  const utf16 = (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) || (() => {
    const n = Math.min(raw.length, 1024) & ~1;
    let zeros = 0;
    for (let i = 1; i < n; i += 2) if (raw[i] === 0) zeros++;
    return n > 0 && zeros * 4 >= n / 2;
  })();
  return (utf16 ? raw.toString('utf16le') : raw.toString('utf8')).replace(/^﻿/, '');
}

/** A failed wsl.exe call with its stderr decoded (decodeWslOutput) into both
 *  `stderr` and the message, so callers that show `e.message` read words. */
function wslFailure(err: unknown): Error {
  const e = (err instanceof Error ? err : new Error(String(err))) as Error & { stderr?: unknown };
  const text = decodeWslOutput(e.stderr).replace(/\0/g, '').trim();
  e.stderr = text;
  if (text) e.message = `${e.message.split(/\r?\n/)[0]}\n${text}`;
  return e;
}

/**
 * A failed wsl.exe call as a sentence a person can act on. `raw` is whatever
 * the failure carried (Error, stderr text or Buffer): wsl.exe writes UTF-16, so
 * NULs are stripped before matching. Unknown failures keep their first line.
 */
export function describeWslError(raw: unknown, distro?: string): string {
  const decode = decodeWslOutput;
  let text: string;
  if (raw instanceof Error) {
    const e = raw as Error & { code?: string; stderr?: unknown };
    text = `${e.code ?? ''} ${decode(e.stderr)} ${e.message}`;
  } else text = decode(raw);
  text = text.replace(/\uFEFF/g, '').replace(/\0/g, '').trim();
  const where = distro ? ` (${distro})` : '';
  if (/ENOENT/.test(text)) return 'wsl.exe was not found. WSL is not installed or is disabled on this computer (Windows features: "Windows Subsystem for Linux").';
  if (/EPERM|EACCES|access is denied|blocked/i.test(text)) return 'Windows refused to start wsl.exe. Security software (EDR/antivirus) or a company policy may be blocking it: ask IT to allow it, then try again.';
  if (/ETIMEDOUT|timed out|did not start/i.test(text)) return `WSL${where} took too long to answer. It may be starting up or slowed by security software: wait a moment and try again, or run "wsl --shutdown" and retry.`;
  if (/WSL_E_DISTRO_NOT_FOUND|no distribution with the supplied name|there is no distribution/i.test(text)) return `The WSL distribution${where || ''} was not found. Check the name with "wsl -l -v".`;
  if (/no installed distributions|has no installed/i.test(text)) return 'WSL has no installed distribution. Install one with "wsl --install -d Ubuntu" from an administrator PowerShell.';
  if (/virtualization|HCS_E|0x80370102|0x80370114|0x8007019e/i.test(text)) return 'WSL could not start: virtualization is off (enable it in the BIOS) or the "Virtual Machine Platform" Windows feature is disabled.';
  if (/not found|command not found/i.test(text) && /node/.test(text)) return `node is not installed inside WSL${where}. Install it there (for example with nvm) and try again.`;
  const first = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first ? first.slice(0, 300) : 'WSL failed without an error message.';
}

/** Run before every command inside a distro: a login shell already has
 *  ~/.local/bin and npm -g on PATH, but node version managers set themselves up
 *  only in interactive shells (nvm in ~/.bashrc), so load them explicitly. */
const WSL_SETUP = [
  '[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1',
  '[ -d "$HOME/.volta/bin" ] && PATH="$HOME/.volta/bin:$PATH"',
  'command -v fnm >/dev/null 2>&1 && eval "$(fnm env)"',
  // A folder that must come first (the office's `ssh` for a sandboxed agent,
  // shared/sshRelay.ts): after the version managers, which prepend too.
  '[ -n "${MD_PATH_PREPEND:-}" ] && PATH="$MD_PATH_PREPEND:$PATH"'
];
export const WSL_PRELUDE = [...WSL_SETUP, 'exec "$@"'].join('; ');

/** Arguments longer than this ride in the environment instead of argv. */
export const WSL_ARG_SPILL = 2000;
/** One variable's share of a spilled argument (Windows caps a variable at 32767). */
const WSL_ARG_CHUNK = 16000;
const SPILL_MARK = '@@md-env-arg:';
/** WSL_PRELUDE that first puts spilled arguments back together: a mark
 *  `@@md-env-arg:NAME:N` becomes the concatenation of NAME_0..NAME_{N-1},
 *  which are then unset so the agent's own processes never see them. */
export const WSL_PRELUDE_SPILLED = [
  ...WSL_SETUP,
  `a=(); for x in "$@"; do case "$x" in "${SPILL_MARK}"*) n="\${x#${SPILL_MARK}}"; v=""; for ((i=0; i<\${n##*:}; i++)); do k="\${n%:*}_$i"; v+="\${!k}"; unset "$k"; done; a+=("$v");; *) a+=("$x");; esac; done`,
  'exec "${a[@]}"'
].join('; ');

/** Long arguments out of argv. wsl.exe's whole command line is capped at
 *  32767 characters by CreateProcess, and node-pty escapes every quote and
 *  newline on top: pi's hive prompt (a positional argument) plus its
 *  bubblewrap sandbox went past it, and the agent never started ("error
 *  206", ERROR_FILENAME_EXCED_RANGE). Each long one becomes a mark in argv
 *  and its text goes in MD_ARG_<i>_<chunk>, handed over through WSLENV, so
 *  the caller must pass the returned env to wslCommand and to the process. */
export function spillLongArgs(args: string[]): { args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const out = args.map((a, i) => {
    if (a.length <= WSL_ARG_SPILL) return a;
    const name = `MD_ARG_${i}`;
    let n = 0;
    for (let at = 0; at < a.length; at += WSL_ARG_CHUNK) env[`${name}_${n++}`] = a.slice(at, at + WSL_ARG_CHUNK);
    return `${SPILL_MARK}${name}:${n}`;
  });
  return { args: out, env };
}

/**
 * Run a shell `command` inside `distro` with secrets in its environment, for
 * runners (envVault.ts). The values never go on a command line (other
 * processes can read those): they arrive on stdin as NAME=base64 lines ended
 * by a blank one, are exported, and stdin is then closed for the command.
 */
export function wslSecretRun(distro: string, cwd: string, command: string): { file: string; args: string[] } {
  const script = [
    ...WSL_SETUP,
    'while IFS= read -r l && [ -n "$l" ]; do export "${l%%=*}=$(printf %s "${l#*=}" | base64 -d)"; done',
    'exec bash -c "$1" </dev/null'
  ].join('; ');
  return { file: 'wsl.exe', args: ['-d', distro, '--cd', cwd, '--exec', 'bash', '-lc', script, 'bash', command] };
}

/** Where each of `bins` resolves inside `distro` (null when missing), with
 *  the same login shell + version managers agents get. One wsl.exe call.
 *  When wsl.exe failed, timed out or answered nothing, every bin is null AND
 *  `onError` is called: a caller must not read that as "not installed". */
export function probeInDistro(
  distro: string,
  bins: string[],
  onError?: (message: string, info: { timedOut: boolean }) => void
): Promise<Record<string, string | null>> {
  const safe = bins.filter((b) => /^[A-Za-z0-9._-]+$/.test(b));
  const script = [...WSL_SETUP, 'for b in "$@"; do printf "%s\\t%s\\n" "$b" "$(command -v "$b" 2>/dev/null)"; done'].join('; ');
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-d', distro, '--exec', 'bash', '-lc', script, 'bash', ...safe], { encoding: 'buffer', timeout: 45000, windowsHide: true }, (err, stdout) => {
      const out: Record<string, string | null> = Object.fromEntries(safe.map((b) => [b, null]));
      if (err) {
        const e = err as Error & { killed?: boolean; code?: unknown };
        onError?.(describeWslError(wslFailure(err), distro), { timedOut: !!e.killed || e.code === 'ETIMEDOUT' });
        resolve(out);
        return;
      }
      let answered = 0;
      for (const line of stdout.toString('utf8').split(/\r?\n/)) {
        const [b, p] = line.split('\t');
        if (b && b in out) { out[b] = p?.trim() || null; answered++; }
      }
      if (safe.length && !answered) onError?.(`WSL (${distro}) gave no answer`, { timedOut: false });
      resolve(out);
    });
  });
}

/** What checkBinInDistro found: a bin that is there, one that is not, or no
 *  answer from WSL (`error`), which says nothing about the bin. */
export type BinCheck = { found: true } | { found: false; error?: string };

/** How long a bin found in a distro is trusted without asking again. */
export const BIN_FOUND_TTL_MS = 10 * 60_000;
const binsFound = new Map<string, number>();
/** How long a distro whose probe timed out is taken as "not answering". */
export const WSL_SILENT_MS = 45_000;
const silentDistros = new Map<string, { until: number; error: string }>();

/**
 * Is `bin` installed inside `distro`? For a spawn's fail-fast check. A probe
 * that fails fast (wsl.exe busy under load) is retried once, and if it fails
 * again the error is returned instead of "not installed", which sent the user
 * to install a CLI they already had. A probe that timed out is not retried
 * (spawn requests are handled one after another: two 45 s waits per request
 * blocked the whole queue), and the distro is taken as not answering for
 * WSL_SILENT_MS, so the rest of the queue fails fast with the same error.
 * A bin found is remembered for BIN_FOUND_TTL_MS: many spawns ask WSL once.
 */
export async function checkBinInDistro(
  distro: string,
  bin: string,
  probe: typeof probeInDistro = probeInDistro,
  now: () => number = Date.now
): Promise<BinCheck> {
  const dkey = distro.toLowerCase();
  const key = `${dkey}\n${bin}`;
  const at = binsFound.get(key);
  if (at !== undefined && now() - at < BIN_FOUND_TTL_MS) return { found: true };
  const silent = silentDistros.get(dkey);
  if (silent && now() < silent.until) return { found: false, error: silent.error };
  let error = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const failure: { message?: string; timedOut?: boolean } = {};
    const r = await probe(distro, [bin], (m, info) => { failure.message = m; failure.timedOut = !!info?.timedOut; });
    if (failure.message === undefined) {
      silentDistros.delete(dkey);
      if (!r[bin]) return { found: false };
      binsFound.set(key, now());
      return { found: true };
    }
    error = failure.message;
    if (failure.timedOut) {
      silentDistros.set(dkey, { until: now() + WSL_SILENT_MS, error });
      break;
    }
  }
  return { found: false, error };
}

/** How to install a tool inside a WSL distro (Ubuntu/Debian), when that
 *  differs from the generic Linux hint. Node comes through nvm: installing it
 *  with apt gives an old version, and npm -g then needs sudo. */
export const WSL_INSTALL: Record<string, string> = {
  git: 'sudo apt update && sudo apt install -y git',
  node: 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && . ~/.nvm/nvm.sh && nvm install --lts',
  uv: 'curl -LsSf https://astral.sh/uv/install.sh | sh',
  bubblewrap: 'sudo apt update && sudo apt install -y bubblewrap socat'
};

/** Prints $HOME on a line of its own: the login shell may print first
 *  (a ~/.profile that echoes a greeting, without a newline even). */
const HOME_SCRIPT = 'printf \'\\n%s\\n\' "$HOME"';

/** $HOME out of HOME_SCRIPT's output: the last line that is an absolute
 *  path, so whatever a noisy profile printed before it is skipped. */
export function parseHomeOutput(out: string): string | null {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('/'));
  return lines.length ? lines[lines.length - 1].replace(/(.)\/+$/, '$1') : null;
}

/** Linux home per distro, once found. */
const homes = new Map<string, string>();
/** When finding a distro's home last failed. After a failure the sync path
 *  never calls wsl.exe again (a hung WSL froze the UI for its 30 s timeout on
 *  every retry); a retry runs in the background (distroHomeAsync) once
 *  HOME_RETRY_MS has passed, so a failure does not stick for the session. */
const homeFailedAt = new Map<string, number>();
export const HOME_RETRY_MS = 60_000;
const homeInflight = new Map<string, Promise<string | null>>();

/** The user's home in `distro` as a Linux path (cached), or null when WSL
 *  did not answer. Sync, and blocks only on the first lookup: prefer
 *  distroHomeAsync where a promise will do. */
export function distroHome(
  distro: string,
  run: (distro: string) => string = (d) => runInDistro(d, 'sh', ['-c', HOME_SCRIPT]),
  now: number = Date.now(),
  retry: (distro: string) => void = (d) => { void distroHomeAsync(d); }
): string | null {
  const cached = homes.get(distro);
  if (cached) return cached;
  const failed = homeFailedAt.get(distro);
  if (failed !== undefined) {
    if (now - failed >= HOME_RETRY_MS) retry(distro);
    return null;
  }
  let home: string | null = null;
  try { home = parseHomeOutput(run(distro)); } catch { home = null; }
  return rememberHome(distro, home, now);
}

/** distroHome without blocking the main process. One lookup per distro at a
 *  time: callers while it runs share its answer. */
export function distroHomeAsync(
  distro: string,
  run: (distro: string) => Promise<string> = (d) => runInDistroAsync(d, 'sh', ['-c', HOME_SCRIPT])
): Promise<string | null> {
  const cached = homes.get(distro);
  if (cached) return Promise.resolve(cached);
  const running = homeInflight.get(distro);
  if (running) return running;
  const p = (async () => {
    let home: string | null = null;
    try { home = parseHomeOutput(await run(distro)); } catch { home = null; }
    return rememberHome(distro, home, Date.now());
  })().finally(() => homeInflight.delete(distro));
  homeInflight.set(distro, p);
  return p;
}

function rememberHome(distro: string, home: string | null, now: number): string | null {
  if (home) { homes.set(distro, home); homeFailedAt.delete(distro); } else homeFailedAt.set(distro, now);
  return home;
}

/** The user's home in `distro` as a Windows UNC path (cached), or null when
 *  WSL does not answer. */
export function distroHomeUnc(distro: string): string | null {
  const home = distroHome(distro);
  return home ? toWslUnc(distro, home) : null;
}

/** The stdin wslSecretRun reads its secrets from. */
export function secretStdin(secrets: Record<string, string>): string {
  return Object.entries(secrets)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}=${Buffer.from(v, 'utf8').toString('base64')}\n`).join('') + '\n';
}

/**
 * The `wsl.exe` invocation that runs `file args` inside `distro`, in `cwd`
 * (a Linux path), with `env` set: a login shell plus WSL_PRELUDE, so tools a
 * user installed the usual way (nvm, ~/.local/bin, npm -g) are found.
 *
 * `env` never goes on the command line (process lists, EDR and audit logs
 * record it, and agents carry API keys and broker tokens): the caller puts the
 * returned `env` into the wsl.exe process's environment, and WSLENV, which
 * names them, makes wsl.exe hand them to the distro. Values pass verbatim.
 */
export function wslCommand(
  distro: string,
  cwd: string,
  file: string,
  args: string[],
  env: Record<string, string> = {},
  inherited: string | undefined = process.env.WSLENV
): { file: string; args: string[]; env: Record<string, string> } {
  const vars = Object.fromEntries(Object.entries(env).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)));
  const names = Object.keys(vars);
  // Arguments put through spillLongArgs (whose env the caller passes here) are rebuilt first.
  const prelude = args.some((a) => a.startsWith(SPILL_MARK)) ? WSL_PRELUDE_SPILLED : WSL_PRELUDE;
  return {
    file: 'wsl.exe',
    args: ['-d', distro, '--cd', cwd, '--exec', 'bash', '-lc', prelude, 'bash', file, ...args],
    env: names.length ? { ...vars, WSLENV: [...names, ...(inherited ? [inherited] : [])].join(':') } : {}
  };
}

/** How to run `git args` in `cwd`: inside the distro when cwd is a WSL
 *  floor (absolute path arguments translated), else plain git. Git must run
 *  where the repo lives: a worktree made by Windows git records Windows paths
 *  that git inside Linux cannot follow, and the other way round. */
export function gitInvocation(cwd: string, args: string[], platform: string = process.platform): { file: string; args: string[]; cwd?: string; distro?: string } {
  const w = platform === 'win32' ? parseWslPath(cwd) : null;
  if (!w) return { file: 'git', args, cwd };
  const mapped = args.map((a) => (/^[A-Za-z]:[\\/]/.test(a) || isWslPath(a) ? toLinuxPath(a, w.distro) ?? a : a));
  if (gitIsLight(mapped)) {
    return { file: 'wsl.exe', args: ['-d', w.distro, '--cd', w.linuxPath, '--exec', 'sh', '-c', `${WSL_GIT_PATH}; exec git "$@"`, 'sh', ...mapped], distro: w.distro };
  }
  return { ...wslCommand(w.distro, w.linuxPath, 'git', mapped), distro: w.distro };
}

/** PATH for git run without a login shell: the system folders first, then
 *  where a user's own git helpers usually live (git-lfs from ~/.local/bin or
 *  Homebrew), then whatever wsl.exe started with. */
export const WSL_GIT_PATH = 'PATH="/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:/home/linuxbrew/.linuxbrew/bin:$PATH"';

/** git subcommands that run no hook and ask for no credential. */
const GIT_LIGHT = new Set([
  'status', 'rev-parse', 'log', 'branch', 'rev-list', 'diff', 'show', 'for-each-ref', 'ls-files', 'cat-file',
  'symbolic-ref', 'describe', 'show-ref', 'merge-base', 'ls-tree', 'check-ignore', 'blame', 'name-rev',
  'config', 'add', 'reset', 'rm', 'mv', 'update-index', 'init', 'restore'
]);

/**
 * Can this git call skip the login shell (`bash -lc` + nvm & co, WSL_PRELUDE)?
 * That shell costs ~100 ms on every call, and the git panels poll git every
 * 4 s. Only a call that may run a hook (commit, checkout, merge, push…) or a
 * credential helper (fetch, push, pull…) needs the user's full setup: a husky
 * hook needs node from nvm. A commit with hooks off (`-c core.hooksPath=/dev/null`,
 * the hive's own commits) runs none.
 */
export function gitIsLight(args: string[]): boolean {
  let hooksOff = false;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '-c' || a === '-C') {
      if (a === '-c' && /^core\.hooksPath=\/dev\/null$/i.test(args[i + 1] ?? '')) hooksOff = true;
      i++;
      continue;
    }
    if (!a.startsWith('-')) break;
  }
  const sub = args[i];
  if (!sub) return false;
  return GIT_LIGHT.has(sub) || (sub === 'commit' && hooksOff);
}

/** `wsl.exe -l -q` prints UTF-16LE with NULs and a BOM: decode and split. */
export function parseDistroList(raw: Buffer | string): string[] {
  const text = typeof raw === 'string' ? raw : raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8');
  return text.replace(/^\uFEFF/, '').replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim())
    .filter((s) => s && !/^docker-desktop/i.test(s));
}

/** Installed WSL distros (empty when WSL is missing or broken). */
export function listDistros(): Promise<{ ok: boolean; distros: string[]; error?: string }> {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, distros: [], error: 'WSL is a Windows feature' });
  return new Promise((resolve) => {
    execFile('wsl.exe', ['-l', '-q'], { encoding: 'buffer', windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) {
        const out = Buffer.isBuffer(stderr) && stderr.length ? stderr : Buffer.isBuffer(stdout) && stdout.length ? stdout : null;
        const code = (err as NodeJS.ErrnoException).code;
        resolve({ ok: false, distros: [], error: describeWslError(code && !out ? err : out ?? err) });
        return;
      }
      resolve({ ok: true, distros: parseDistroList(stdout) });
    });
  });
}

/** Run a command inside a distro and return its stdout (throws on failure). */
export function runInDistro(distro: string, cmd: string, args: string[], cwd = '~'): string {
  const c = wslCommand(distro, cwd, cmd, args);
  try {
    return execFileSync(c.file, c.args, { encoding: 'buffer', windowsHide: true, timeout: 30_000 }).toString('utf8').trim();
  } catch (e) {
    throw wslFailure(e);
  }
}

/** The wsl.exe arguments that run a system tool (`ln`, `sh`, `mkdir`) inside
 *  `distro` directly: no login shell, no nvm (WSL_PRELUDE), which cost ~100 ms
 *  of each call. Only for tools every distro has in /usr/bin or /bin. */
export function wslDirectArgs(distro: string, file: string, args: string[], cwd = '/'): string[] {
  return ['-d', distro, '--cd', cwd, '--exec', file, ...args];
}

/** runInDistro for a system tool (wslDirectArgs): still sync, but about half
 *  the wait. */
export function runInDistroDirect(distro: string, file: string, args: string[], cwd = '/'): string {
  return execFileSync('wsl.exe', wslDirectArgs(distro, file, args, cwd), { encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
}

/** runInDistro without blocking: for anything the main process does while
 *  the UI is up (a sync wsl.exe call freezes every window until it returns). */
export function runInDistroAsync(distro: string, cmd: string, args: string[], cwd = '~'): Promise<string> {
  const c = wslCommand(distro, cwd, cmd, args);
  return new Promise((resolve, reject) => {
    execFile(c.file, c.args, { encoding: 'buffer', windowsHide: true, timeout: 30_000 }, (err, stdout) => {
      if (err) reject(wslFailure(err)); else resolve(stdout.toString('utf8').trim());
    });
  });
}

/**
 * Claude Code keeps its temp files in `${CLAUDE_CODE_TMPDIR:-${TMPDIR:-/tmp}}/claude-<uid>`
 * and refuses to start when that folder is not the user's own with sane
 * permissions ("Temp directory … is not readable … Refusing to use it", or
 * "is owned by uid …"). /tmp is wiped on every WSL restart and shared with
 * every identity in the distro, so a WSL office's agents kept failing until
 * someone fixed /tmp/claude-<uid> by hand. This script makes the folder under
 * the user's own cache instead, persistent and private (700, repaired if it
 * was changed), and prints it on the last line. Claude creates claude-<uid>
 * inside it itself.
 */
export const AGENT_TMP_SCRIPT = 'd="${XDG_CACHE_HOME:-$HOME/.cache}/scranton-branch/tmp"; mkdir -p "$d" && chmod 700 "$d" && printf \'\\n%s\\n\' "$d"';

/** The folder to hand a WSL agent as CLAUDE_CODE_TMPDIR (see AGENT_TMP_SCRIPT),
 *  made and repaired now; null when the distro did not answer (the agent then
 *  falls back to Claude's default). */
export async function wslAgentTmpDir(distro: string): Promise<string | null> {
  try {
    const last = (await runInDistroAsync(distro, 'sh', ['-c', AGENT_TMP_SCRIPT])).split(/\r?\n/).pop()?.trim() ?? '';
    return last.startsWith('/') ? last : null;
  } catch { return null; }
}

/**
 * Create `~/offices/<name>` inside `distro` and return its Windows (UNC) path.
 * The name is reduced to a safe folder name. Async: wsl.exe may take seconds
 * (or start the distro), and a sync call froze every window meanwhile.
 */
export async function createWslOffice(distro: string, name: string, run: typeof runInDistroAsync = runInDistroAsync): Promise<{ ok: boolean; path?: string; error?: string }> {
  const folder = name.trim().replace(/[^A-Za-z0-9 ._-]+/g, '').replace(/\s+/g, '-').slice(0, 60);
  if (!folder || folder.startsWith('.')) return { ok: false, error: 'give the office a name' };
  try {
    // Asked here rather than through distroHomeAsync: a failure keeps its reason.
    const home = homes.get(distro)
      ?? rememberHome(distro, parseHomeOutput(await run(distro, 'sh', ['-c', HOME_SCRIPT])), Date.now());
    if (!home) return { ok: false, error: `could not find your home folder in ${distro}` };
    const linux = `${home === '/' ? '' : home}/offices/${folder}`;
    await run(distro, 'mkdir', ['-p', linux]);
    return { ok: true, path: toWslUnc(distro, linux) };
  } catch (e) {
    return { ok: false, error: `${distro}: ${describeWslError(e, distro)}` };
  }
}

/** Does this .wslconfig text turn on mirrored networking? Quotes and a
 *  trailing comment are allowed, as WSL itself reads them. */
export function wslconfigMirrored(cfg: string): boolean {
  return /^\s*networkingMode\s*=\s*["']?mirrored["']?\s*(?:[#;].*)?$/im.test(cfg);
}

/** Does .wslconfig turn on mirrored networking (agents reach the app on localhost)? */
export function mirroredNetworking(): boolean {
  try {
    return wslconfigMirrored(readFileSync(join(homedir(), '.wslconfig'), 'utf8'));
  } catch {
    return false;
  }
}

/** Is the distro actually running with mirrored networking? .wslconfig is
 *  not the only way to turn it on (the WSL Settings app, a company policy),
 *  and a laptop already mirrored was told "port already in use inside WSL"
 *  on every retry until the line was added to the file. `wslinfo` (WSL 2.0+)
 *  answers from the running distro; when it is missing, .wslconfig decides. */
export async function distroMirrored(distro: string): Promise<boolean> {
  if (mirroredNetworking()) return true;
  try {
    return (await runInDistroAsync(distro, 'wslinfo', ['--networking-mode'])).trim().toLowerCase() === 'mirrored';
  } catch {
    return false;
  }
}
