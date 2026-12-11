/**
 * Office files: a whole office exported to one `.sboffice` file and opened
 * as a new office, here or in the herdr plugin (`sb office export/import`,
 * scranton-branch-herdr internal/transfer — the same contract, field for
 * field). Spec `scranton-office@1`.
 *
 * THE FILE is a gzip-compressed POSIX tar (ustar or pax), regular files and
 * folders only:
 *
 *   manifest.json           OfficeManifest below
 *   memory.jsonl            office memory rows {agent,text,tags,created}
 *                           (the plugin's FTS memory; the app writes none:
 *                           MemPalace is not carried, memory.md is)
 *   hive/board.md           the shared plan
 *   hive/tasks.json         the task cards, always {"tasks":[...]}
 *   hive/research/**        deliverables
 *   hive/agents/<id>/identity.md, memory.md, handoff.md, activity.jsonl
 *   hive/agents/<id>/mail/pending/<msg>.json  unread    (inbox/)
 *   hive/agents/<id>/mail/read/<msg>.json     handled   (inbox/.done/)
 *   hive/agents/<id>/mail/sent/<msg>.json     sent      (outbox/.sent/)
 *
 * Folders in agent cwds are written with placeholders: {{PROJECT}} (the
 * office's project, "{{PROJECT}}/sub" below it), {{AGENT}} (the agent's own
 * hive folder), {{OFFICE}} (the office folder). Anything else stays absolute.
 *
 * NEVER IN A FILE: a secret value (env, MCP env and header values, tokens,
 * the Slack secrets), session ids, the per-agent CLI configs, the vault, or
 * anything reached through a link. Connectors carry env and header NAMES
 * (requiredSecrets lists them); an op:// reference is kept. Text files are
 * scrubbed of the office's known secret values and of credential shapes.
 *
 * OPENING ONE IS UNTRUSTED INPUT: every member path is checked (relative, no
 * "..", no backslash or drive, only the places above), links and devices are
 * skipped, sizes and counts are capped, and the office folder is written
 * only after the whole file was read. Nothing starts: imported workers are
 * archived cards (the human brings them back) and no session is resumed.
 *
 * Pure: no electron, no node.
 */

export const OFFICE_FILE_SPEC = 'scranton-office@1';
export const OFFICE_FILE_EXT = '.sboffice';

export const OFFICE_LIMITS = {
  archiveBytes: 64 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
  fileBytes: 32 * 1024 * 1024,
  entries: 20000,
  manifestBytes: 4 * 1024 * 1024,
  pathLength: 400,
  agents: 500
} as const;

export const PH = { project: '{{PROJECT}}', agent: '{{AGENT}}', office: '{{OFFICE}}' } as const;

export interface OfficeCaps { costCapUsd?: number; officeCapUsd?: number; tokenCap?: number }

export interface OfficeAgent {
  /** The agent's id in the source office; mail, tasks and folders use it. */
  id: string;
  name: string;
  role?: string;
  goal?: string;
  /** The app's provider id (claude, codex, gemini…). */
  provider: string;
  model?: string;
  cwd?: string;
  worktree?: boolean;
  /** 'default' | 'none' — shown only: an import never runs unsandboxed. */
  sandbox?: string;
  tokenCap?: number;
  orchestrator?: boolean;
  character?: string;
  accent?: string;
  archived?: boolean;
}

export interface OfficeConnector {
  id: string;
  type?: string;
  command?: string;
  args?: string[];
  url?: string;
  envNames?: string[];
  headerNames?: string[];
  /** env name -> op:// reference. */
  refs?: Record<string, string>;
  /** env values that are not secret (the plugin writes them). */
  values?: Record<string, string>;
  agents?: string[];
  note?: string;
}

export interface OfficeSkillRef { name: string; owner?: string; source?: string; agents?: string[] }
export interface OfficeCostRow { id: string; usd: number; input: number; output: number; cacheRead: number; cacheWrite: number; models?: string[] }

