'use strict';
// Random Bash calls failed before running ("bwrap: Can't get type of source
// …/agents/<other>/.gemini-hive", "Can't find source path …/palace/.claude/
// launch.json", "…/worktrees/<id>/.mcp.json"). Claude Code's sandbox puts an
// empty placeholder where a protected path is missing, mounts it and deletes
// it afterwards; agents sharing a folder deleted each other's placeholders.
// The fix: no missing paths of other agents in denyWrite, real files where the
// sandbox guards them in shared folders, and -try mounts in the app's own
// bubblewrap (pi, agy).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };

const { HiveManager } = loadTs('src/main/hive.ts');
const { guardToolCall } = loadTs('src/shared/toolGuard.ts');
const { bwrapArgs } = loadTs('src/shared/bwrapSandbox.ts');
const { ensureGuardedFiles, OFFICE_GUARDED_FILES, WORKTREE_GUARDED_FILES } = loadTs('src/main/sandboxGuardedFiles.ts');
const { excludeWorktreeFiles } = loadTs('src/main/gitExclude.ts');

function tmp(t, prefix = 'md placeholder-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function office(t) {
  const home = tmp(t);
  const root = path.join(home, 'hive');
  const project = path.join(home, 'project');
  for (const id of ['jim', 'pam', 'gem']) fs.mkdirSync(path.join(root, 'agents', id), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  // pam has Claude settings; gem has the Gemini bridge; jim has nothing yet.
  fs.writeFileSync(path.join(root, 'agents', 'pam', 'settings.json'), '{}');
  fs.mkdirSync(path.join(root, 'agents', 'gem', '.gemini-hive'));
  return { home, root, project, h: new HiveManager(() => home) };
}

test('controlPathsNow lists only the agents\' control files that exist (or that this spawn writes)', (t) => {
  const { root, project, h } = office(t);
  const own = path.join(root, 'agents', 'jim', 'settings.json');
  const now = h.controlPathsNow(root, project, [own]);
  const a = (id, ...f) => path.join(root, 'agents', id, ...f);
  for (const p of [a('pam', 'settings.json'), a('gem', '.gemini-hive'), own]) assert.ok(now.includes(p), `kept ${p}`);
  for (const p of [a('pam', '.gemini-hive'), a('pam', 'mcp.json'), a('gem', '.opencode', 'plugin'), a('gem', '.opencode', 'opencode.json'), a('jim', 'mcp.json'), a('jim', '.codex', 'config.toml')]) {
    assert.ok(!now.includes(p), `no placeholder for ${p}`);
  }
  assert.ok(!now.some((p) => p.includes(`${path.sep}*${path.sep}`)), 'real paths only');
  // Outside the agents' folders nothing changes: the hive bin/ and the project's Claude settings.
  for (const p of [path.join(root, 'bin'), path.join(project, '.claude', 'settings.json'), path.join(project, '.claude', 'settings.local.json')]) assert.ok(now.includes(p), p);
});

test('a missing control file stays refused: the patterns still cover it', (t) => {
  const { root, project, h } = office(t);
  const patterns = h.controlPaths(root, project);
  assert.ok(patterns.includes(path.join(root, 'agents', '*', '.gemini-hive')));
  assert.ok(patterns.includes(path.join(root, 'agents', '*', '.opencode', 'plugin')));
  const missing = path.join(root, 'agents', 'pam', '.gemini-hive');
  const policy = { cwd: project, roots: [project, root], git: true, contained: true, controls: patterns };
  for (const [tool, input] of [
    ['Write', { file_path: path.join(missing, 'settings.json') }],
    ['Bash', { command: `echo x > "${path.join(root, 'agents', 'pam', '.opencode', 'opencode.json')}"` }],
    ['Bash', { command: `mkdir -p "${missing}" && cp a "${missing}/x"` }]
  ]) {
    const v = guardToolCall(tool, input, policy, os.homedir(), project);
    assert.ok(v && v.deny, `${tool} ${JSON.stringify(input)}`);
  }
});

test('a Claude agent\'s denyWrite holds no missing path in another agent\'s folder; Edit rules keep the patterns', async (t) => {
  const { root, project, h } = office(t);
  const inj = await h.ensureAgent({ id: 'jim', name: 'Jim', provider: 'claude', cwd: project }, {});
  const s = JSON.parse(fs.readFileSync(inj.args[inj.args.indexOf('--settings') + 1], 'utf8'));
  const deny = s.sandbox.filesystem.denyWrite;
  assert.ok(deny.includes(path.join(root, 'agents', 'pam', 'settings.json')));
  assert.ok(deny.includes(path.join(root, 'agents', 'gem', '.gemini-hive')));
  assert.ok(deny.includes(path.join(root, 'agents', 'jim', 'settings.json')), 'its own settings, written by this spawn');
  for (const p of deny) if (p.startsWith(path.join(root, 'agents') + path.sep)) assert.ok(fs.existsSync(p), `exists: ${p}`);
  if (process.platform !== 'win32') {
    assert.ok(s.permissions.deny.includes(`Edit(/${path.join(root, 'agents', '*', '.gemini-hive')}/**)`), 'agents hired later, files written later');
  }
});

test('the app\'s bubblewrap mounts files with the -try variants; folders hidden by tmpfs as before', () => {
  const present = ['/home/u/.pi/agent/auth.json', '/run/docker.sock', '/home/u/.netrc', '/home/u/.ssh'];
  const a = bwrapArgs({ writable: ['/w'], writableFiles: ['/home/u/.pi/agent/auth.json'], hideFiles: ['/run/docker.sock'], controls: ['/w/bin'], home: '/home/u' }, (p) => present.includes(p));
  const at = (flag) => a.flatMap((x, i) => (x === flag ? [[a[i + 1], a[i + 2]]] : []));
  assert.deepEqual(at('--bind'), [], 'no plain --bind');
  assert.deepEqual(at('--ro-bind'), [['/', '/']], 'only the root is a plain --ro-bind');
  assert.ok(at('--bind-try').some(([s, d]) => s === '/home/u/.pi/agent/auth.json' && d === s));
  const devnull = at('--ro-bind-try').filter(([s]) => s === '/dev/null').map(([, d]) => d);
  assert.deepEqual(devnull.sort(), ['/home/u/.netrc', '/run/docker.sock']);
  assert.ok(at('--tmpfs').some(([d]) => d === '/home/u/.ssh'), 'tmpfs unchanged');
});

test('ensureGuardedFiles writes valid files where missing or empty, keeps real ones, skips a missing folder', (t) => {
  const dir = tmp(t);
  assert.deepEqual(ensureGuardedFiles(dir, OFFICE_GUARDED_FILES), ['.mcp.json', '.claude/launch.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')), { mcpServers: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'launch.json'), 'utf8')), { version: '0.0.1', configurations: [] });
  assert.deepEqual(ensureGuardedFiles(dir, OFFICE_GUARDED_FILES), [], 'nothing to do twice');
  fs.writeFileSync(path.join(dir, '.mcp.json'), '');
  const mine = '{"version":"0.0.1","configurations":[{"name":"web"}]}';
  fs.writeFileSync(path.join(dir, '.claude', 'launch.json'), mine);
  assert.deepEqual(ensureGuardedFiles(dir, OFFICE_GUARDED_FILES), ['.mcp.json'], 'a sandbox placeholder is filled');
  assert.equal(fs.readFileSync(path.join(dir, '.claude', 'launch.json'), 'utf8'), mine);
  assert.deepEqual(ensureGuardedFiles(path.join(dir, 'nope'), OFFICE_GUARDED_FILES), []);
  assert.ok(!fs.existsSync(path.join(dir, 'nope')));
  assert.deepEqual(WORKTREE_GUARDED_FILES.map((f) => f.path), ['.mcp.json']);
});

