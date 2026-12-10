'use strict';
// Agents resumed after their WSL distro went away (src/main/wslRevive.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { WslReviveWatcher } = loadTs('src/main/wslRevive.ts');

function watcher({ running = true, up = [true] } = {}) {
  const got = { revived: [], notes: [], bringUps: 0, runningAsked: 0 };
  const w = new WslReviveWatcher({
    isRunning: async () => { got.runningAsked++; return running; },
    bringUp: async () => up[Math.min(got.bringUps++, up.length - 1)],
    revive: (distro, ids) => got.revived.push({ distro, ids }),
    notify: (title) => got.notes.push(title)
  });
  w.settleMs = 10;
  w.bringUpMs = [1, 1, 1];
  return { w, got };
}
const settle = async (w) => { await new Promise((r) => setTimeout(r, 40)); await w.idle(); };

test('several agents of one distro ending together are revived once it answers', async () => {
  const { w, got } = watcher();
  w.exited('a', 'Ubuntu');
  w.exited('b', 'ubuntu');
  w.exited('c', 'Ubuntu');
  w.exited('x', 'Debian');
  await settle(w);
  assert.deepEqual(got.revived, [{ distro: 'Ubuntu', ids: ['a', 'b', 'c'] }]);
  assert.equal(got.notes.length, 1);
});

test('one agent ending while the distro still runs is its own business', async () => {
  const { w, got } = watcher({ running: true });
  w.exited('a', 'Ubuntu');
  await settle(w);
  assert.equal(got.runningAsked, 1);
  assert.deepEqual(got.revived, []);
});

test('one agent ending with its distro stopped is revived', async () => {
  const { w, got } = watcher({ running: false });
  w.exited('a', 'Ubuntu');
  await settle(w);
  assert.deepEqual(got.revived, [{ distro: 'Ubuntu', ids: ['a'] }]);
});

test('a distro that does not come back is reported, nothing revived', async () => {
  const { w, got } = watcher({ up: [false] });
  w.exited('a', 'Ubuntu');
  w.exited('b', 'Ubuntu');
  await settle(w);
  assert.equal(got.bringUps, 3);
  assert.deepEqual(got.revived, []);
  assert.deepEqual(got.notes, ['WSL did not come back']);
});

test('a distro that keeps dying is not revived in a loop', async () => {
  const { w, got } = watcher();
  w.maxRevives = 2;
  for (let i = 0; i < 3; i++) {
    w.exited(`a${i}`, 'Ubuntu');
    w.exited(`b${i}`, 'Ubuntu');
    await settle(w);
  }
  assert.equal(got.revived.length, 2);
  assert.equal(got.notes[got.notes.length - 1], 'WSL keeps stopping');
});