export interface OfficeManifest {
  spec: typeof OFFICE_FILE_SPEC;
  exportedAt: string;
  source: { app: 'plugin' | 'app'; version?: string; os?: string };
  office: { name: string; project?: string; orchestrator?: string; model?: string; caps: OfficeCaps };
  agents: OfficeAgent[];
  connectors?: OfficeConnector[];
  skills?: OfficeSkillRef[];
  requiredSecrets?: string[];
  cost?: { totalUsd: number; agents?: OfficeCostRow[] };
  memory: { kind: 'fts' | 'none'; rows: number };
  notes?: string[];
}

// ─── paths ──────────────────────────────────────────────────────────────────

/** Mail folders: archive name -> folder (as segments) in the agent's hive dir. */
export const MAIL_BOXES: Record<'pending' | 'read' | 'sent', string[]> = {
  pending: ['inbox'],
  read: ['inbox', '.done'],
  sent: ['outbox', '.sent']
};
export const AGENT_FILES = ['activity.jsonl', 'handoff.md', 'identity.md', 'memory.md'] as const;

export const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
export const MSG_FILE_RE = /^[A-Za-z0-9._-]{1,160}\.json$/;
// eslint-disable-next-line no-control-regex
const SEG_RE = /^[^/\\:*?"<>|\u0000-\u001f\u007f]{1,255}$/;

/** A member path the format allows (see the file layout above). */
export function isSafeMemberPath(p: string): boolean {
  if (!p || p.length > OFFICE_LIMITS.pathLength || p.startsWith('/') || p.includes('\\')) return false;
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || !SEG_RE.test(s) || /[. ]$/.test(s))) return false;
  if (['manifest.json', 'memory.jsonl', 'hive', 'hive/board.md', 'hive/tasks.json', 'hive/research', 'hive/agents'].includes(p)) return true;
  if (p.startsWith('hive/research/')) return true;
  if (parts[0] !== 'hive' || parts[1] !== 'agents' || !AGENT_ID_RE.test(parts[2] ?? '')) return false;
  const boxes = Object.keys(MAIL_BOXES);
  switch (parts.length) {
    case 3: return true;
    case 4: return (AGENT_FILES as readonly string[]).includes(parts[3]) || parts[3] === 'mail';
    case 5: return parts[3] === 'mail' && boxes.includes(parts[4]);
    case 6: return parts[3] === 'mail' && boxes.includes(parts[4]) && MSG_FILE_RE.test(parts[5]);
    default: return false;
  }
}

const WIN_DRIVE = /^([A-Za-z]):(?:[\\/]|$)/;
const WSL_UNC = /^[\\/]{2}wsl(?:\$|\.localhost)[\\/]([^\\/]+)(.*)$/i;
const MNT = /^\/mnt\/([a-z])(\/.*)?$/;

export function isWindowsPath(p: string): boolean { return WIN_DRIVE.test(p) || WSL_UNC.test(p); }

/** C:\Users\x -> /mnt/c/Users/x; \\wsl.localhost\Distro\home\x -> /home/x. */
export function winToWsl(p: string): string {
  const u = WSL_UNC.exec(p);
  if (u) return u[2].replace(/\\/g, '/') || '/';
  const d = WIN_DRIVE.exec(p);
  if (d) return `/mnt/${d[1].toLowerCase()}${p.slice(2).replace(/\\/g, '/').replace(/\/+$/, '')}`;
  return p;
}

/** /mnt/c/x -> C:\x; with a distro, /home/x -> \\wsl.localhost\<distro>\home\x. */
export function wslToWin(p: string, distro?: string | null): string {
  const m = MNT.exec(p);
  if (m) return `${m[1].toUpperCase()}:\\${(m[2] ?? '').replace(/\//g, '\\').replace(/^\\/, '')}`;
  if (distro && p.startsWith('/')) return `\\\\wsl.localhost\\${distro}${p.replace(/\//g, '\\')}`;
  return p;
}

/** A path written on another machine, as this platform spells it. */
export function localPath(p: string, platform: string, distro?: string | null): string {
  if (!p) return '';
  if (platform !== 'win32' && isWindowsPath(p)) return winToWsl(p);
  if (platform === 'win32' && p.startsWith('/')) return wslToWin(p, distro);
  return p;
}

