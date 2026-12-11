/**
 * Office files on disk: export the open office to a `.sboffice` file and
 * open one as a NEW office folder (shared/officeTransfer.ts has the format,
 * shared with the herdr plugin's `sb office export/import`).
 *
 * Export reads the office folder (hive/, roster.json) and the floor's
 * settings; it never writes there. Import writes only a new folder it
 * creates under the folder the human picked: the file is unpacked into a
 * staging folder beside it (members checked one by one, links skipped,
 * sizes capped), the office is built there and moved into place last, so a
 * bad file leaves nothing behind.
 *
 * Electron-free, for tests.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { readTarGz, type BodySink } from './skillArchive';
import {
  AGENT_FILES, AGENT_ID_RE, MAIL_BOXES, MSG_FILE_RE, OFFICE_FILE_EXT, OFFICE_FILE_SPEC, OFFICE_LIMITS,
  Redactor, collectSecretValues, fromPlaceholder, isOrchestrator, isSafeMemberPath, isWindowsPath, localPath,
  mapAgentIds, officeFolderName, providerForImport, rewriteMessage, safeArgs, safeUrl, tasksCanonical, tasksForApp,
  toPlaceholder, validateManifest, type OfficeAgent, type OfficeConnector, type OfficeCostRow, type OfficeManifest, type OfficeSkillRef
} from '../shared/officeTransfer';

// ─── tar writer ─────────────────────────────────────────────────────────────

const BLOCK = 512;

function octalField(buf: Buffer, off: number, len: number, value: number): void {
  buf.write(`${value.toString(8).padStart(len - 1, '0')}\0`, off, len, 'ascii');
}

function tarHeader(name: string, size: number, type: '0' | '5' | 'x', mtime: number, prefix = ''): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, 'utf8');
  octalField(h, 100, 8, type === '5' ? 0o755 : 0o644);
  octalField(h, 108, 8, 0);
  octalField(h, 116, 8, 0);
  octalField(h, 124, 12, size);
  octalField(h, 136, 12, mtime);
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

/** ustar name/prefix split, or null when a pax record is needed. */
function splitName(p: string): { name: string; prefix: string } | null {
  if (Buffer.byteLength(p) <= 100) return { name: p, prefix: '' };
  for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) {
    const prefix = p.slice(0, i), name = p.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100 && name) return { name, prefix };
  }
  return null;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, 'utf8');
}

const pad = (n: number): Buffer => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

class TarWriter {
  private chunks: Buffer[] = [];
  private dirs = new Set<string>();
  private total = 0;
  private count = 0;
  private readonly mtime = Math.floor(Date.now() / 1000);

  private entry(p: string, type: '0' | '5', data?: Buffer): void {
    const size = data?.length ?? 0;
    const split = splitName(p);
    if (!split) {
      const rec = paxRecord('path', p);
      this.chunks.push(tarHeader('PaxHeader', rec.length, 'x', this.mtime), rec, pad(rec.length));
    }
    this.chunks.push(tarHeader(split?.name ?? p.slice(-100), size, type, this.mtime, split?.prefix ?? ''));
    if (data) this.chunks.push(data, pad(size));
  }

  private dir(p: string): void {
    if (!p || p === '.' || this.dirs.has(p)) return;
    const i = p.lastIndexOf('/');
    if (i > 0) this.dir(p.slice(0, i));
    this.dirs.add(p);
    this.entry(`${p}/`, '5');
  }

  file(p: string, data: Buffer): void {
    if (!isSafeMemberPath(p)) throw new Error(`refusing to write member ${p}`);
    if (data.length > OFFICE_LIMITS.fileBytes) throw new Error(`${p} is too big`);
    this.total += data.length;
    if (++this.count > OFFICE_LIMITS.entries || this.total > OFFICE_LIMITS.totalBytes) throw new Error('the office is too big for one file');
    const i = p.lastIndexOf('/');
    if (i > 0) this.dir(p.slice(0, i));
    this.entry(p, '0', data);
  }

  gzip(): Buffer {
    return gzipSync(Buffer.concat([...this.chunks, Buffer.alloc(BLOCK * 2)]));
  }
}

// ─── reading the office ─────────────────────────────────────────────────────

interface Member { path: string; src?: string; data?: Buffer }

function readJson<T>(p: string, fallback: T): T {
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.size > OFFICE_LIMITS.manifestBytes * 4) return fallback;
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch { return fallback; }
}

