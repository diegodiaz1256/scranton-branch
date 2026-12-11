'use strict';

/**
 * Field bug: mail to an archived id answered `[no one is there to answer —
 * "<id>" is archived]` with no word of who replaced it. Routing looked only for
 * a single live agent with the same display name and ignored the successor the
 * registry had recorded (`supersededBy`), so a re-hire under another name, or a
 * floor with two namesakes, lost the mail. Now the recorded chain is followed to
 * a live agent first, and a notice names the successor even when it is gone too.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { successorOf } = loadTs('src/main/namesakes.ts');

test('successorOf follows supersededBy to a live agent before looking at names', () => {
  const agents = {
    old1: { name: 'Jim', archived: true, supersededBy: 'old2' },
    old2: { name: 'Jim v2', archived: true, supersededBy: 'live' },
    live: { name: 'James - Jira' },
    other: { name: 'Jim' }
  };
  assert.deepEqual(successorOf(agents, 'old1'), { live: 'live', replacedBy: 'live' });
  assert.deepEqual(successorOf({ a: { name: 'X', archived: true } }, 'a'), {});
  assert.deepEqual(
    successorOf({ a: { name: 'X', archived: true, supersededBy: 'b' }, b: { name: 'Y', archived: true, supersededBy: 'a' } }, 'a'),
    { replacedBy: 'b' },
    'a cycle ends; the last named successor is still reported'
  );
});

async function floor(t, edit) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-superseded-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'pam-1', name: 'Pam', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'jim-old', name: 'Jim', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'jim-mid', name: 'Jim (second)', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'jim-new', name: 'James - Jira Manager', provider: 'claude', cwd: home });
  hive.setArchived('jim-old', true);
  hive.setArchived('jim-mid', true);
  const regPath = path.join(home, 'hive', 'registry.json');
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  edit(reg.agents);
  fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf8');
  // The registry is cached and re-checked with a stat every 300 ms.
  await new Promise((r) => setTimeout(r, 400));
  return hive;
}

test('mail to an archived id goes to the recorded successor, under another name', async (t) => {
  const hive = await floor(t, (a) => { a['jim-old'].supersededBy = 'jim-mid'; a['jim-mid'].supersededBy = 'jim-new'; });
  hive.send({ to: 'jim-old', act: 'request', subject: 'close the sprint' }, 'pam-1');
  assert.equal(hive.inbox('jim-old').length, 0);
  assert.deepEqual(hive.inbox('jim-new').map((m) => m.subject), ['close the sprint']);
  const [notice] = hive.inbox('pam-1');
  assert.match(notice.subject, /"jim-old" is archived — delivered to "jim-new"/);
});

test('with no live successor the notice still says who replaced it', async (t) => {
  const hive = await floor(t, (a) => { a['jim-old'].supersededBy = 'jim-mid'; });
  hive.send({ to: 'jim-old', act: 'inform', subject: 'fyi' }, 'pam-1');
  assert.equal(hive.inbox('jim-old').length, 1, 'filed as before');
  const [notice] = hive.inbox('pam-1');
  assert.match(notice.subject, /is archived, replaced by "jim-mid" \(archived too\)\]/);
  assert.match(notice.body, /It was replaced by "jim-mid"/);
});
