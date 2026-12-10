'use strict';
// The WSL bridge's app half driving its Linux half, run here with local node
// instead of `wsl.exe ... node -e` (src/main/wslBridge.ts). No WSL needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const net = require('node:net');
const loadTs = require('./load-ts.cjs');

const realSpawn = cp.spawn;
const spawned = [];
const { WslBridge, BRIDGE_SCRIPT } = loadTs('src/main/wslBridge.ts');
// wslCommand ends its args with the bridge's own: [..., '-e', script, spec].
cp.spawn = (_file, args, opts) => {
  const p = realSpawn(process.execPath, ['-e', BRIDGE_SCRIPT, args[args.length - 1]], opts);
  spawned.push(p);
  return p;
};
test.after(() => { cp.spawn = realSpawn; for (const p of spawned) { try { p.kill(); } catch { /* gone */ } } });

async function service(t, word) {
  const srv = net.createServer((s) => { s.on('error', () => {}); s.on('data', () => s.end(word)); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return srv.address().port;
}

const say = (port) => new Promise((resolve, reject) => {
  const s = net.connect(port, '127.0.0.1', () => s.write('hi'));
  let got = '';
  s.on('data', (d) => { got += d; });
  s.on('close', () => resolve(got));
  s.on('error', reject);
});

test('a known listener with a new target leads the same port there', async (t) => {
  const a = await service(t, 'office-a');
  const b = await service(t, 'office-b');
  const bridge = new WslBridge('Local', []);
  t.after(() => bridge.stop());
  const port = await bridge.ensure({ name: 'hooks', port: 0, target: { port: a } });
  assert.equal(typeof port, 'number');
  assert.equal(await say(port), 'office-a');
  assert.equal(await bridge.ensure({ name: 'hooks', port: 0, target: { port: b } }), port, 'agents keep their HIVE_SOCK');
  assert.equal(await say(port), 'office-b');
});