const slashed = (p: string): string => {
  const s = p.replace(/\\/g, '/');
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
};

function under(p: string, base: string | null | undefined): string | null {
  if (!p || !base) return null;
  const a = slashed(p), b = slashed(base);
  const fold = isWindowsPath(a) || isWindowsPath(b);
  const ca = fold ? a.toLowerCase() : a, cb = fold ? b.toLowerCase() : b;
  if (ca === cb) return '';
  if (ca.startsWith(`${cb}/`)) return a.slice(b.length + 1);
  return null;
}

/** cwd relative to the office's folders when it is one of them or below. */
export function toPlaceholder(cwd: string, places: { project?: string | null; agent?: string | null; office?: string | null }): string {
  for (const [base, ph] of [[places.agent, PH.agent], [places.project, PH.project], [places.office, PH.office]] as const) {
    const rel = under(cwd, base);
    if (rel !== null) return rel ? `${ph}/${rel}` : ph;
  }
  return cwd;
}

/** Fill the placeholders in; '' when the folder it names is unknown here.
 *  `join` is the platform's path join (main passes node's). */
export function fromPlaceholder(cwd: string, places: { project?: string | null; agent?: string | null; office?: string | null }, join: (...p: string[]) => string): string {
  for (const [base, ph] of [[places.agent, PH.agent], [places.project, PH.project], [places.office, PH.office]] as const) {
    if (cwd === ph || cwd.startsWith(`${ph}/`)) {
      if (!base) return '';
      const rel = cwd.slice(ph.length).replace(/^\//, '');
      if (!rel) return base;
      const segs = rel.split('/');
      if (segs.includes('..')) return base; // never leave the folder
      return join(base, ...segs);
    }
  }
  return cwd;
}

// ─── engines ────────────────────────────────────────────────────────────────

const PROVIDERS = new Set(['claude', 'codex', 'grok', 'kimi', 'gemini', 'antigravity', 'qwen', 'opencode', 'crush', 'pi', 'copilot', 'cursor']);

/** The provider an imported agent runs on here; an unknown one runs on claude. */
export function providerForImport(p: string | undefined): { provider: string; warning?: string } {
  const v = (p ?? '').trim().toLowerCase();
  if (!v || v === 'claude-code') return { provider: 'claude' };
  if (PROVIDERS.has(v)) return { provider: v };
  return { provider: 'claude', warning: `engine "${p}" is not known here: it runs on claude` };
}

/** An app agent id ([a-z0-9][a-z0-9-]{0,80}) for an id from the file. */
export function appAgentId(s: string): string {
  const v = s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return v || 'agent';
}

/** Ids for every agent in the file, unique, the orchestrator as `god`. */
export function mapAgentIds(m: OfficeManifest): Record<string, string> {
  const out: Record<string, string> = {};
  const used = new Set<string>();
  const order = [...m.agents].sort((a, b) => Number(isOrchestrator(m, b)) - Number(isOrchestrator(m, a)));
  let god = false;
  for (const a of order) {
    let base = !god && isOrchestrator(m, a) ? 'god' : appAgentId(a.id);
    if (base === 'god' && god) base = 'god-agent';
    if (base === 'god') god = true;
    let id = base;
    for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
    used.add(id);
    out[a.id] = id;
  }
  return out;
}

export function isOrchestrator(m: OfficeManifest, a: OfficeAgent): boolean {
  return !!a.orchestrator || (!!m.office.orchestrator && a.id === m.office.orchestrator);
}

// ─── secrets ────────────────────────────────────────────────────────────────

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /glpat-[A-Za-z0-9_-]{20,}/g
];
export const REDACTED = '[redacted]';
export const SECRET_NAME = /(token|secret|key|password|passwd|auth|credential|sig)/i;

export class Redactor {
  private values: string[] = [];
  add(v: unknown): void {
    if (typeof v !== 'string') return;
    const s = v.trim();
    if (s.length >= 6 && !s.startsWith('op://')) this.values.push(s);
  }
  text(s: string): string {
    let out = s;
    for (const v of this.values) out = out.split(v).join(REDACTED);
    for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
    return out;
  }
  holds(s: string): boolean { return this.values.some((v) => s.includes(v)); }
}

