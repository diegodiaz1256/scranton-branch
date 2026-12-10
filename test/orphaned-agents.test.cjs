'use strict';

// An agent archived at boot because no terminal owned it, which the renderer
// roster never carded, used to be archived invisibly: not in Manager, not
// reopenable. orphanedAgentCards picks the ones to add to the archived list.

const assert = require('node:assert/strict');
const test = require('node:test');

const loadTs = require('./load-ts.cjs');
const { orphanedAgentCards } = loadTs('src/shared/orphanedAgents.ts');

const reg = {
  'dwight-1': { name: 'Dwight', provider: 'claude', cwd: '/repo', role: 'sales', archived: true, cwdValid: true },
  'dwight-2': { name: 'Dwight', provider: 'codex', cwd: '/repo', archived: true },
  'known-1': { name: 'Jim', cwd: '/repo', archived: true },
  'temp-1': { name: 'Worker', cwd: '/repo', archived: true, temp: { reqId: 'r' } },
  'god': { name: 'Michael', cwd: '/repo', archived: true, isGod: true },
  'old': { name: 'Old', cwd: '/repo', archived: true, supersededBy: 'dwight-1' },
  'reopened': { name: 'Back', cwd: '/repo', archived: false },
  'nocwd': { name: 'Nowhere', cwd: '', archived: true },
  'badcwd': { name: 'Bad', cwd: 'relative', archived: true, cwdValid: false }
};

test('only orphans the roster never knew, still archived and reopenable, become cards', () => {
  const ids = Object.keys(reg).concat(['missing']);
  const cards = orphanedAgentCards(reg, ids, new Set(['known-1']));
  assert.deepEqual(cards, [
    { id: 'dwight-1', name: 'Dwight', provider: 'claude', cwd: '/repo', role: 'sales' },
    { id: 'dwight-2', name: 'Dwight', provider: 'codex', cwd: '/repo' }
  ]);
});

test('an agent not archived at this boot is never surfaced', () => {
  assert.deepEqual(orphanedAgentCards(reg, [], new Set()), []);
});

test('an orphan running in one of the app\'s worktrees is reopened in it', () => {
  const regWt = {
    a: { name: 'A', cwd: 'C:\\Users\\me\\hive\\worktrees\\a-1', archived: true },
    b: { name: 'B', cwd: 'C:\\code\\repo', archived: true }
  };
  const cards = orphanedAgentCards(regWt, ['a', 'b'], new Set(), 'C:/Users/me/hive/worktrees');
  assert.equal(cards[0].worktreePath, regWt.a.cwd);
  assert.equal(cards[1].worktreePath, undefined);
});
