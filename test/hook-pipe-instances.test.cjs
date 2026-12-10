'use strict';
// The Windows hook server keeps 64 pipe instances waiting, not libuv's 4
// (src/main/hooks.ts listenHookServer). Node reads the count from the env
// inside listen(); it must not stay in the app's env for agents to inherit.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };
const { listenHookServer, HOOK_PIPE_INSTANCES } = loadTs('src/main/hooks.ts');

test('on Windows listen() sees the pending instance count, and the env is restored', () => {
  delete process.env.NODE_PENDING_PIPE_INSTANCES;
  let seen;
  listenHookServer({ listen: () => { seen = process.env.NODE_PENDING_PIPE_INSTANCES; } }, 'x', 'win32');
  assert.equal(seen, String(HOOK_PIPE_INSTANCES));
  assert.equal(process.env.NODE_PENDING_PIPE_INSTANCES, undefined);
  process.env.NODE_PENDING_PIPE_INSTANCES = '7';
  listenHookServer({ listen: () => {} }, 'x', 'win32');
  assert.equal(process.env.NODE_PENDING_PIPE_INSTANCES, '7');
  delete process.env.NODE_PENDING_PIPE_INSTANCES;
});

test('elsewhere nothing is set', () => {
  let seen = 'unset';
  listenHookServer({ listen: () => { seen = process.env.NODE_PENDING_PIPE_INSTANCES; } }, 'x', 'linux');
  assert.equal(seen, undefined);
});

test('a real named pipe serves many clients at once', { skip: process.platform !== 'win32' && 'Windows named pipes' }, async (t) => {
  const sock = `\\\\.\\pipe\\md-hook-instances-${process.pid}`;
  const srv = net.createServer((c) => c.end('ok'));
  listenHookServer(srv, sock);
  await new Promise((r) => srv.once('listening', r));
  t.after(() => srv.close());
  const one = () => new Promise((resolve, reject) => { const c = net.connect(sock); let s = ''; c.on('data', (d) => { s += d; }); c.on('close', () => resolve(s)); c.on('error', reject); });
  const got = await Promise.all(Array.from({ length: 40 }, one));
  assert.ok(got.every((s) => s === 'ok'));
});