test('shared folders get them at spawn: hive root and palace, the agent\'s worktree, never the human\'s project', async (t) => {
  const { home, root, project, h } = office(t);
  const palace = path.join(home, 'palace');
  const wt = path.join(home, 'worktrees', 'jim');
  fs.mkdirSync(palace);
  fs.mkdirSync(wt, { recursive: true });
  await h.guardSharedDirs(root, wt, [palace]);
  for (const d of [root, palace]) {
    assert.ok(fs.existsSync(path.join(d, '.mcp.json')), d);
    assert.ok(fs.existsSync(path.join(d, '.claude', 'launch.json')), d);
  }
  assert.ok(fs.existsSync(path.join(wt, '.mcp.json')));
  assert.ok(!fs.existsSync(path.join(wt, '.claude')), 'no launch.json in a checkout of the project');
  await h.guardSharedDirs(root, project, [palace]);
  assert.ok(!fs.existsSync(path.join(project, '.mcp.json')), 'the human\'s project is left alone');
});

test('a worktree\'s .mcp.json goes to .git/info/exclude, never a .gitignore', async (t) => {
  const dir = tmp(t, 'md-wt-');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'a');
  const wt = path.join(dir, 'worktrees', 'jim');
  git(repo, 'worktree', 'add', '-q', wt);
  const made = ensureGuardedFiles(wt, WORKTREE_GUARDED_FILES);
  assert.deepEqual(made, ['.mcp.json']);
  assert.ok(await excludeWorktreeFiles(wt, made));
  assert.equal(git(wt, 'status', '--porcelain', '--untracked-files=all'), '', 'clean');
  assert.ok(!fs.existsSync(path.join(wt, '.gitignore')) && !fs.existsSync(path.join(repo, '.gitignore')));
  assert.ok(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/).includes('/.mcp.json'));
});