/** Regular files below dir, relative with '/', sorted; links are reported. */
function walkFiles(dir: string, rel = '', out: { files: string[]; skipped: string[] } = { files: [], skipped: [] }): { files: string[]; skipped: string[] } {
  let ents: import('node:fs').Dirent[] = [];
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) out.skipped.push(`${r} (a link)`);
    else if (e.isDirectory()) walkFiles(join(dir, e.name), r, out);
    else if (e.isFile()) out.files.push(r);
  }
  return out;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

interface RegAgent { id?: string; name?: string; provider?: string; role?: string; cwd?: string; isGod?: boolean; archived?: boolean; supersededBy?: string; temp?: unknown }
interface Card { id?: string; name?: string; description?: string; goal?: string; provider?: string; model?: string; cwd?: string; worktreePath?: string; isGod?: boolean; character?: string; accent?: string }
interface CustomMcp {
  id?: string; name?: string; enabled?: boolean; agents?: string[] | null;
  transport?: { kind?: string; command?: string; args?: string[]; url?: string };
  env?: Record<string, string>; secretEnv?: string[]; headers?: Record<string, string>; secretHeaders?: string[];
}

export interface ExportSource {
  /** The office folder (harnessHome). */
  home: string;
  /** The floor's settings (config.json as read). */
  config: Record<string, unknown>;
  version?: string;
  platform?: string;
}

export interface ExportResult { manifest: OfficeManifest; warnings: string[]; bytes: Buffer }

