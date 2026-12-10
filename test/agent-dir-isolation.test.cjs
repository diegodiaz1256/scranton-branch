'use strict';
/**
 * One agent's OS sandbox must not write another agent's hive folder: what is
 * there (.claude/skills/, memory.md, identity.md…) the other agent loads and
 * runs with its own rights. The path guard is a fence, not a jail (a script
 * in a file gets past it), so the sandbox settings themselves keep the other
 * folders read-only:
 *   - a worker's allowWrite is its own folder and the hive's shared folders
 *     (research/, lists/), not the hive root: a folder hired later is out of
 *     reach without being listed;
 *   - every other agent folder that exists is in denyWrite (and refused to
 *     Edit/Write): what holds for an agent whose cwd covers the hive, the
 *     orchestrator's included, which keeps the root for board.md, tasks.json
 *     and its request queues.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };

const { HiveManager } = loadTs('src/main/hive.ts');
const { bwrapArgs } = loadTs('src/shared/bwrapSandbox.ts');

const key = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
const inside = (p, d) => key(p) === key(d) || key(p).startsWith(key(d) + path.sep);

/** What the sandbox settings let the shell write: its cwd or an allowWrite
 *  path, unless a denyWrite path holds it (deny wins). */
function canWrite(settings, cwd, p) {
  const fsx = settings.sandbox.filesystem;
  if ((fsx.denyWrite ?? []).some((d) => inside(p, d))) return false;
  return inside(p, cwd) || fsx.allowWrite.some((d) => inside(p, d));
}

function office(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-isol-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  const hive = new HiveManager(() => home);
  const root = path.join(home, 'hive');
  const spawn = async (meta) => {
    const inj = await hive.ensureAgent({ provider: 'claude', ...meta });
    const i = inj.args.indexOf('--settings');
    assert.ok(i >= 0);
    return JSON.parse(fs.readFileSync(inj.args[i + 1], 'utf8'));
  };
  return { home, project, hive, root, spawn, agent: (id, ...rest) => path.join(root, 'agents', id, ...rest) };
}

test('a worker writes its own folder and the shared ones, never another agent\'s', async (t) => {
  const { project, root, spawn, agent, hive } = office(t);
  await spawn({ id: 'b', name: 'B', cwd: project });
  const a = await spawn({ id: 'a', name: 'A', cwd: project });

  assert.ok(!a.sandbox.filesystem.allowWrite.some((d) => key(d) === key(root)), 'not the hive root');
  assert.equal(canWrite(a, project, agent('b', '.claude', 'skills', 'x.md')), false);
  assert.equal(canWrite(a, project, agent('b', 'memory.md')), false);
  assert.equal(canWrite(a, project, agent('b', 'identity.md')), false);
  assert.equal(canWrite(a, project, path.join(root, 'board.md')), false, 'the orchestrator is the board\'s scribe');
  assert.equal(canWrite(a, project, path.join(root, 'registry.json')), false);

  assert.equal(canWrite(a, project, agent('a', 'memory.md')), true);
  assert.equal(canWrite(a, project, agent('a', 'outbox', 'm.json')), true);
  assert.equal(canWrite(a, project, agent('a', '.claude', 'skills', 'mine', 'SKILL.md')), true);
  assert.equal(canWrite(a, project, path.join(root, 'research', '2026-12-10-x', 'report.md')), true);
  assert.equal(canWrite(a, project, path.join(root, 'lists', 'books.md')), true);
  assert.equal(canWrite(a, project, path.join(project, 'src', 'x.ts')), true);

  // The shared folders exist (the shell could not make them in the root),
  // each with the inert .mcp.json that keeps bubblewrap off placeholders.
  for (const d of ['research', 'lists']) {
    assert.ok(fs.statSync(path.join(root, d)).isDirectory());
    assert.ok(fs.statSync(path.join(root, d, '.mcp.json')).size > 0);
  }
  // The path guard gets the same set.
  const roots = hive.guardFor('a').roots;
  assert.ok(!roots.some((r) => key(r) === key(root)));
  assert.ok(roots.some((r) => key(r) === key(path.join(root, 'research'))));
});

test('an agent hired after a worker started is out of its reach too', async (t) => {
  const { project, spawn, agent } = office(t);
  const a = await spawn({ id: 'a', name: 'A', cwd: project });
  await spawn({ id: 'c', name: 'C', cwd: project });
  assert.ok(fs.existsSync(agent('c')));
  // A's settings were written before C existed.
  assert.equal(canWrite(a, project, agent('c', '.claude', 'skills', 'x.md')), false);
  assert.equal(canWrite(a, project, agent('c', 'memory.md')), false);
});

