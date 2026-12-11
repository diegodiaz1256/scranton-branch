'use strict';

/**
 * The inbox should hold only what is still open. Field reports: the roster's
 * `inbox N` stayed high because answered mail was never filed, and a "cancel X"
 * could not stop an X the recipient had not read yet.
 *  - A reply whose in_reply_to names a message in the sender's own inbox files
 *    that message under inbox/.done/.
 *  - `supersedes: <id>` files the sender's earlier message in the recipient's
 *    inbox when it is still unread (marked superseded_by), and only the
 *    sender's own message.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-inbox-filing-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Dwight', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'worker-2', name: 'Jim', provider: 'claude', cwd: home });
  const agentDir = (id) => path.join(home, 'hive', 'agents', id);
  let n = 0;
  const write = (id, msg) => {
    fs.writeFileSync(path.join(agentDir(id), 'outbox', `m${n++}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const done = (id) => fs.readdirSync(path.join(agentDir(id), 'inbox', '.done')).filter((f) => f.endsWith('.json'));
  return { hive, write, done, agentDir };
}

test('replying to a message files it out of the replier\'s inbox', async (t) => {
  const { hive, write, done } = await floor(t);
  const asked = hive.send({ to: 'worker-1', act: 'request', subject: 'run the tests' }, 'god-1');
  const other = hive.send({ to: 'worker-1', act: 'inform', subject: 'unrelated' }, 'god-1');
  assert.equal(hive.inboxBacklog('worker-1'), 2);

  write('worker-1', { to: 'god', act: 'done', subject: 'tests green', in_reply_to: asked.id });
  assert.deepEqual(hive.inbox('worker-1').map((m) => m.id), [other.id], 'only the answered one is filed');
  assert.deepEqual(done('worker-1'), [`${asked.id}.json`]);
  assert.equal(hive.inboxBacklog('worker-1'), 1);
  assert.ok(hive.logTail(50).some((e) => e.kind === 'inbox-filed-on-reply' && e.id === asked.id));
});

test('an agree, query or propose in reply leaves the request open', async (t) => {
  const { hive, write } = await floor(t);
  const asked = hive.send({ to: 'worker-1', act: 'request', subject: 'ship it' }, 'god-1');
  for (const act of ['agree', 'query', 'propose']) {
    write('worker-1', { to: 'god', act, subject: `re: ${act}`, in_reply_to: asked.id });
  }
  assert.deepEqual(hive.inbox('worker-1').map((m) => m.id), [asked.id], 'still pending: the work is not done');
  write('worker-1', { to: 'god', act: 'refuse', subject: 'cannot', in_reply_to: asked.id });
  assert.equal(hive.inbox('worker-1').length, 0, 'a refuse closes it');
});

test('an inform answering an inform files it; an inform answering a request does not', async (t) => {
  const { hive, write } = await floor(t);
  const fyi = hive.send({ to: 'worker-1', act: 'inform', subject: 'fyi' }, 'god-1');
  const asked = hive.send({ to: 'worker-1', act: 'request', subject: 'do it' }, 'god-1');
  write('worker-1', { to: 'god', act: 'inform', subject: 'noted', in_reply_to: fyi.id });
  write('worker-1', { to: 'god', act: 'inform', subject: 'progress', in_reply_to: asked.id });
  assert.deepEqual(hive.inbox('worker-1').map((m) => m.id), [asked.id]);
});

test('a reply that reached no one files nothing', async (t) => {
  const { hive, write } = await floor(t);
  const asked = hive.send({ to: 'worker-1', act: 'request', subject: 'do it' }, 'god-1');
  // An unknown recipient: dropped and bounced to god, not delivered.
  write('worker-1', { to: 'nobody-here', act: 'done', subject: 'done', in_reply_to: asked.id });
  assert.deepEqual(hive.inbox('worker-1').map((m) => m.id), [asked.id]);
});

test('supersedes files the sender\'s unread earlier message at the recipient', async (t) => {
  const { hive, write, done, agentDir } = await floor(t);
  write('god-1', { id: 'order-1', to: 'worker-1', act: 'request', subject: 'do X' });
  const [order] = hive.inbox('worker-1');
  // The sender names its earlier message by its own label; the router resolves it.
  write('god-1', { to: 'worker-1', act: 'request', subject: 'cancel X', supersedes: 'order-1' });
  const inbox = hive.inbox('worker-1');
  assert.deepEqual(inbox.map((m) => m.subject), ['cancel X']);
  assert.equal(inbox[0].supersedes, order.id);
  assert.deepEqual(done('worker-1'), [`${order.id}.json`]);
  const filed = JSON.parse(fs.readFileSync(path.join(agentDir('worker-1'), 'inbox', '.done', `${order.id}.json`), 'utf8'));
  assert.equal(filed.superseded_by, inbox[0].id);
  assert.equal(filed.subject, 'do X');
});

test('supersedes by the sender\'s own label still works after a restart', async (t) => {
  const { hive, write, done } = await floor(t);
  write('god-1', { id: 'order-7', to: 'worker-1', act: 'request', subject: 'do X' });
  const [order] = hive.inbox('worker-1');
  // A new manager has no in-memory label map: the label is found by agent_id_hint.
  const restarted = new HiveManager(() => path.dirname(hive.root()));
  fs.writeFileSync(path.join(restarted.root(), 'agents', 'god-1', 'outbox', 'late.json'),
    JSON.stringify({ to: 'worker-1', act: 'request', subject: 'cancel X', supersedes: 'order-7' }), 'utf8');
  restarted.routeOnce();
  assert.deepEqual(restarted.inbox('worker-1').map((m) => m.subject), ['cancel X']);
  assert.deepEqual(done('worker-1'), [`${order.id}.json`]);
});

test('a supersedes naming nothing pending is logged, not silent', async (t) => {
  const { hive, write } = await floor(t);
  write('god-1', { to: 'worker-1', act: 'inform', subject: 'oops', supersedes: 'never-sent' });
  assert.ok(hive.logTail(50).some((e) => e.kind === 'superseded-not-pending' && e.ref === 'never-sent'));
});

test('supersedes never files another sender\'s mail', async (t) => {
  const { hive, write } = await floor(t);
  const fromJim = hive.send({ to: 'worker-1', act: 'request', subject: 'jim asks' }, 'worker-2');
  write('god-1', { to: 'worker-1', act: 'inform', subject: 'try to cancel jim', supersedes: fromJim.id });
  assert.deepEqual(hive.inbox('worker-1').map((m) => m.subject).sort(), ['jim asks', 'try to cancel jim']);
});
