'use strict';

// A Spawn click after a start that only timed out used to mint a new agent id
// (Date.now()), so the same hire ended up as two agents. One id per hire under
// review makes the retry collide with the first start instead.

const assert = require('node:assert/strict');
const test = require('node:test');

const loadTs = require('./load-ts.cjs');
const { hireAgentId, hireIdMemo } = loadTs('src/shared/hire.ts');

test('hireAgentId slugs the name and appends a base-36 time', () => {
  assert.equal(hireAgentId('Dwight K. Schrute', 36 * 36), 'dwight-k-schrute-100');
});

test('the same review gets the same id on every click', () => {
  let t = 1000;
  const idFor = hireIdMemo((n) => hireAgentId(n, t++));
  const review = { name: 'Dwight' };
  const first = idFor(review, 'Dwight');
  assert.equal(idFor(review, 'Dwight'), first);
  // Even if the name was edited between clicks: the first start may still be running.
  assert.equal(idFor(review, 'Dwight S'), first);
});

test('a new review (or the next hire in a batch) gets a new id', () => {
  let t = 1000;
  const idFor = hireIdMemo((n) => hireAgentId(n, t++));
  const a = idFor('token-a', 'Dwight');
  const b = idFor('token-b', 'Dwight');
  assert.notEqual(a, b);
});
