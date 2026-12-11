'use strict';

// Git into a WSL repo without the per-call login shell, and read-only calls
// batched into one wsl.exe (src/main/wsl.ts gitInvocation/gitIsLight,
// src/main/wslGitBatch.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const loadTs = require('./load-ts.cjs');

const { gitInvocation, gitIsLight } = loadTs('src/main/wsl.ts');
const { WslGitBatcher, parseBatchOutput, batchArgs, WSL_GIT_BATCH_SCRIPT } = loadTs('src/main/wslGitBatch.ts');

const REPO = '\\\\wsl.localhost\\Ubuntu\\home\\u\\repo';
const HIVE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=', '-c', 'commit.gpgsign=false'];

test('read-only and hook-free git calls skip the login shell', () => {
  for (const args of [['status', '--porcelain'], ['rev-parse', 'HEAD'], ['log', '-1'], [...HIVE, 'add', '-A'], [...HIVE, 'commit', '-q', '-m', 'x']]) {
    assert.equal(gitIsLight(args), true, args.join(' '));
  }
  // May run a hook (husky needs nvm's node) or a credential helper.
  for (const args of [['commit', '-m', 'x'], ['push'], ['fetch'], ['checkout', 'main'], ['switch', 'x'], ['worktree', 'add', 'p'], ['-c', 'core.fsmonitor=', 'commit', '-m', 'x'], []]) {
    assert.equal(gitIsLight(args), false, args.join(' '));
  }
});

test('gitInvocation: a light call runs git through plain sh, others keep the login shell', () => {
  const light = gitInvocation(REPO, ['status', '-z'], 'win32');
  assert.equal(light.file, 'wsl.exe');
  assert.deepEqual(light.args.slice(0, 7), ['-d', 'Ubuntu', '--cd', '/home/u/repo', '--exec', 'sh', '-c']);
  assert.ok(!light.args.includes('-lc'));
  assert.deepEqual(light.args.slice(-3), ['sh', 'status', '-z']);
  assert.equal(light.distro, 'Ubuntu');

  const heavy = gitInvocation(REPO, ['commit', '-m', 'x'], 'win32');
  assert.ok(heavy.args.includes('-lc'));
  assert.deepEqual(heavy.args.slice(-4), ['git', 'commit', '-m', 'x']);

  // Windows paths in arguments are still translated.
  const mapped = gitInvocation(REPO, ['ls-files', 'C:\\x\\y'], 'win32');
  assert.equal(mapped.args[mapped.args.length - 1], '/mnt/c/x/y');

  // Not a WSL repo (or not Windows): plain git.
  assert.deepEqual(gitInvocation('C:\\r', ['status'], 'win32'), { file: 'git', args: ['status'], cwd: 'C:\\r' });
  assert.equal(gitInvocation(REPO, ['status'], 'linux').file, 'git');
});

function frame(code, out, err) {
  const o = Buffer.from(out);
  const e = Buffer.from(err);
  return Buffer.concat([Buffer.from(`\x1e${code} ${o.length} ${e.length}\n`), o, e]);
}

test('parseBatchOutput splits by byte counts, NULs and newlines included', () => {
  const buf = Buffer.concat([frame(0, ' M a\0?? b c\0', ''), frame(128, '', 'fatal: no\n'), frame(0, 'x\n\x1e9 9 9\n', 'warn')]);
  const runs = parseBatchOutput(buf);
  assert.equal(runs.length, 3);
  assert.equal(runs[0].stdout.toString(), ' M a\0?? b c\0');
  assert.equal(runs[1].code, 128);
  assert.equal(runs[1].stderr.toString(), 'fatal: no\n');
  assert.equal(runs[2].stdout.toString(), 'x\n\x1e9 9 9\n');
  assert.equal(runs[2].stderr.toString(), 'warn');
  // Cut short: only the finished calls.
  assert.equal(parseBatchOutput(buf.subarray(0, buf.length - 2)).length, 2);
  assert.deepEqual(batchArgs([['status'], ['log', '-1']]), ['1', 'status', '2', 'log', '-1']);
});

test('calls for one repo within the window go out as one wsl.exe, identical ones shared', async () => {
  const batches = [];
  const runner = async (distro, cwd, calls) => {
    batches.push({ distro, cwd, calls });
    return Buffer.concat(calls.map((c, i) => frame(i === 1 ? 1 : 0, `out:${c.join(' ')}`, i === 1 ? 'bad' : '')));
  };
  const b = new WslGitBatcher(runner, 5);
  const [a, s1, s2, l, other] = await Promise.all([
    b.run('Ubuntu', '/r', ['rev-parse', 'HEAD']),
    b.run('Ubuntu', '/r', ['status', '-z']),
    b.run('Ubuntu', '/r', ['status', '-z']),
    b.run('Ubuntu', '/r', ['log', '-1']),
    b.run('Ubuntu', '/other', ['status', '-z'])
  ]);
  assert.equal(batches.length, 2, 'one wsl.exe per repo');
  assert.deepEqual(batches[0].calls, [['rev-parse', 'HEAD'], ['status', '-z'], ['log', '-1']]);
  assert.equal(a.stdout.toString(), 'out:rev-parse HEAD');
  assert.equal(s1.code, 1);
  assert.equal(s1.stderr.toString(), 'bad');
  assert.equal(s2, s1, 'identical calls share one answer');
  assert.equal(l.stdout.toString(), 'out:log -1');
  assert.equal(other.stdout.toString(), 'out:status -z');
});

test('a poll that comes round while the last one still runs joins it, not a new wsl.exe', async () => {
  let started = 0;
  let release;
  const runner = (d, c, calls) => { started++; return new Promise((res) => { release = () => res(Buffer.concat(calls.map(() => frame(0, `n${started}`, '')))); }); };
  const b = new WslGitBatcher(runner, 1);
  const first = b.run('U', '/r', ['status']);
  await new Promise((r) => setTimeout(r, 10)); // the batch is running now
  const again = b.run('U', '/r', ['status']);
  assert.equal(again, first);
  release();
  assert.equal((await first).stdout.toString(), 'n1');
  assert.equal(started, 1);
  const later = b.run('U', '/r', ['status']);
  await new Promise((r) => setTimeout(r, 10));
  release();
  assert.equal((await later).stdout.toString(), 'n2', 'a call after the answer asks again');
});

test('a batch that fails or is cut short rejects the calls it did not finish', async () => {
  const b = new WslGitBatcher(async () => { throw new Error('wsl.exe gone'); }, 1);
  await assert.rejects(b.run('U', '/r', ['status']), /wsl.exe gone/);
  const cut = new WslGitBatcher(async () => frame(0, 'ok', ''), 1);
  const [first, second] = await Promise.allSettled([cut.run('U', '/r', ['a1']), cut.run('U', '/r', ['a2'])]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
});

// The Linux half for real, where a POSIX bash is at hand (not Windows, whose
// `bash` may be WSL's launcher).
test('the batch script runs each call and frames its output', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'wsl-git-batch-'));
  try {
    const r = spawnSync('bash', ['-c', WSL_GIT_BATCH_SCRIPT, 'bash', ...batchArgs([['init', '-q'], ['rev-parse', '--is-inside-work-tree'], ['rev-parse', 'no-such-ref']])], { cwd: dir });
    const runs = parseBatchOutput(r.stdout);
    assert.equal(runs.length, 3);
    assert.equal(runs[0].code, 0);
    assert.equal(runs[1].stdout.toString().trim(), 'true');
    assert.notEqual(runs[2].code, 0);
    assert.ok(runs[2].stderr.length > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