/** Every string value under a secret-sounding key (lists under one name
 *  secrets, e.g. secretEnv, so their items are not values). */
export function collectSecretValues(v: unknown, red: Redactor, key = '', depth = 0): void {
  if (depth > 8) return;
  if (typeof v === 'string') { if (SECRET_NAME.test(key)) red.add(v); return; }
  if (Array.isArray(v)) { for (const x of v) collectSecretValues(x, red, '', depth + 1); return; }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) collectSecretValues(x, red, k, depth + 1);
}

/** A URL without user info or secret-sounding query values. */
export function safeUrl(u: string): string {
  let out = u.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, '$1');
  const q = out.indexOf('?');
  if (q < 0) return out;
  let query = out.slice(q + 1);
  let frag = '';
  const h = query.indexOf('#');
  if (h >= 0) { frag = query.slice(h); query = query.slice(0, h); }
  const keep = query.split('&').filter((kv) => !SECRET_NAME.test(kv.split('=')[0]));
  out = out.slice(0, q);
  return keep.length ? `${out}?${keep.join('&')}${frag}` : `${out}${frag}`;
}

/** Args with the values of secret-sounding flags dropped. */
export function safeArgs(args: readonly string[], red: Redactor): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-') && SECRET_NAME.test(a)) {
      const eq = a.indexOf('=');
      if (eq >= 0) { out.push(`${a.slice(0, eq)}=${REDACTED}`); continue; }
      out.push(a);
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) { out.push(REDACTED); i++; }
      continue;
    }
    out.push(red.text(a));
  }
  return out;
}

// ─── content ────────────────────────────────────────────────────────────────

/** tasks.json in the file's shape ({"tasks":[..]}); text that does not
 *  parse is kept as it is. */
export function tasksCanonical(raw: string): string {
  try {
    const v = JSON.parse(raw) as unknown;
    if (Array.isArray(v)) return `${JSON.stringify({ tasks: v }, null, 2)}\n`;
  } catch { /* kept */ }
  return raw;
}

/** The file's tasks for this app, assignees renamed. */
export function tasksForApp(raw: string, rename: (id: string) => string): string {
  try {
    const v = JSON.parse(raw) as { tasks?: unknown };
    const list = Array.isArray(v) ? v : Array.isArray(v?.tasks) ? v.tasks : null;
    if (!list) return raw;
    const tasks = list.map((t) => {
      if (!t || typeof t !== 'object') return t;
      const o = { ...(t as Record<string, unknown>) };
      if (typeof o.assignee === 'string' && o.assignee) o.assignee = rename(o.assignee);
      return o;
    });
    return `${JSON.stringify({ tasks }, null, 2)}\n`;
  } catch { return raw; }
}

/** A hive message with the agents it names renamed. */
export function rewriteMessage(raw: string, rename: (id: string) => string): string {
  try {
    const m = JSON.parse(raw) as Record<string, unknown>;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return raw;
    for (const k of ['from', 'to']) if (typeof m[k] === 'string') m[k] = rename(m[k] as string);
    if (Array.isArray(m.cc)) m.cc = m.cc.map((x) => (typeof x === 'string' ? rename(x) : x));
    return `${JSON.stringify(m, null, 2)}\n`;
  } catch { return raw; }
}

// ─── validation ─────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 4000): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const strs = (v: unknown, max = 200): string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length <= max).slice(0, 200) : undefined;

