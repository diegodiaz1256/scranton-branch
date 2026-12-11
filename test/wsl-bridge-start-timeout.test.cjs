'use strict';
// A WSL bridge that never says 'ready' is killed and forgotten, so the next
// agent starts a fresh one instead of getting the same rejected promise until
// the app restarts (src/main/wslBridge.ts). No WSL needed: spawn is replaced
// with a node process that stays silent.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const realSpawn = cp.spawn;
const spawned = [];
cp.spawn = () => {
  const p = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  spawned.push(p);
  return p;
};
const { WslBridge } = loadTs('src/main/wslBridge.ts');

test('a bridge that times out is killed, and the next start() launches a new one', async (t) => {
  t.after(() => { cp.spawn = realSpawn; for (const p of spawned) { try { p.kill(); } catch { /* gone */ } } });
  const b = new WslBridge('Fake', [{ name: 'hooks', port: 0, target: { port: 1 } }]);
  b.startTimeoutMs = 300;
  await assert.rejects(b.start(), /did not start/);
  assert.equal(spawned.length, 1);
  await new Promise((r) => (spawned[0].exitCode !== null || spawned[0].signalCode ? r() : spawned[0].once('exit', r)));
  const again = b.start();
  assert.equal(spawned.length, 2, 'a fresh bridge, not the old rejected promise');
  await assert.rejects(again, /did not start/);
});
