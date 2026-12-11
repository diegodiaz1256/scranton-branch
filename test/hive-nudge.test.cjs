'use strict';

/**
 * Regression for the repeated empty-inbox wake.
 *
 * The inbox nudge is QUEUED the moment fresh mail is seen and TYPED only once the
 * agent is idle and off cooldown, and it persists across a renderer reload. Mail
 * arriving while an agent is mid-turn therefore queues one nudge per 4s poll,
 * the agent drains its whole inbox on the first one, and every nudge behind it
 * lands on a directory the agent has already emptied — a delivery slot and a
 * model round-trip each, to be told there is nothing new. Three agents reported
 * it; one checked immediately and again at +2s and never found a file.
 *
 * The queue already holds exactly this invariant for `/compact`, for exactly this
 * reason ("idempotent in the worst way"). The nudge is the second command with
 * that property. These tests pin the predicate the invariant depends on, in the
 * spirit of the isCompactionCommand tests in provider-automation.test.cjs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { inboxNudgeText, isInboxNudge } = loadTs('src/shared/hiveNudge.ts');

// — the queue's one-pending-nudge invariant depends entirely on this predicate —

test('every nudge the app builds is recognised as one, whatever ids it carries', () => {
  for (const ids of [[], ['a'], ['2026-08-19T18-01-00-000Z-ryan-notify-race', 'b-2']]) {
    assert.equal(isInboxNudge(inboxNudgeText(ids)), true, JSON.stringify(ids));
  }
});

test('two nudges with different ids both match, so the duplicate is dropped', () => {
  // The real queued shape: a second poll names different mail. Matching the whole
  // string instead of the fixed head would never dedupe, which is the bug.
  const first = inboxNudgeText(['msg-1']);
  const second = inboxNudgeText(['msg-2', 'msg-3']);
  assert.notEqual(first, second);
  assert.equal([first].some((t) => isInboxNudge(t)) && isInboxNudge(second), true);
});

test('prose that merely mentions the inbox is NOT a nudge', () => {
  // The queue carries operator instructions too; dropping one as a duplicate
  // nudge would silently lose real work.
  assert.equal(isInboxNudge('Please check whether you have new hive inbox message(s)'), false);
  assert.equal(isInboxNudge('summarise your inbox'), false);
  assert.equal(isInboxNudge(''), false);
});

// — the payload —

test('the nudge names the messages that prompted it', () => {
  const text = inboxNudgeText(['2026-08-19T17-10-00-000Z-broadcast-retro-rule']);
  assert.match(text, /2026-08-19T17-10-00-000Z-broadcast-retro-rule/);
});

test('the nudge keeps the pending inbox authoritative, not the id list', () => {
  // A nudge suppressed by the one-pending rule leaves its ids unnamed, so an
  // agent that stopped at the list would miss that mail entirely.
  const text = inboxNudgeText(['msg-1']);
  assert.match(text, /authoritative/);
  assert.match(text, /inbox\/\.done\//);
});

test('a nudge with no ids is still a well-formed nudge', () => {
  const text = inboxNudgeText([]);
  assert.equal(isInboxNudge(text), true);
  assert.doesNotMatch(text, /at least:/);
  assert.doesNotMatch(text, /oldest first: /);
});

// — order and precedence (field bug: a cancel acted on after the work was done) —

const { INBOX_RULES } = loadTs('src/shared/hiveNudge.ts');

test('the nudge lists the mail oldest first with sender, act, subject and time', () => {
  const text = inboxNudgeText([
    { id: '2026-12-10T10-00-02-000Z-0000-aaaaaa', from: 'god-1', act: 'request', subject: 'cancel X', created_at: '2026-12-10T10:00:02.000Z' },
    { id: '2026-12-10T10-00-01-000Z-0000-bbbbbb', from: 'god-1', act: 'request', subject: 'do X', created_at: '2026-12-10T10:00:01.000Z' }
  ]);
  assert.equal(isInboxNudge(text), true);
  const doAt = text.indexOf('"do X"');
  const cancelAt = text.indexOf('"cancel X"');
  assert.ok(doAt > 0 && cancelAt > doAt, 'the earlier message is listed first');
  assert.match(text, /oldest first: 1\) 2026-12-10T10-00-01-000Z-0000-bbbbbb · from god-1 · request · "do X" · 2026-12-10T10:00:01\.000Z; 2\) /);
});

test('the nudge carries the precedence rules and stays on one line', () => {
  const text = inboxNudgeText([{ id: 'a', subject: 'multi\nline "quoted"' }]);
  assert.ok(text.includes(INBOX_RULES));
  assert.match(INBOX_RULES, /oldest first/);
  assert.match(INBOX_RULES, /later message from the same sender or thread that contradicts an earlier one wins/);
  assert.match(INBOX_RULES, /NEVER undoes work that is already finished or approved/);
  assert.match(INBOX_RULES, /`ls`/);
  assert.doesNotMatch(text, /\n/);
  assert.match(text, /"multi line 'quoted'"/);
});

// Another agent writes the subject, and the nudge is typed into a terminal: an
// ESC[201~ would end the bracketed paste and Ctrl-C would kill the recipient's CLI.
test('control characters in mail fields never reach the typed nudge', () => {
  const { pastePayload } = loadTs('src/shared/ptySubmit.ts');
  const text = inboxNudgeText([{
    id: 'm-1\u001b[201~', from: 'god-1\u0003', act: 'request\u0015/clear',
    subject: 'hi\u001b[201~\u0003\u0003\u0015/exit‮⁦x\u007f\u009b', created_at: '2026\u0007'
  }]);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/);
  assert.match(text, /"hi\[201~\/exitx"/);
  const typed = pastePayload(text, 'claude');
  assert.equal(typed.split('\u001b[201~').length, 2, 'exactly one paste end: ours');
  assert.ok(!typed.includes('\u0003'));
});

test('a long inbox is capped and the rest pointed at', () => {
  const ids = Array.from({ length: 15 }, (_, i) => `m-${String(i).padStart(2, '0')}`);
  const text = inboxNudgeText(ids);
  assert.match(text, /12\) m-11/);
  assert.doesNotMatch(text, /m-12/);
  assert.match(text, /\+3 more in the folder/);
});

test('the agent-facing protocol carries the same rules', () => {
  const { PROTOCOL_DOCS } = loadTs('src/main/protocolDocs.ts');
  const messages = PROTOCOL_DOCS.find((d) => d.file === 'messages.md');
  assert.ok(messages.body.includes(INBOX_RULES));
  assert.match(messages.body, /"supersedes"/);
});
