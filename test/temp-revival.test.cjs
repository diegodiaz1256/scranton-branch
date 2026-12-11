'use strict';

// A temp released without a done (archive request, idle/token reap, stop) was
// started again a second later under the same id, with an empty context. Only
// a done blocked it. tempRevival treats `released` like a done.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const loadTs = require('./load-ts.cjs');
const { tempRevival } = loadTs('src/main/tempWorkers.ts');

test('not a temp: a normal start', () => {
  assert.equal(tempRevival(undefined, null, false), 'none');
});

test('an unfinished temp is restored under the worker controller', () => {
  assert.equal(tempRevival({}, null, false), 'restore');
  assert.equal(tempRevival({ released: false }, null, true), 'restore');
});

test('a temp that signaled done is refused unless the human reopens it', () => {
  assert.equal(tempRevival({}, 123, false), 'refuse');
  assert.equal(tempRevival({}, 123, true), 'regular');
});

test('a released temp with no done is refused too, unless reopened', () => {
  assert.equal(tempRevival({ released: true }, null, false), 'refuse');
  assert.equal(tempRevival({ released: true }, null, true), 'regular');
});

test('every way a temp is let go persists released', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  for (const marker of [
    "console.log(`[worker] archived ${id} at the request of",
    'console.log(`[worker] ${workerId} signaled done — releasing`)',
    'console.warn(`[worker] reaping ${workerId} — token cap',
    'console.warn(`[worker] reaping idle ${workerId}',
    'console.log(`[worker] manual stop requested for ${workerId}`)'
  ]) {
    const at = src.indexOf(marker);
    assert.ok(at > 0, `marker not found: ${marker}`);
    const before = src.slice(Math.max(0, at - 200), at);
    assert.match(before, /markTempReleased\((id|workerId)\)/, `no markTempReleased before: ${marker}`);
  }
});

test('a temp back in a fresh session gets its task again, marked as a restart', () => {
  const { restartedTempOrder, RESTARTED_TEMP_PREFIX } = loadTs('src/main/tempWorkers.ts');
  const body = restartedTempOrder('  Fix the login bug  ', 'alice');
  assert.ok(body.startsWith('[RESTARTED — fresh session, previous context lost; check your branch/worktree for progress]'));
  assert.ok(body.startsWith(RESTARTED_TEMP_PREFIX));
  assert.match(body, /\n\nFix the login bug\n\n/);
  assert.match(body, /outbox message to alice with "act":"done"/);
});

test('pty:spawn re-sends the task only when the session was not resumed', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  assert.match(src, /if \(res\.ok && tempId && temp && res\.resumed !== true && !callerResumes\) redeliverTempOrder\(tempId, temp\);/);
});

test('caller args that already continue a session count as resumed', () => {
  const { argsResume } = loadTs('src/main/tempWorkers.ts');
  assert.equal(argsResume(['--resume', 'abc']), true);
  assert.equal(argsResume(['--resume=abc']), true);
  assert.equal(argsResume(['--continue']), true);
  assert.equal(argsResume(['--conversation', 'x']), true);
  assert.equal(argsResume(['resume', '--last']), true);
  assert.equal(argsResume(['--model', 'opus']), false);
  assert.equal(argsResume(['-c', 'model=x']), false);
  assert.equal(argsResume(undefined), false);
});

test('a work order still unread in the inbox is not re-sent', (t) => {
  const { hasUnreadOrder } = loadTs('src/main/tempWorkers.ts');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'temp-inbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(hasUnreadOrder(dir, 'r1'), false);
  fs.mkdirSync(path.join(dir, 'inbox', '.done'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inbox', '.done', 'a.json'), JSON.stringify({ conversation: 'worker-r1' }));
  assert.equal(hasUnreadOrder(dir, 'r1'), false, 'a filed order is read');
  fs.writeFileSync(path.join(dir, 'inbox', 'b.json'), JSON.stringify({ conversation: 'worker-r1' }));
  assert.equal(hasUnreadOrder(dir, 'r1'), true);
  assert.equal(hasUnreadOrder(dir, 'r2'), false);
});

test('a legacy temp with no recorded task is neither re-sent nor reported', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const fn = src.slice(src.indexOf('function redeliverTempOrder('));
  assert.match(fn, /if \(!objective\) return;/);
  assert.ok(fn.indexOf('if (!objective) return;') < fn.indexOf('informOwner('));
});
