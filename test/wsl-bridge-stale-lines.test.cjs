'use strict';
// A line still buffered from a bridge that was replaced is ignored: it must
// not overwrite the new bridge's ports or open connections through it
// (src/main/wslBridge.ts). spawn is replaced with fake processes whose
// stdout the test writes.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const loadTs = require('./load-ts.cjs');

const realSpawn = cp.spawn;
const fakes = [];
cp.spawn = () => {
  const p = new EventEmitter();
  p.stdout = new PassThrough();
  p.stderr = new PassThrough();
  p.stdin = new PassThrough();
  p.stdin.resume();
  p.kill = () => { setImmediate(() => p.emit('exit', null)); return true; };
  fakes.push(p);
  return p;
};
const { WslBridge } = loadTs('src/main/wslBridge.ts');
test.after(() => { cp.spawn = realSpawn; });

const line = (p, m) => p.stdout.write(JSON.stringify(m) + '\n');
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('lines from a replaced bridge are ignored', async (t) => {
  const bridge = new WslBridge('Fake', [{ name: 'hooks', port: 0, target: { port: 1 } }]);
  bridge.relaunchMs = [10];
  t.after(() => bridge.stop());
  const first = bridge.start();
  line(fakes[0], { t: 'ready', ports: { hooks: 40001 } });
  assert.deepEqual(await first, { hooks: 40001 });
  // The bridge dies; it is relaunched and comes up on the same port.
  const old = fakes[0];
  old.emit('exit', 1);
  for (let i = 0; i < 50 && fakes.length < 2; i++) await tick(10);
  assert.equal(fakes.length, 2);
  line(fakes[1], { t: 'ready', ports: { hooks: 40001 } });
  await tick();
  // The dead one's buffered output arrives late.
  line(old, { t: 'ready', ports: { hooks: 49999 } });
  line(old, { t: 'o', c: 7, n: 'hooks' });
  await tick();
  assert.equal(bridge.ports.hooks, 40001);
  assert.equal(bridge.socks.has(7), false, 'no connection opened for the old bridge');
});
