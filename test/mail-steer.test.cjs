'use strict';

/**
 * Field bug: an agent in a 15-20 minute turn saw new inbox mail only at the end
 * of it (a backlog of 6-8), because the inbox nudge is typed only at idle. Mail
 * delivered mid-turn now rides the steer lane (additionalContext at the next
 * tool call): one coalesced note per agent, taken back at Stop.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { ControlRegistry } = loadTs('src/main/control.ts');
const { MailSteer, MAIL_STEER_KEY, TURN_STALE_MS, mailSteerText } = loadTs('src/main/mailSteer.ts');

const mail = (id, subject, from = 'god-1') => ({ id, from, act: 'request', subject, created_at: '2026-12-10T10:00:00.000Z' });

test('a keyed steer replaces its queued note in place; plain steers still queue', () => {
  const control = new ControlRegistry();
  control.steer('a', 'operator note');
  control.steer('a', 'mail v1', 'k');
  control.steer('a', 'mail v2', 'k');
  assert.equal(control.snapshot('a').pendingSteers, 2);
  assert.equal(control.hasSteer('a', 'k'), true);
  assert.equal(control.takeSteer('a'), 'operator note');
  assert.equal(control.takeSteer('a'), 'mail v2');
  assert.equal(control.hasSteer('a', 'k'), false);
  control.steer('a', 'again', 'k');
  control.dropSteer('a', 'k');
  assert.equal(control.takeSteer('a'), undefined);
});

test('mail for a mid-turn agent becomes one note listing every new message, oldest first', () => {
  const control = new ControlRegistry();
  const steer = new MailSteer(control);
  steer.noteHook('w1', 'UserPromptSubmit');
  steer.noteHook('w1', 'PostToolUse');
  steer.onDelivered(mail('m-2', 'cancel X'), ['w1']);
  steer.onDelivered(mail('m-1', 'do X'), ['w1']);
  assert.equal(control.snapshot('w1').pendingSteers, 1, 'coalesced, not queued behind each other');
  const text = control.takeSteer('w1');
  assert.ok(text.indexOf('"do X"') < text.indexOf('"cancel X"'), 'oldest first');
  assert.match(text, /Check it before continuing if it may change what you are doing/);
  assert.match(text, /NEVER undoes work that is already finished or approved/);

  // Delivered: the next mail starts a fresh note instead of repeating the old.
  steer.onDelivered(mail('m-3', 'new priority'), ['w1']);
  const next = control.takeSteer('w1');
  assert.match(next, /"new priority"/);
  assert.doesNotMatch(next, /"do X"/);
});

test('idle agents, hookless agents and the sender get no note', () => {
  const control = new ControlRegistry();
  const steer = new MailSteer(control);
  steer.noteHook('w1', 'PreToolUse');
  steer.noteHook('w1', 'Stop');
  steer.onDelivered(mail('m-1', 'x'), ['w1', 'never-hooked']);
  steer.noteHook('god-1', 'PreToolUse');
  steer.onDelivered(mail('m-2', 'self', 'god-1'), ['god-1']);
  assert.equal(control.snapshot('w1').pendingSteers, 0);
  assert.equal(control.snapshot('never-hooked').pendingSteers, 0);
  assert.equal(control.snapshot('god-1').pendingSteers, 0);
});

test('a note not yet delivered at Stop is taken back (the idle nudge covers it)', () => {
  const control = new ControlRegistry();
  const steer = new MailSteer(control);
  steer.noteHook('w1', 'PostToolUse');
  control.steer('w1', 'operator note');
  steer.onDelivered(mail('m-1', 'x'), ['w1']);
  steer.noteHook('w1', 'Stop');
  assert.equal(control.hasSteer('w1', MAIL_STEER_KEY), false);
  assert.equal(control.takeSteer('w1'), 'operator note', 'other notes stay');
});

test('a superseding message replaces the one it names in a pending note', () => {
  const control = new ControlRegistry();
  const steer = new MailSteer(control);
  steer.noteHook('w1', 'PostToolUse');
  steer.onDelivered({ ...mail('m-1', 'do X'), agent_id_hint: 'order-1' }, ['w1']);
  steer.onDelivered(mail('m-0', 'other', 'pam-1'), ['w1']);
  steer.onDelivered({ ...mail('m-2', 'cancel X'), supersedes: 'order-1' }, ['w1']);
  const text = control.takeSteer('w1');
  assert.doesNotMatch(text, /"do X"/);
  assert.match(text, /"other"/);
  assert.match(text, /"cancel X" · [^;]*supersedes order-1/);
});

test('a compaction mid-turn keeps the note; an interrupted turn goes stale', () => {
  let now = 1_000_000;
  const control = new ControlRegistry();
  const steer = new MailSteer(control, () => now);
  steer.noteHook('w1', 'PostToolUse');
  steer.onDelivered(mail('m-1', 'x'), ['w1']);
  steer.noteHook('w1', 'SessionStart', 'compact');
  assert.equal(control.hasSteer('w1', MAIL_STEER_KEY), true, 'compaction is not the end of the turn');
  assert.equal(steer.isMidTurn('w1'), true);
  steer.noteHook('w1', 'SessionStart', 'startup');
  assert.equal(steer.isMidTurn('w1'), false);

  // Esc interrupts a turn without a Stop: after the window, no longer mid-turn.
  steer.noteHook('w2', 'PreToolUse');
  now += TURN_STALE_MS - 1;
  assert.equal(steer.isMidTurn('w2'), true);
  now += 2;
  assert.equal(steer.isMidTurn('w2'), false);
  steer.onDelivered(mail('m-2', 'y'), ['w2']);
  assert.equal(control.snapshot('w2').pendingSteers, 0);
});

test('the note text is one line and caps the list', () => {
  const many = Array.from({ length: 13 }, (_, i) => mail(`m-${String(i).padStart(2, '0')}`, `s${i}`));
  const text = mailSteerText(many);
  assert.doesNotMatch(text, /\n/);
  assert.match(text, /10\) m-09/);
  assert.match(text, /\+3 more/);
});
