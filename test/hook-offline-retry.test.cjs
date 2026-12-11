'use strict';
// officeAsk (src/shared/hookOffline.ts): a connection that reaches the relay
// but gets no answer (a WSL bridge whose pipe to the app was busy) is asked
// again, not read as "the office is down" on the first try.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const loadTs = require('./load-ts.cjs');

const { HOOK_OFFLINE_JS } = loadTs('src/shared/hookOffline.ts');
const officeAsk = new Function(HOOK_OFFLINE_JS + '\nreturn officeAsk;')();

// A server that hangs up (silently or with a reset) the first `fails`
// connections, then answers.
async function flaky(t, fails, how) {
  let seen = 0;
  const srv = net.createServer((c) => {
    c.on('error', () => {});
    c.once('data', () => {
      seen++;
      if (seen <= fails) { if (how === 'reset') c.resetAndDestroy(); else c.end(); }
      else c.end('{"ok":true}\n');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { sock: `tcp://127.0.0.1:${srv.address().port}`, seen: () => seen };
}

const ask = (sock, waitMs, tries) => new Promise((resolve) => {
  const t0 = Date.now();
  officeAsk(net.createConnection, sock, { hook_event_name: 'PreToolUse' }, waitMs, tries, (r) => resolve({ r, ms: Date.now() - t0 }));
});

test('a connection closed with no answer is asked again', async (t) => {
  const s = await flaky(t, 2, 'end');
  const { r } = await ask(s.sock, 10000, 5);
  assert.equal(r.trim(), '{"ok":true}');
  assert.equal(s.seen(), 3);
});

test('an error after connecting is asked again', async (t) => {
  if (typeof net.Socket.prototype.resetAndDestroy !== 'function') { t.skip('needs socket.resetAndDestroy'); return; }
  const s = await flaky(t, 1, 'reset');
  const { r } = await ask(s.sock, 10000, 5);
  assert.equal(r.trim(), '{"ok":true}');
  assert.equal(s.seen(), 2);
});

test('tries caps the attempts; no answer at all is null', async (t) => {
  const s = await flaky(t, 100, 'end');
  const { r } = await ask(s.sock, 10000, 2);
  assert.equal(r, null);
  assert.equal(s.seen(), 2);
});

test('waitMs caps the whole wait, retries included', async (t) => {
  const s = await flaky(t, 100, 'end');
  const { r, ms } = await ask(s.sock, 1200, 50);
  assert.equal(r, null);
  assert.ok(ms < 2000, `gave up after ${ms}ms`);
  assert.ok(s.seen() >= 2 && s.seen() <= 3, `asked ${s.seen()} times`);
});

test('a payload over the hook server\'s frame cap is not sent at all, so never retried', async (t) => {
  const { HOOK_MAX_FRAME_BYTES } = loadTs('src/shared/hookOffline.ts');
  const s = await flaky(t, 0, 'end');
  let calls = 0;
  const connect = (...a) => { calls++; return net.createConnection(...a); };
  const t0 = Date.now();
  const r = await new Promise((resolve) => officeAsk(connect, s.sock, { tool_input: { content: 'x'.repeat(HOOK_MAX_FRAME_BYTES + 1) } }, 10000, 10, resolve));
  assert.equal(r, null);
  assert.equal(calls, 0);
  assert.ok(Date.now() - t0 < 200);
  // Just under the cap still asks.
  const ok = await new Promise((resolve) => officeAsk(connect, s.sock, { c: 'x'.repeat(HOOK_MAX_FRAME_BYTES - 20) }, 10000, 10, resolve));
  assert.equal(ok.trim(), '{"ok":true}');
});

test('officeBudget counts from the hook process\'s start', () => {
  const at = (uptimeS) => new Function('process', HOOK_OFFLINE_JS + '\nreturn officeBudget;')({ env: {}, uptime: () => uptimeS })(20000);
  assert.equal(at(0), 20000);
  assert.equal(at(3), 17000, 'node startup and stdin are part of the budget');
  assert.equal(at(25), 500, 'never below half a second');
});

test('one-shot shims decide before their CLI kills the hook', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'hive.ts'), 'utf8');
  const waitOf = (shim) => {
    const body = src.slice(src.indexOf(`const ${shim} = \``));
    return /officeAsk\([^,]+, \w+, payload, pre \? officeBudget\((\d+)\)/.exec(body)[1];
  };
  assert.equal(waitOf('HOOK_SHIM'), '20000', 'Claude and Codex (30s Codex timeout)');
  assert.equal(waitOf('GEMINI_HOOK_SHIM'), '20000', 'Gemini (30s timeout)');
  assert.equal(waitOf('GROK_HOOK_SHIM'), '4000', 'Grok (5s default timeout)');
});

test('a refused socket is still tried again', async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  let calls = 0;
  const connect = (...a) => { calls++; return net.createConnection(...a); };
  const r = await new Promise((resolve) => officeAsk(connect, `tcp://127.0.0.1:${port}`, {}, 5000, 3, resolve));
  assert.equal(r, null);
  assert.equal(calls, 3);
});
