'use strict';
// A bridged connection whose connect to the Windows service fails once (a
// busy or briefly missing named pipe) is tried again before it is given up,
// and what the agent sent meanwhile still arrives (src/main/wslBridge.ts
// TargetConn). No WSL needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const loadTs = require('./load-ts.cjs');

const { TargetConn } = loadTs('src/main/wslBridge.ts');

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

test('a failed connect is tried again, and held data is written once connected', async (t) => {
  const port = await freePort();
  let dials = 0;
  let srv = null;
  const got = [];
  const conn = await new Promise((resolve) => {
    const c = new TargetConn(() => {
      dials++;
      // The service comes up after the first failed connect.
      if (dials === 1) setImmediate(() => {
        srv = net.createServer((s) => s.on('data', (d) => { got.push(String(d)); s.end('answer'); })).listen(port, '127.0.0.1');
      });
      return net.connect(port, '127.0.0.1');
    }, {
      data: (d) => resolve({ c, d: String(d) }),
      close: () => {}
    }, [100, 100, 100]);
    c.write(Buffer.from('hello'));
  });
  t.after(() => srv && srv.close());
  assert.equal(conn.d, 'answer');
  assert.ok(dials >= 2, `dialled ${dials} times`);
  assert.deepEqual(got, ['hello']);
});

test('the connection is given up (closed, failed) once the retries are spent', async () => {
  const port = await freePort();
  let dials = 0;
  const seen = await new Promise((resolve) => {
    let failed = false;
    new TargetConn(() => { dials++; return net.connect(port, '127.0.0.1'); }, {
      data: () => {},
      failed: () => { failed = true; },
      close: () => resolve({ failed })
    }, [20, 20]);
  });
  assert.equal(dials, 3);
  assert.equal(seen.failed, true);
});

test('destroy() drops it quietly, also between retries', async () => {
  const port = await freePort();
  let closed = false;
  let dials = 0;
  const c = new TargetConn(() => { dials++; return net.connect(port, '127.0.0.1'); }, { data: () => {}, close: () => { closed = true; } }, [200, 200]);
  await new Promise((r) => setTimeout(r, 50));
  c.destroy();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(closed, false);
  assert.equal(dials, 1, 'no retry after destroy');
});
