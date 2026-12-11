'use strict';

/**
 * Field bug: a "cancel X" sent after "do X" was acted on after X was done.
 * The router read each outbox in file-system order and minted ids as
 * `<ms stamp>-<random hex>`, so two messages routed in the same millisecond
 * sorted in either order in the recipient's inbox. Now outbox files are routed
 * oldest first (mtime, then name) and ids carry a per-process sequence, so an
 * inbox listed by name is in send order.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager, nextMessageId, sendOrder } = loadTs('src/main/hive.ts');

test('ids minted in the same millisecond sort in minting order', () => {
  const ms = Date.parse('2026-12-10T10:00:00.000Z');
  const ids = Array.from({ length: 40 }, () => nextMessageId(ms));
  assert.deepEqual([...ids].sort(), ids);
  assert.equal(new Set(ids).size, ids.length);
});

test('ids never sort backwards when the clock does', () => {
  const a = nextMessageId(Date.parse('2026-12-10T10:00:05.000Z'));
  const b = nextMessageId(Date.parse('2026-12-10T10:00:01.000Z'));
  assert.ok(a < b, `${a} < ${b}`);
});

test('outbox files are taken oldest first, then by name', () => {
  const order = sendOrder([
    { name: 'z.json', mtimeMs: 1 },
    { name: 'b.json', mtimeMs: 3 },
    { name: 'a.json', mtimeMs: 3 },
    { name: 'c.json', mtimeMs: 2 }
  ]).map((f) => f.name);
  assert.deepEqual(order, ['z.json', 'c.json', 'a.json', 'b.json']);
});

test('a cancel written after the order reaches the inbox after it, whatever the names', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-msg-order-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Dwight', provider: 'claude', cwd: home });
  const outbox = path.join(home, 'hive', 'agents', 'god-1', 'outbox');
  // Names sort the wrong way round; only the write times tell the order.
  const write = (file, subject, at) => {
    const p = path.join(outbox, file);
    fs.writeFileSync(p, JSON.stringify({ to: 'worker-1', act: 'request', subject }), 'utf8');
    fs.utimesSync(p, at, at);
  };
  write('zz-do.json', 'do X', new Date('2026-12-10T10:00:00Z'));
  write('aa-cancel.json', 'cancel X', new Date('2026-12-10T10:00:01Z'));
  write('mm-more.json', 'then Y', new Date('2026-12-10T10:00:02Z'));
  assert.equal(hive.routeOnce(), 3);
  const inbox = hive.inbox('worker-1');
  assert.deepEqual(inbox.map((m) => m.subject), ['do X', 'cancel X', 'then Y'], 'inbox in name order is send order');
  const files = fs.readdirSync(path.join(home, 'hive', 'agents', 'worker-1', 'inbox')).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(files, inbox.map((m) => `${m.id}.json`));
});
