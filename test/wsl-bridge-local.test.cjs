'use strict';
// The WSL bridge's app half driving its Linux half, run here with local node
// instead of `wsl.exe ... node -e` (src/main/wslBridge.ts). No WSL needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const net = require('node:net');
const readline = require('node:readline');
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

test('a bridge that dies is relaunched on its own, on the port agents hold', async (t) => {
  const a = await service(t, 'office');
  const bridge = new WslBridge('Local', []);
  bridge.relaunchMs = [100, 100];
  t.after(() => bridge.stop());
  const port = await bridge.ensure({ name: 'hooks', port: 0, target: { port: a } });
  const first = spawned.length;
  bridge.proc.kill();
  for (let i = 0; i < 100 && !(spawned.length > first && bridge.ports.hooks); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawned.length, first + 1, 'relaunched without an agent asking');
  assert.equal(bridge.ports.hooks, port);
  assert.equal(await say(port), 'office');
});

test('a bridge that dies is left down when nothing needs it, or after stop()', async (t) => {
  const a = await service(t, 'office');
  const bridge = new WslBridge('Local', []);
  bridge.relaunchMs = [50];
  bridge.keepAlive = () => false;
  t.after(() => bridge.stop());
  await bridge.ensure({ name: 'hooks', port: 0, target: { port: a } });
  const first = spawned.length;
  bridge.proc.kill();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(spawned.length, first);
  bridge.keepAlive = () => true;
  await bridge.ensure({ name: 'hooks', port: 0, target: { port: a } });
  bridge.stop();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(spawned.length, first + 1, 'stop() is final');
});

test('the Linux half falls back to any port when the one it had is taken', async (t) => {
  const taken = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => taken.once('listening', r));
  t.after(() => taken.close());
  const spec = JSON.stringify([{ name: 'hooks', port: 0, prefer: taken.address().port }]);
  const p = realSpawn(process.execPath, ['-e', BRIDGE_SCRIPT, spec], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => p.stdin.end());
  const ready = await new Promise((resolve) => readline.createInterface({ input: p.stdout }).on('line', (l) => { const m = JSON.parse(l); if (m.t === 'ready') resolve(m); }));
  assert.equal(typeof ready.ports.hooks, 'number');
  assert.notEqual(ready.ports.hooks, taken.address().port);
});
