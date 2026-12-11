'use strict';

// A start that outlives the 90 s spawn watchdog keeps running in main. It must
// land on the floor exactly once, with the card its caller built, and a hire
// under review must not be offered again (that was the field double-hire).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const loadTs = require('./load-ts.cjs');
const { adoptedAgent, stagePendingSpawn, takePendingSpawnEntry, isPendingSpawn } = loadTs('src/renderer/src/store/pendingSpawns.ts');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const kept = {
  id: 'dwight-abc', name: 'Dwight', character: 'dwight', accent: 'mint', description: 'sales',
  project: 'repo', tmuxTarget: '', cwd: '/repo', goal: 'sell paper', status: 'idle', action: 'archived',
  progress: 0, ptyId: 'pty-dwight-abc', command: 'claude --model opus', provider: 'claude', model: 'opus',
  worktreePath: '/home/wt/dwight', archived: true
};

test('an adopted start keeps the caller\'s card; only where it runs comes from main', () => {
  const a = adoptedAgent(kept, { cwd: '/home/wt/dwight', ptyId: 'pty-dwight-abc' }, 42);
  for (const k of ['name', 'character', 'accent', 'goal', 'model', 'command', 'worktreePath', 'description']) {
    assert.equal(a[k], kept[k], k);
  }
  assert.equal(a.cwd, '/home/wt/dwight');
  assert.equal(a.archived, false);
  assert.equal(a.action, 'starting up');
  assert.equal(a.recentTextTs, 42);
});

test('the orchestrator flag survives adoption', () => {
  const a = adoptedAgent({ ...kept, id: 'god', isGod: false }, { cwd: '/home', isGod: true });
  assert.equal(a.isGod, true);
});

test('a staged card is taken once, with whether its token cap must be undone', () => {
  stagePendingSpawn(kept, { undoTokenCap: true });
  assert.equal(isPendingSpawn(kept.id), true);
  const e = takePendingSpawnEntry(kept.id);
  assert.equal(e.agent, kept);
  assert.equal(e.undoTokenCap, true);
  assert.equal(takePendingSpawnEntry(kept.id), undefined);
});

test('main sends a late card or failure only to a caller that opted in', () => {
  const src = read('src/main/index.ts');
  assert.match(src, /const adoptLate = opts\.adoptLate === true;/);
  assert.match(src, /if \(!adoptLate \|\| !opts\.hive\) return;/);
  assert.match(src, /if \(adoptLate && opts\.hive\) \{\s*try \{ wc\?\.send\('hive:spawnLateFailed'/);
  // The watchdog is armed when the start gets its turn, not when it is queued.
  assert.match(src, /spawnTurn\(\(\) => \{ armWatchdog\(\); return spawnAgentCore\(opts, owner\); \}\)/);
});

test('every caller that keeps a card opts in and stages it', () => {
  for (const f of ['src/renderer/src/components/AddAgentModal.tsx', 'src/renderer/src/hooks/useRestoreTeam.ts', 'src/renderer/src/hooks/useHive.ts']) {
    const src = read(f);
    assert.match(src, /adoptLate: true/, f);
    assert.match(src, /stagePendingSpawn\(/, f);
  }
});

test('a pending hire under review is taken off the queue, so it is not offered again', () => {
  const src = read('src/renderer/src/components/AddAgentModal.tsx');
  const at = src.indexOf('if (spawnRes.pending) {');
  assert.ok(at > 0);
  const branch = src.slice(at, src.indexOf('return;', at) + 7);
  assert.match(branch, /if \(pendingHire\) advanceHireReview\(\);\s*return;$/);
});

test('a duplicate request is answered before anything touches the registry', () => {
  const src = read('src/main/index.ts');
  const dedupe = src.indexOf('if (spawnsInFlight.has(opts.id)) {');
  const revival = src.indexOf('const revival = tempId && temp ? tempRevival(');
  assert.ok(dedupe > 0 && revival > 0 && dedupe < revival);
});
