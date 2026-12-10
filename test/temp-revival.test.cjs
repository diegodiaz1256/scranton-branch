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
