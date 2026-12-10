'use strict';
/**
 * A worker's "[worker worktree preserved]" notice reported
 * commitsAheadOf(<an unrelated old branch>)=177: the base was looked up by
 * name twice (hire and spawn), a detached HEAD fell back to 'main', and the
 * count was taken against whatever that name pointed at. The base is now
 * resolved once, its commit kept, and the agent's own commits are counted from
 * that commit. addWorktree's retry reuses an existing agent branch instead of
 * checking out the base branch itself.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { worktreeHasUnintegratedWork, addWorktree, resolveWorktreeBase, worktreeBaseLabel } = loadTs('src/main/git.ts');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString().trim();

function commit(cwd, file, text) {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', file);
}

function repo(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md base-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const r = path.join(base, 'repo');
  fs.mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  commit(r, 'a.txt', 'one\n');
  return { base, repo: r };
}

test('resolveWorktreeBase names the branch and its commit; a detached HEAD has no branch', async (t) => {
  const { repo: r } = repo(t);
  const head = git(r, 'rev-parse', 'HEAD');
  assert.deepEqual(await resolveWorktreeBase(r), { branch: 'main', sha: head });
  git(r, 'checkout', '-q', '--detach');
  assert.deepEqual(await resolveWorktreeBase(r), { branch: null, sha: head });
  assert.equal(worktreeBaseLabel('main', head), `main@${head.slice(0, 8)}`);
  assert.equal(worktreeBaseLabel(null, head), head.slice(0, 8));
});

test('commits ahead are counted from the base commit, not from where the branch name points now', async (t) => {
  const { base, repo: r } = repo(t);
  const cut = await resolveWorktreeBase(r);
  const wt = path.join(base, 'wt');
  const made = await addWorktree(r, wt, cut.sha);
  assert.equal(made.ok, true, made.error);
  commit(wt, 'w.txt', 'worker\n');
  // The parent moves to an unrelated line of history with many commits.
  git(r, 'checkout', '-q', '--orphan', 'old');
  for (let i = 0; i < 5; i++) commit(r, `o${i}.txt`, `${i}\n`);
  const byName = await worktreeHasUnintegratedWork(wt, 'old');
  assert.equal(byName.ahead, 2, 'by name, the count includes history that is not the worker\'s');
  const bySha = await worktreeHasUnintegratedWork(wt, 'old', cut.sha);
  assert.equal(bySha.ahead, 1);
  assert.equal(bySha.keep, true);
  assert.match(bySha.detail, new RegExp(`commitsAheadOf\\(old@${cut.sha.slice(0, 8)}\\)=1`));
});

test('own commits already merged into the base branch do not keep it', async (t) => {
  const { base, repo: r } = repo(t);
  const cut = await resolveWorktreeBase(r);
  const wt = path.join(base, 'wt');
  assert.equal((await addWorktree(r, wt, cut.sha)).ok, true);
  commit(wt, 'w.txt', 'worker\n');
  const branch = git(wt, 'rev-parse', '--abbrev-ref', 'HEAD');
  assert.equal((await worktreeHasUnintegratedWork(wt, 'main', cut.sha)).keep, true);
  git(r, 'merge', '-q', '--ff-only', branch);
  const after = await worktreeHasUnintegratedWork(wt, 'main', cut.sha);
  assert.equal(after.keep, false, after.detail);
});

test('addWorktree reuses an existing agent branch instead of checking out the base', async (t) => {
  const { base, repo: r } = repo(t);
  const wt = path.join(base, 'worker-req1');
  const first = await addWorktree(r, wt, 'main');
  assert.equal(first.ok, true, first.error);
  commit(wt, 'w.txt', 'earlier work\n');
  git(r, 'worktree', 'remove', wt);
  const again = await addWorktree(r, wt, 'main');
  assert.equal(again.ok, true, again.error);
  assert.equal(again.reused, true);
  assert.equal(git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), first.branch);
  assert.ok(fs.existsSync(path.join(wt, 'w.txt')), 'the earlier work is on the reused branch');
});

test('a worktree left registered at the same path on the agent branch is re-entered', async (t) => {
  // A start that failed after creating it, then a retry under the same id:
  // every `worktree add` fails on the taken path, and the agent used to run
  // unisolated in the user's checkout.
  const { base, repo: r } = repo(t);
  const wt = path.join(base, 'worker-req2');
  const first = await addWorktree(r, wt, 'main');
  assert.equal(first.ok, true, first.error);
  const again = await addWorktree(r, wt, 'main');
  assert.equal(again.ok, true, again.error);
  assert.equal(again.reused, true);
  assert.equal(again.branch, first.branch);
});

test('a path registered on another branch is refused, not silently shared', async (t) => {
  const { base, repo: r } = repo(t);
  const wt = path.join(base, 'worker-req3');
  git(r, 'worktree', 'add', '-q', '-b', 'someone-else', wt);
  const res = await addWorktree(r, wt, 'main');
  assert.equal(res.ok, false);
  assert.match(res.error, /someone-else/);
});

test('a start that fails releases the worktree it made', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  assert.match(src, /if \(!res\.ok\) rollbackStartWorktree\(opts\.id\);/);
  assert.match(src, /worktreesThisStart\.add\(opts\.id\);/);
});

test('paths are compared the way git prints them: slashes, case on Windows, real path', (t) => {
  const { samePath } = loadTs('src/main/git.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md same-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // os.tmpdir() can be an 8.3 short name on Windows (C:\Users\RUNNER~1\...),
  // while git reports the long real path.
  assert.equal(samePath(dir, fs.realpathSync.native(dir)), true);
  assert.equal(samePath(dir, dir.replace(/\\/g, '/') + '/'), true);
  if (process.platform === 'win32') assert.equal(samePath(dir, dir.toUpperCase()), true);
  assert.equal(samePath(dir, path.join(dir, 'other')), false);
});