/** Check a parsed manifest.json (untrusted). */
export function validateManifest(raw: unknown): { ok: true; manifest: OfficeManifest } | { ok: false; error: string } {
  if (!isObj(raw)) return { ok: false, error: 'manifest.json is not an object' };
  if (raw.spec !== OFFICE_FILE_SPEC) return { ok: false, error: `unsupported file (spec ${JSON.stringify(raw.spec)}; this app reads ${OFFICE_FILE_SPEC})` };
  const office = isObj(raw.office) ? raw.office : {};
  const agentsRaw = Array.isArray(raw.agents) ? raw.agents : [];
  if (agentsRaw.length > OFFICE_LIMITS.agents) return { ok: false, error: 'too many agents' };
  const seen = new Set<string>();
  const agents: OfficeAgent[] = [];
  for (const a of agentsRaw) {
    if (!isObj(a) || typeof a.id !== 'string' || !AGENT_ID_RE.test(a.id) || seen.has(a.id)) return { ok: false, error: `bad or repeated agent id ${JSON.stringify(isObj(a) ? a.id : a)}` };
    seen.add(a.id);
    agents.push({
      id: a.id, name: str(a.name, 80) || a.id, role: str(a.role), goal: str(a.goal, 8000), provider: str(a.provider, 40) || 'claude',
      model: str(a.model, 200), cwd: str(a.cwd, 1000), worktree: a.worktree === true, sandbox: str(a.sandbox, 20), tokenCap: num(a.tokenCap),
      orchestrator: a.orchestrator === true, character: str(a.character, 40), accent: str(a.accent, 40), archived: a.archived === true
    });
  }
  const caps = isObj(office.caps) ? office.caps : {};
  const connectors: OfficeConnector[] = (Array.isArray(raw.connectors) ? raw.connectors : []).filter(isObj).flatMap((c) => {
    const id = str(c.id, 64);
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) return [];
    const refs: Record<string, string> = {};
    if (isObj(c.refs)) for (const [k, v] of Object.entries(c.refs)) if (typeof v === 'string' && v.startsWith('op://')) refs[k] = v;
    const values: Record<string, string> = {};
    if (isObj(c.values)) for (const [k, v] of Object.entries(c.values)) if (typeof v === 'string' && v.length <= 1000) values[k] = v;
    return [{ id, type: str(c.type, 20), command: str(c.command, 300), args: strs(c.args, 300), url: str(c.url, 500), envNames: strs(c.envNames), headerNames: strs(c.headerNames), refs, values, agents: strs(c.agents), note: str(c.note, 500) }];
  });
  const skills = (Array.isArray(raw.skills) ? raw.skills : []).filter(isObj).flatMap((s) =>
    str(s.name, 100) ? [{ name: s.name as string, owner: str(s.owner, 100), source: str(s.source, 500), agents: strs(s.agents) }] : []);
  const mem = isObj(raw.memory) ? raw.memory : {};
  const cost = isObj(raw.cost) ? raw.cost : null;
  const source = isObj(raw.source) ? raw.source : {};
  return {
    ok: true,
    manifest: {
      spec: OFFICE_FILE_SPEC,
      exportedAt: str(raw.exportedAt, 40) ?? '',
      source: { app: source.app === 'plugin' ? 'plugin' : 'app', version: str(source.version, 40), os: str(source.os, 20) },
      office: {
        name: str(office.name, 200) || 'office', project: str(office.project, 1000), orchestrator: str(office.orchestrator, 81), model: str(office.model, 200),
        caps: { costCapUsd: num(caps.costCapUsd), officeCapUsd: num(caps.officeCapUsd), tokenCap: num(caps.tokenCap) }
      },
      agents,
      connectors,
      skills,
      requiredSecrets: strs(raw.requiredSecrets, 128),
      cost: cost ? {
        totalUsd: num(cost.totalUsd) ?? 0,
        agents: (Array.isArray(cost.agents) ? cost.agents : []).filter(isObj).map((r) => ({
          id: str(r.id, 81) ?? '', usd: num(r.usd) ?? 0, input: num(r.input) ?? 0, output: num(r.output) ?? 0,
          cacheRead: num(r.cacheRead) ?? 0, cacheWrite: num(r.cacheWrite) ?? 0, models: strs(r.models)
        }))
      } : undefined,
      memory: { kind: mem.kind === 'fts' ? 'fts' : 'none', rows: num(mem.rows) ?? 0 },
      notes: strs(raw.notes, 1000)
    }
  };
}

/** A folder name for the imported office. */
export function officeFolderName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const v = name.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/[. ]+$/, '').trim().slice(0, 80);
  return v && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(v) ? v : 'Imported office';
}
