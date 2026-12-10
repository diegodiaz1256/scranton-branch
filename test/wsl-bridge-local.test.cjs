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

test('a relaunch that cannot take back the hooks port fails and is tried again, never moving silently', async (t) => {
  const a = await service(t, 'office');
  const bridge = new WslBridge('Local', []);
  bridge.relaunchMs = [100, 100, 100];
  const moved = [];
  bridge.onPortMoved = (...m) => moved.push(m);
  t.after(() => bridge.stop());
  const port = await bridge.ensure({ name: 'hooks', port: 0, target: { port: a } });
  // The dead bridge's port is held by something else for a while.
  bridge.proc.kill();
  await new Promise((r) => setTimeout(r, 50));
  const squatter = net.createServer().listen(port, '127.0.0.1');
  await new Promise((r) => squatter.once('listening', r));
  // Strict relaunches wait ~5s each for the port; free it during the second.
  await new Promise((r) => setTimeout(r, 6500));
  assert.equal(bridge.ports.hooks, undefined, 'not up on another port');
  await new Promise((r) => squatter.close(r));
  for (let i = 0; i < 200 && bridge.ports.hooks !== port; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(bridge.ports.hooks, port);
  assert.deepEqual(moved, []);
  assert.equal(await say(port), 'office');
});

test('a port that moves anyway is reported', async (t) => {
  const a = await service(t, 'office');
  const bridge = new WslBridge('Local', []);
  bridge.relaunchMs = [];
  const moved = [];
  bridge.onPortMoved = (...m) => moved.push(m);
  t.after(() => bridge.stop());
  const port = await bridge.ensure({ name: 'hooks', port: 0, target: { port: a } });
  bridge.proc.kill();
  await new Promise((r) => setTimeout(r, 300));
  const squatter = net.createServer().listen(port, '127.0.0.1');
  await new Promise((r) => squatter.once('listening', r));
  t.after(() => squatter.close());
  // No relaunch left: the next agent start binds anywhere, and says so.
  const now = await bridge.ensure({ name: 'hooks', port: 0, target: { port: a } });
  assert.notEqual(now, port);
  assert.deepEqual(moved, [['hooks', port, now]]);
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

async function hookBridge(t) {
  const mute = net.createServer((s) => { s.on('error', () => {}); s.on('data', () => s.end()); });
  await new Promise((r) => mute.listen(0, '127.0.0.1', r));
  t.after(() => mute.close());
  const ok = await service(t, '{}');
  const bridge = new WslBridge('Local', []);
  bridge.hookAlertAfter = 3;
  const alerts = [];
  bridge.onHooksDown = (n) => alerts.push(n);
  t.after(() => bridge.stop());
  const port = await bridge.ensure({ name: 'hooks', port: 0, target: { port: mute.address().port } });
  const to = (target) => bridge.ensure({ name: 'hooks', port: 0, target: { port: target === 'ok' ? ok : mute.address().port } });
  const settle = () => new Promise((r) => setTimeout(r, 100));
  return { bridge, port, alerts, to, settle };
}

test('unanswered hook connections past the limit tell the human, then a cooldown holds', async (t) => {
  const { port, alerts, settle } = await hookBridge(t);
  for (let i = 0; i < 2; i++) assert.equal(await say(port), '');
  await settle();
  assert.deepEqual(alerts, []);
  for (let i = 0; i < 4; i++) await say(port);
  await settle();
  assert.deepEqual(alerts, [3], 'one notice; the cooldown holds the rest');
});

test('no notice while answers keep up with the misses', async (t) => {
  const { port, alerts, to, settle } = await hookBridge(t);
  for (let i = 0; i < 3; i++) {
    await to('ok'); assert.equal(await say(port), '{}');
    await to('mute'); await say(port);
  }
  await settle();
  assert.deepEqual(alerts, [], '3 misses, 3 answers: the office is answering');
});

test('misses outside the window are forgotten; after the cooldown it tells again', async (t) => {
  const { bridge, port, alerts, settle } = await hookBridge(t);
  bridge.hookWindowMs = 300;
  bridge.hookAlertCooldownMs = 0;
  for (let i = 0; i < 2; i++) await say(port);
  await new Promise((r) => setTimeout(r, 400));
  await say(port);
  await settle();
  assert.deepEqual(alerts, [], 'the first two fell out of the window');
  for (let i = 0; i < 2; i++) await say(port);
  await settle();
  assert.equal(alerts.length >= 1, true);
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