/** Build the .sboffice bytes for the office at src.home. Reads only. */
export function buildOfficeFile(src: ExportSource): ExportResult {
  const warnings: string[] = [];
  const red = new Redactor();
  const cfg = src.config ?? {};
  collectSecretValues(cfg, red);
  for (const v of (Array.isArray(cfg.envVars) ? cfg.envVars : []) as Array<{ value?: string }>) red.add(v?.value);
  const customMcp = (Array.isArray(cfg.customMcp) ? cfg.customMcp : []) as CustomMcp[];
  for (const m of customMcp) {
    for (const v of Object.values(m.env ?? {})) red.add(v);
    for (const v of Object.values(m.headers ?? {})) red.add(v);
  }
  const hive = join(src.home, 'hive');
  const reg = readJson<{ godId?: string | null; agents?: Record<string, RegAgent> }>(join(hive, 'registry.json'), {});
  const roster = readJson<{ agents?: Card[]; archived?: Card[]; restorable?: Card[] }>(join(src.home, 'roster.json'), {});
  const cards = new Map<string, Card>();
  for (const list of [roster.archived, roster.restorable, roster.agents]) for (const c of list ?? []) if (c?.id) cards.set(c.id, c);
  const repos = Array.isArray(cfg.registeredRepos) ? (cfg.registeredRepos as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  const project = repos[0] ?? '';
  const unsandboxed = new Set(Array.isArray(cfg.agentUnsandboxed) ? (cfg.agentUnsandboxed as string[]) : []);
  const tokenCaps = (cfg.agentTokenCaps && typeof cfg.agentTokenCaps === 'object' ? cfg.agentTokenCaps : {}) as Record<string, number>;
  const godModel = str(cfg.godModel);
  const members: Member[] = [];
  const add = (archPath: string, file: string): void => {
    try {
      const st = lstatSync(file);
      if (!st.isFile()) { warnings.push(`${archPath} skipped: not a regular file`); return; }
      if (!isSafeMemberPath(archPath)) { warnings.push(`${archPath} skipped: a name another system cannot hold`); return; }
      if (st.size > OFFICE_LIMITS.fileBytes) { warnings.push(`${archPath} skipped: too big`); return; }
      members.push({ path: archPath, src: file });
    } catch { /* absent */ }
  };
  const agents: OfficeAgent[] = [];
  let orchestrator = typeof reg.godId === 'string' ? reg.godId : '';
  for (const id of Object.keys(reg.agents ?? {}).sort()) {
    const ra = reg.agents![id] ?? {};
    if (ra.supersededBy || ra.temp || !AGENT_ID_RE.test(id)) continue;
    const card = cards.get(id) ?? {};
    const orch = id === orchestrator || !!ra.isGod || !!card.isGod;
    if (orch && !orchestrator) orchestrator = id;
    const agentDir = isWindowsPath(src.home) ? `${src.home.replace(/[\\/]+$/, '')}\\hive\\agents\\${id}` : join(hive, 'agents', id);
    const a: OfficeAgent = {
      id, name: card.name || ra.name || id, role: ra.role || card.description || undefined, goal: card.goal || undefined,
      provider: ra.provider || card.provider || 'claude', model: card.model || (orch ? godModel : '') || undefined,
      cwd: toPlaceholder(ra.cwd || card.cwd || '', { project, agent: agentDir, office: src.home }) || undefined,
      worktree: card.worktreePath ? true : undefined, sandbox: unsandboxed.has(id) ? 'none' : 'default',
      tokenCap: tokenCaps[id] > 0 ? Math.floor(tokenCaps[id]) : undefined, orchestrator: orch || undefined,
      character: card.character || undefined, accent: card.accent || undefined, archived: ra.archived || undefined
    };
    agents.push(a);
    const dir = join(hive, 'agents', id);
    for (const f of AGENT_FILES) add(`hive/agents/${id}/${f}`, join(dir, f));
    for (const [box, segs] of Object.entries(MAIL_BOXES)) {
      let names: string[] = [];
      try { names = readdirSync(join(dir, ...segs)).filter((n) => MSG_FILE_RE.test(n)).sort(); } catch { /* none */ }
      for (const n of names) add(`hive/agents/${id}/mail/${box}/${n}`, join(dir, ...segs, n));
    }
  }
  add('hive/board.md', join(hive, 'board.md'));
  add('hive/tasks.json', join(hive, 'tasks.json'));
  const research = walkFiles(join(hive, 'research'));
  for (const s of research.skipped) warnings.push(`hive/research/${s} skipped`);
  for (const f of research.files) add(`hive/research/${f}`, join(hive, 'research', ...f.split('/')));

  const need = new Set<string>();
  const connectors: OfficeConnector[] = [];
  for (const m of customMcp) {
    if (!m || m.enabled === false) continue;
    const id = (m.name ? m.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') : '') || str(m.id);
    if (!id) continue;
    const envNames = [...new Set([...Object.keys(m.env ?? {}), ...(m.secretEnv ?? [])])].sort();
    const headerNames = [...new Set([...Object.keys(m.headers ?? {}), ...(m.secretHeaders ?? [])])].sort();
    const refs: Record<string, string> = {};
    for (const k of envNames) {
      const v = m.env?.[k];
      if (typeof v === 'string' && v.startsWith('op://')) refs[k] = v; else need.add(k);
    }
    for (const k of headerNames) need.add(k);
    connectors.push({
      id, type: m.transport?.kind, command: m.transport?.command || undefined, args: m.transport?.args?.length ? safeArgs(m.transport.args, red) : undefined,
      url: m.transport?.url ? safeUrl(m.transport.url) : undefined, envNames: envNames.length ? envNames : undefined,
      headerNames: headerNames.length ? headerNames : undefined, refs: Object.keys(refs).length ? refs : undefined, agents: m.agents ?? undefined
    });
  }
  for (const v of (Array.isArray(cfg.envVars) ? cfg.envVars : []) as Array<{ name?: string; kind?: string }>) if (v?.kind === 'secret' && v.name) need.add(v.name);

  const skillsRaw = readJson<{ skills?: Record<string, { name?: string; owner?: string; url?: string; source?: string; agents?: string[] }> }>(join(hive, 'skills', 'office.json'), {});
  const skills: OfficeSkillRef[] = Object.entries(skillsRaw.skills ?? {}).map(([k, s]) => ({
    name: s?.name || k, owner: s?.owner || undefined, source: (s?.source || s?.url) ? safeUrl(s.source || s.url || '') : undefined, agents: s?.agents
  })).sort((a, b) => (a.name < b.name ? -1 : 1));

  const manifest: OfficeManifest = {
    spec: OFFICE_FILE_SPEC,
    exportedAt: new Date().toISOString(),
    source: { app: 'app', version: src.version, os: src.platform ?? process.platform },
    office: { name: basename(src.home.replace(/[\\/]+$/, '')) || 'office', project: project || undefined, orchestrator: orchestrator || undefined, model: godModel || undefined, caps: { officeCapUsd: typeof cfg.costCapUsd === 'number' && cfg.costCapUsd > 0 ? cfg.costCapUsd : undefined } },
    agents,
    connectors: connectors.length ? connectors : undefined,
    skills: skills.length ? skills : undefined,
    requiredSecrets: need.size ? [...need].sort() : undefined,
    cost: ledgerCost(join(hive, 'cost-ledger.jsonl')),
    memory: { kind: 'none', rows: 0 },
    notes: [
      "The app's semantic memory (MemPalace) is not carried; each agent's memory.md is.",
      'Session ids are not carried: every agent starts a fresh session with its memory, identity and mail.'
    ]
  };
  const w = new TarWriter();
  w.file('manifest.json', Buffer.from(`${red.text(JSON.stringify(manifest, null, 2))}\n`, 'utf8'));
  for (const m of members) {
    let data: Buffer;
    try { data = readFileSync(m.src!); } catch (e) { warnings.push(`${m.path} skipped: ${(e as Error).message}`); continue; }
    const text = data.includes(0) ? null : data.toString('utf8');
    if (text !== null && Buffer.from(text, 'utf8').equals(data)) {
      data = Buffer.from(red.text(m.path === 'hive/tasks.json' ? tasksCanonical(text) : text), 'utf8');
    } else if (red.holds(data.toString('latin1'))) {
      warnings.push(`${m.path} skipped: it holds a secret value`);
      continue;
    }
    w.file(m.path, data);
  }
  return { manifest, warnings, bytes: w.gzip() };
}

/** The app's cost-ledger.jsonl summed per agent. */
export function ledgerCost(file: string): OfficeManifest['cost'] {
  let text = '';
  try {
    if (statSync(file).size > 512 * 1024 * 1024) return undefined;
    text = readFileSync(file, 'utf8');
  } catch { return undefined; }
  const rows = new Map<string, OfficeCostRow & { m: Set<string> }>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try { r = JSON.parse(line); } catch { continue; }
    const id = str(r.agent_id);
    if (!id) continue;
    const n = (k: string): number => (typeof r[k] === 'number' && Number.isFinite(r[k]) ? (r[k] as number) : 0);
    let row = rows.get(id);
    if (!row) { row = { id, usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, m: new Set() }; rows.set(id, row); }
    row.usd += n('usd'); row.input += n('input'); row.output += n('output'); row.cacheRead += n('cache_read'); row.cacheWrite += n('cache_creation');
    if (str(r.model)) row.m.add(str(r.model));
  }
  if (!rows.size) return undefined;
  const agents = [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(({ m, ...r }) => ({ ...r, models: m.size ? [...m].sort() : undefined }));
  return { totalUsd: agents.reduce((s, a) => s + a.usd, 0), agents };
}

// ─── import ─────────────────────────────────────────────────────────────────

/** Unpack a .sboffice file into dest (created, must not exist). */
export async function unpackOfficeFile(file: string, dest: string): Promise<{ skipped: string[] }> {
  if (statSync(file).size > OFFICE_LIMITS.archiveBytes) throw new Error('that file is too big');
  mkdirSync(dest, { recursive: false });
  const skipped: string[] = [];
  const seen = new Set<string>();
  let total = 0, count = 0;
  const inside = (p: string): string => {
    const target = resolve(dest, ...p.split('/'));
    const rel = relative(dest, target);
    if (!rel || rel.startsWith('..') || resolve(dest, rel) !== target) throw new Error(`member ${p} leaves the folder`);
    return target;
  };
  await readTarGz(file, async (e): Promise<BodySink | null> => {
    if (++count > OFFICE_LIMITS.entries) throw new Error('that file has too many members');
    const p = e.path.replace(/^\.\//, '').replace(/\/+$/, '');
    if (e.type === 'link' || e.type === 'other') { skipped.push(`${p} (not a regular file)`); return null; }
    if (!isSafeMemberPath(p)) throw new Error(`unsafe or unknown member path ${JSON.stringify(e.path)}`);
    const target = inside(p);
    if (e.type === 'dir') { mkdirSync(target, { recursive: true }); return null; }
    if (seen.has(p)) throw new Error(`member ${p} appears twice`);
    seen.add(p);
    if (e.size > OFFICE_LIMITS.fileBytes || (p === 'manifest.json' && e.size > OFFICE_LIMITS.manifestBytes)) throw new Error(`${p} is too big`);
    total += e.size;
    if (total > OFFICE_LIMITS.totalBytes) throw new Error('that office unpacks too big');
    mkdirSync(dirname(target), { recursive: true });
    const fh = await openFile(target, 'wx', 0o600);
    return {
      write: async (chunk: Buffer) => { await fh.write(chunk); },
      close: async () => { await fh.close(); }
    };
  });
  return { skipped };
}

export interface ImportOptions {
  /** The folder the new office folder is made in. */
  parentDir: string;
  /** Its folder name (default: the office's name). */
  name?: string;
  /** The project folder here (default: the file's, mapped). */
  project?: string;
  platform?: string;
  /** WSL distro for Linux paths on Windows (unknown: left as they are). */
  distro?: string | null;
}

export interface ImportResult { home: string; manifest: OfficeManifest; ids: Record<string, string>; warnings: string[] }

const CHARACTERS = ['michael', 'jim', 'pam', 'dwight', 'kevin', 'angela', 'oscar', 'stanley', 'phyllis', 'andy', 'kelly', 'ryan', 'toby', 'creed', 'meredith'];
const ACCENTS = ['coral', 'mint', 'sky', 'lemon', 'lilac', 'peach'];

const readText = (p: string): string | null => {
  try { return lstatSync(p).isFile() ? readFileSync(p, 'utf8') : null; } catch { return null; }
};

/** Open a .sboffice file as a new office folder under opts.parentDir. */
export async function importOfficeFile(file: string, opts: ImportOptions): Promise<ImportResult> {
  const platform = opts.platform ?? process.platform;
  const parent = resolve(opts.parentDir);
  if (!existsSync(parent) || !statSync(parent).isDirectory()) throw new Error(`${parent} is not a folder`);
  const stage = mkdtempSync(join(parent, '.sboffice-import-'));
  try {
    const raw = join(stage, 'raw');
    const { skipped } = await unpackOfficeFile(file, raw);
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(join(raw, 'manifest.json'), 'utf8')); } catch { throw new Error('not an office file: no manifest.json'); }
    const v = validateManifest(parsed);
    if (!v.ok) throw new Error(v.error);
    const m = v.manifest;
    const home = join(parent, officeFolderName(opts.name || m.office.name));
    if (existsSync(home)) throw new Error(`${home} already exists: pick another name or folder`);
    const warnings = skipped.map((s) => `skipped ${s}`);
    const ids = mapAgentIds(m);
    const godId = Object.entries(ids).find(([src]) => isOrchestrator(m, m.agents.find((a) => a.id === src)!))?.[1] ?? null;
    const rename = (id: string): string => ids[id] ?? (id === 'god' && godId ? godId : id);
    let project = opts.project || localPath(m.office.project ?? '', platform, opts.distro);
    if (project) project = resolve(project);
    if (project && !(existsSync(project) && statSync(project).isDirectory())) warnings.push(`project ${project} is not a folder here: create it or pick another before hiring`);

    const out = join(stage, 'office');
    const hive = join(out, 'hive');
    mkdirSync(join(hive, 'agents'), { recursive: true });
    const registry: { godId: string | null; agents: Record<string, Record<string, unknown>> } = { godId, agents: {} };
    const archived: Record<string, unknown>[] = [];
    const finalHive = join(home, 'hive');
    for (const a of m.agents) {
      const id = ids[a.id];
      const isGod = id === godId;
      const { provider, warning } = providerForImport(a.provider);
      if (warning) warnings.push(`${a.name}: ${warning}`);
      if (a.sandbox === 'none') warnings.push(`${a.name} ran without a sandbox there; here it runs with this office's sandbox settings`);
      let cwd = fromPlaceholder(localPath(a.cwd ?? '', platform, opts.distro), { project, agent: join(finalHive, 'agents', id), office: home }, join);
      if (isGod) cwd = home;
      if (!cwd) cwd = project || home;
      registry.agents[id] = {
        id, name: a.name, provider, role: a.role ?? (isGod ? 'orchestrator (god)' : ''), cwd, isGod: isGod || undefined,
        status: 'idle', lastSeen: 0, archived: !isGod
      };
      const dir = join(hive, 'agents', id);
      mkdirSync(join(dir, 'inbox', '.done'), { recursive: true });
      mkdirSync(join(dir, 'outbox', '.sent'), { recursive: true });
      const src = join(raw, 'hive', 'agents', a.id);
      for (const f of AGENT_FILES) {
        const t = readText(join(src, f));
        if (t !== null) writeFileSync(join(dir, f), t, 'utf8');
      }
      for (const [box, segs] of Object.entries(MAIL_BOXES)) {
        let names: string[] = [];
        try { names = readdirSync(join(src, 'mail', box)).filter((n) => MSG_FILE_RE.test(n)); } catch { /* none */ }
        for (const n of names) {
          const t = readText(join(src, 'mail', box, n));
          if (t !== null) writeFileSync(join(dir, ...segs, n), rewriteMessage(t, rename), 'utf8');
        }
      }
      if (!isGod) {
        archived.push({
          id, name: a.name, character: CHARACTERS.includes(a.character ?? '') ? a.character : CHARACTERS[(archived.length + 1) % CHARACTERS.length],
          accent: ACCENTS.includes(a.accent ?? '') ? a.accent : ACCENTS[archived.length % ACCENTS.length],
          description: a.role ?? '', project: basename(cwd), tmuxTarget: '', cwd, goal: a.goal, status: 'idle', action: '', progress: 0,
          provider, model: a.model, archived: true
        });
      }
      if (a.tokenCap) warnings.push(`${a.name} had a token cap of ${a.tokenCap}: set it again on its card`);
      if (a.worktree) warnings.push(`${a.name} worked in its own git worktree: tick "isolate" when you hire it again`);
    }
    writeFileSync(join(hive, 'registry.json'), `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
    writeFileSync(join(out, 'roster.json'), `${JSON.stringify({ version: 1, savedAt: new Date().toISOString(), agents: [], archived, restorable: [], queues: {}, selectedId: null }, null, 2)}\n`, 'utf8');
    const board = readText(join(raw, 'hive', 'board.md'));
    if (board !== null) writeFileSync(join(hive, 'board.md'), board, 'utf8');
    const tasks = readText(join(raw, 'hive', 'tasks.json'));
    writeFileSync(join(hive, 'tasks.json'), tasks !== null ? tasksForApp(tasks, rename) : '{\n  "tasks": []\n}\n', 'utf8');
    writeFileSync(join(hive, 'log.jsonl'), `${JSON.stringify({ ts: Date.now(), kind: 'office-import', source: m.source.app, agents: m.agents.length })}\n`, 'utf8');
    const research = walkFiles(join(raw, 'hive', 'research'));
    for (const f of research.files) {
      const to = join(hive, 'research', ...f.split('/'));
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(join(raw, 'hive', 'research', ...f.split('/'))));
    }
    // Office memory rows (the plugin's) land in each agent's memory.md, which
    // the agent reads and MemPalace mines.
    const memText = readText(join(raw, 'memory.jsonl'));
    if (memText) {
      const byAgent = new Map<string, string[]>();
      for (const line of memText.split('\n')) {
        try {
          const r = JSON.parse(line) as { agent?: string; text?: string; tags?: string; created?: string };
          if (!r.text) continue;
          const id = registry.agents[rename(str(r.agent))] ? rename(str(r.agent)) : godId;
          if (!id) continue;
          const tags = r.tags ? ` [${r.tags}]` : '';
          byAgent.set(id, [...(byAgent.get(id) ?? []), `- ${r.created ? `${r.created.slice(0, 10)} ` : ''}${r.text.replace(/\n+/g, ' ')}${tags}`]);
        } catch { /* a bad line */ }
      }
      for (const [id, lines] of byAgent) {
        const p = join(hive, 'agents', id, 'memory.md');
        const prev = readText(p) ?? `# Memory of ${id}\n`;
        writeFileSync(p, `${prev.replace(/\n*$/, '\n')}\n## Office memory (imported)\n\n${lines.join('\n')}\n`, 'utf8');
      }
    }
    const imp = join(hive, 'imported');
    mkdirSync(imp, { recursive: true });
    writeFileSync(join(imp, 'manifest.json'), `${JSON.stringify(m, null, 2)}\n`, 'utf8');
    if (m.cost) writeFileSync(join(imp, 'cost.json'), `${JSON.stringify(m.cost, null, 2)}\n`, 'utf8');
    for (const c of m.connectors ?? []) {
      const missing = [...(c.envNames ?? []).filter((k) => !c.refs?.[k] && c.values?.[k] === undefined), ...(c.headerNames ?? [])];
      warnings.push(`connector ${c.id}: add it again in Settings → MCP${missing.length ? ` with ${missing.join(', ')}` : ''}`);
    }
    if (m.skills?.length) warnings.push(`skills to install again: ${m.skills.map((s) => s.name).join(', ')}`);
    renameSync(out, home);
    return { home, manifest: m, ids, warnings };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Write the export to file (temp + rename, never a partial file). */
export function writeOfficeFile(file: string, bytes: Buffer): void {
  const tmp = `${file}.part-${process.pid}`;
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeSync(fd, bytes); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

export function officeFileName(name: string): string {
  return `${officeFolderName(name).replace(/\s+/g, '-')}${OFFICE_FILE_EXT}`;
}
