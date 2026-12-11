'use strict';
// The WSL bridge's heartbeat (a hung bridge is killed and relaunched) and its
// stdout backpressure, run with local node instead of wsl.exe
// (src/main/wslBridge.ts). No WSL needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const net = require('node:net');
const loadTs = require('./load-ts.cjs');

const realSpawn = cp.spawn;
const spawned = [];
const { WslBridge, BRIDGE_SCRIPT } = loadTs('src/main/wslBridge.ts');
// A bridge that says 'ready' and then never answers anything (a hung VM).
const HUNG = `process.stdout.write(JSON.stringify({ t: 'ready', ports: {} }) + '\\n'); process.stdin.resume(); setInterval(() => {}, 1000);`;
let script = BRIDGE_SCRIPT;
cp.spawn = (_file, args, opts) => {
  const p = realSpawn(process.execPath, ['-e', script, args[args.length - 1]], opts);
  spawned.push(p);
  return p;
};
test.after(() => { cp.spawn = realSpawn; for (const p of spawned) { try { p.kill(); } catch { /* gone */ } } });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a bridge that stops answering is killed and relaunched', async (t) => {
  script = HUNG;
  const bridge = new WslBridge('Local', []);
  bridge.heartbeatMs = 100;
  bridge.heartbeatTimeoutMs = 300;
  bridge.relaunchMs = [50, 50, 50];
  t.after(() => { bridge.stop(); script = BRIDGE_SCRIPT; });
  await bridge.start();
  const first = spawned.length;
  const hung = spawned[first - 1];
  for (let i = 0; i < 60 && spawned.length === first; i++) await wait(50);
  assert.ok(hung.exitCode !== null || hung.signalCode !== null, 'the hung bridge was killed');
  assert.ok(spawned.length > first, 'and a new one started');
});

test('a bridge that answers its pings is left alone', async (t) => {
  script = BRIDGE_SCRIPT;
  const bridge = new WslBridge('Local', []);
  bridge.heartbeatMs = 50;
  bridge.heartbeatTimeoutMs = 200;
  t.after(() => bridge.stop());
  await bridge.start();
  const first = spawned.length;
  await wait(700);
  assert.equal(spawned.length, first, 'not relaunched');
  assert.equal(spawned[first - 1].exitCode, null, 'still running');
});

test('the Linux half stops reading agents while its stdout is full', async (t) => {
  const srvPort = 0;
  const p = realSpawn(process.execPath, ['-e', BRIDGE_SCRIPT, JSON.stringify([{ name: 'x', port: srvPort }])], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { try { p.kill(); } catch { /* gone */ } });
  // Read the 'ready' line, then stop reading the bridge's stdout.
  const port = await new Promise((resolve) => {
    let buf = '';
    const onData = (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      p.stdout.off('data', onData);
      p.stdout.pause();
      resolve(JSON.parse(buf.slice(0, nl)).ports.x);
    };
    p.stdout.on('data', onData);
  });
  const sent = 24 * 1024 * 1024;
  const s = net.connect(port, '127.0.0.1');
  t.after(() => s.destroy());
  await new Promise((r) => s.once('connect', r));
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  for (let i = 0; i < sent / chunk.length; i++) s.write(chunk);
  await wait(3000);
  assert.ok(s.writableLength > 0, `the agent's writes wait in its socket (${s.writableLength} bytes pending)`);
  // Read again: everything arrives.
  let got = 0;
  let rest = '';
  p.stdout.on('data', (d) => {
    rest += d;
    let nl;
    while ((nl = rest.indexOf('\n')) >= 0) {
      const m = JSON.parse(rest.slice(0, nl));
      rest = rest.slice(nl + 1);
      if (m.t === 'd') got += Buffer.from(m.b, 'base64').length;
    }
  });
  p.stdout.resume();
  for (let i = 0; i < 200 && got < sent; i++) await wait(50);
  assert.equal(got, sent);
});