test('god keeps the root for its board, tasks and queues; other agents\' folders are denied', async (t) => {
  const { home, project, root, spawn, agent } = office(t);
  await spawn({ id: 'a', name: 'A', cwd: project });
  await spawn({ id: 'b', name: 'B', cwd: project });
  // The orchestrator runs in the office folder, which holds the hive.
  const g = await spawn({ id: 'god', name: 'Michael', cwd: home, isGod: true });

  for (const p of [
    path.join(root, 'board.md'), path.join(root, 'tasks.json'),
    path.join(root, 'spawn-requests', 'w1.json'), path.join(root, 'archive-requests', 'x.json'),
    path.join(root, 'research', 'hires', 'dwight.json'), path.join(root, 'research', 'DUN-1', 'r.md'),
    agent('god', 'outbox', 'm.json'), agent('god', 'memory.md')
  ]) assert.equal(canWrite(g, home, p), true, p);

  for (const p of [agent('a', '.claude', 'skills', 'x.md'), agent('a', 'memory.md'), agent('b', 'identity.md')]) {
    assert.equal(canWrite(g, home, p), false, p);
  }
  // Only folders that exist: a missing path in denyWrite gets a placeholder.
  // (The control files listed per agent are fix/sandbox-placeholder-race's.)
  const folders = g.sandbox.filesystem.denyWrite.filter((d) => key(path.dirname(d)) === key(path.join(root, 'agents')));
  assert.deepEqual(folders.map((d) => path.basename(d)).sort(), ['a', 'b']);
  for (const d of folders) assert.ok(fs.statSync(d).isDirectory(), d);
  // Its Edit/Write tools are refused there too (POSIX: the rule form is
  // absolute only there, like the controls' rules).
  if (process.platform !== 'win32') {
    const deny = g.permissions.deny;
    assert.ok(deny.includes(`Edit(/${agent('a').replace(/\\/g, '/')}/**)`));
    assert.ok(!deny.some((r) => r.includes(`/agents/god/**`)), 'not its own');
  }
});

test('a worker whose cwd covers the hive gets the other folders denied', async (t) => {
  const { home, spawn, agent } = office(t);
  await spawn({ id: 'b', name: 'B', cwd: home });
  const a = await spawn({ id: 'a', name: 'A', cwd: home });
  assert.equal(canWrite(a, home, agent('b', '.claude', 'skills', 'x.md')), false);
  assert.equal(canWrite(a, home, agent('b', 'memory.md')), false);
  assert.equal(canWrite(a, home, agent('a', 'memory.md')), true);
});

test('a worker started in an agent\'s folder may write there', async (t) => {
  const { spawn, agent } = office(t);
  await spawn({ id: 'b', name: 'B', cwd: agent('b') });
  await spawn({ id: 'c', name: 'C', cwd: agent('c') });
  const w = await spawn({ id: 'worker-1', name: 'W', cwd: agent('b') });
  assert.equal(canWrite(w, agent('b'), agent('b', 'notes.md')), true);
  assert.equal(canWrite(w, agent('b'), agent('c', 'memory.md')), false);
});

test('pi/agy bubblewrap: the agents folder is read-only, its own reopened, a later hire covered', () => {
  const pairs = (args, flag) => { const out = []; args.forEach((x, i) => { if (x === flag) out.push([args[i + 1], i]); }); return out; };
  const a = bwrapArgs({
    writable: ['/o/hive/agents/a', '/o/hive/research', '/o/hive/lists', '/o/project'],
    readOnly: ['/o/hive/agents'], home: '/home/u'
  }, () => false);
  const ro = pairs(a, '--ro-bind-try').find(([p]) => p === '/o/hive/agents');
  assert.ok(ro, 'the whole agents folder, whoever is hired later');
  const own = pairs(a, '--bind-try').filter(([p]) => p === '/o/hive/agents/a');
  assert.ok(own.some(([, i]) => i > ro[1]), 'its own folder reopened after');
  assert.ok(!pairs(a, '--bind-try').some(([p]) => p === '/o/hive'), 'not the hive root');
});

test('a shared folder swapped for a link is put back as a real folder before a worker gets it', async (t) => {
  const { home, project, root, spawn } = office(t);
  await spawn({ id: 'a', name: 'A', cwd: project });
  // What god (or an agent started in the office) could do: lists -> elsewhere.
  const target = path.join(home, 'elsewhere');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
  const lists = path.join(root, 'lists');
  fs.rmSync(lists, { recursive: true, force: true });
  fs.symlinkSync(target, lists, process.platform === 'win32' ? 'junction' : 'dir');
  // A planted .mcp.json link in research/ is not written through either.
  const victim = path.join(home, 'victim.json');
  fs.writeFileSync(victim, '');
  const mcp = path.join(root, 'research', '.mcp.json');
  fs.rmSync(mcp, { force: true });
  let fileLink = true;
  try { fs.symlinkSync(victim, mcp, 'file'); } catch { fileLink = false; } // Windows without the privilege

  const s = await spawn({ id: 'b', name: 'B', cwd: project });
  assert.equal(fs.lstatSync(lists).isSymbolicLink(), false, 'the link is gone');
  assert.ok(fs.statSync(lists).isDirectory());
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'x', 'its target untouched');
  assert.ok(s.sandbox.filesystem.allowWrite.includes(lists));
  assert.equal(canWrite(s, project, path.join(target, 'x')), false);
  if (fileLink) {
    assert.equal(fs.readFileSync(victim, 'utf8'), '', 'not written through the link');
    assert.equal(fs.lstatSync(mcp).isSymbolicLink(), false);
  }
});

test('a shared path that is not a folder is left out of the writable set', async (t) => {
  const { project, root, spawn } = office(t);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'lists'), 'not a folder');
  const s = await spawn({ id: 'a', name: 'A', cwd: project });
  assert.ok(!s.sandbox.filesystem.allowWrite.includes(path.join(root, 'lists')));
  assert.ok(s.sandbox.filesystem.allowWrite.includes(path.join(root, 'research')));
});
