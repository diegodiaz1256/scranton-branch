'use strict';

// A hire manifest whose avatar or color is wrong (too long, unknown) used to be
// rejected whole ("\"character\" exceeds 24 chars"), so the orchestrator rewrote
// it and the human ended up confirming twice. Cosmetic fields are now dropped
// with a warning and the hire goes through.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const loadTs = require('./load-ts.cjs');
const { validateHireManifest, HIRE_CHARACTERS, HIRE_ACCENTS, HIRE_LIMITS } = loadTs('src/shared/hire.ts');
const { PROTOCOL_DOCS } = loadTs('src/main/protocolDocs.ts');

const base = { spec: 'munder-difflin/hire@1', name: 'Dwight Schrute' };

test('an over-long character is dropped with a warning, not a rejection', () => {
  const r = validateHireManifest({ ...base, character: 'Assistant to the regional manager' });
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(r.manifest.character, undefined);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /character/);
  assert.match(r.warnings[0], /dwight/);
});

test('an unknown accent or a non-string character is dropped with a warning', () => {
  const r = validateHireManifest({ ...base, accent: 'maroon', character: 42 });
  assert.equal(r.ok, true);
  assert.equal(r.manifest.accent, undefined);
  assert.equal(r.manifest.character, undefined);
  assert.equal(r.warnings.length, 2);
});

test('a valid character and accent are kept, lower-cased, with no warning', () => {
  const r = validateHireManifest({ ...base, character: ' Dwight ', accent: 'MINT' });
  assert.equal(r.ok, true);
  assert.equal(r.manifest.character, 'dwight');
  assert.equal(r.manifest.accent, 'mint');
  assert.equal(r.warnings, undefined);
});

test('a real limit still rejects', () => {
  const r = validateHireManifest({ ...base, name: 'n'.repeat(HIRE_LIMITS.name + 1) });
  assert.equal(r.ok, false);
});

test('HIRE_CHARACTERS mirrors the office cast', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/scene/office/cast.ts'), 'utf8');
  const cast = [...src.matchAll(/\{\s*name:\s*'([a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...HIRE_CHARACTERS], cast);
});

test('the hire doc lists the limits and every valid character and accent', () => {
  const doc = PROTOCOL_DOCS.find((d) => d.file === 'hire.md');
  assert.ok(doc);
  for (const c of HIRE_CHARACTERS) assert.match(doc.body, new RegExp(`\\b${c}\\b`));
  for (const a of HIRE_ACCENTS) assert.match(doc.body, new RegExp(`\\b${a}\\b`));
  assert.match(doc.body, new RegExp(`\`name\` ${HIRE_LIMITS.name}`));
  assert.match(doc.body, new RegExp(`\`description\` ${HIRE_LIMITS.description}`));
  assert.match(doc.body, new RegExp(`\`goal\` ${HIRE_LIMITS.goal}`));
});
