'use strict';

/**
 * The list of files kept out of an agent's mempalace/git index used to exist
 * TWICE: `src/main/hive.ts` wrote it when an agent spawned, `src/main/memory.ts`
 * wrote it on every mine cycle (the only path that reaches agents that are not
 * running). Two copies drift silently: adding a line to one alone has no
 * visible symptom until a repo bloats again (PR #128: 7.5GB of .git from
 * versioned Codex transcripts). Both now import the one list and writer in
 * `src/main/mineIgnore.ts`. Pin that: one definition, both callers use it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const DEF = /const MINE_IGNORE_LINES\b/;

test('MINE_IGNORE_LINES has one definition, shared by hive.ts and memory.ts', () => {
  assert.match(src('src/main/mineIgnore.ts'), DEF, 'the list lives in mineIgnore.ts');
  for (const rel of ['src/main/hive.ts', 'src/main/memory.ts']) {
    const s = src(rel);
    assert.doesNotMatch(s, DEF, `${rel} must not keep its own copy of the list`);
    assert.match(s, /import \{[^}]*\bensureMineIgnore\b[^}]*\} from '\.\/mineIgnore'/, `${rel} uses the shared writer`);
  }
});

test('Codex homes stay out of the index', () => {
  const m = src('src/main/mineIgnore.ts').match(/const MINE_IGNORE_LINES[^=]*= (\[[^\]]*\]);/);
  assert.ok(m, 'MINE_IGNORE_LINES literal not found in mineIgnore.ts');
  const lines = JSON.parse(m[1].replace(/'/g, '"'));
  assert.ok(lines.includes('.codex/'), 'Codex homes must stay out of the index');
});
