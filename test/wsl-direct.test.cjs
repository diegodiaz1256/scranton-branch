'use strict';
// System tools inside a WSL distro run without the login shell and nvm
// (src/main/wsl.ts wslDirectArgs), which cost ~100 ms of every call the hive
// makes on the main process (links, the distro's home).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { wslDirectArgs } = loadTs('src/main/wsl.ts');

test('a system tool runs straight through --exec, no bash -lc', () => {
  const args = wslDirectArgs('Ubuntu', 'ln', ['-s', '--', '/a b', '/c']);
  assert.deepEqual(args, ['-d', 'Ubuntu', '--cd', '/', '--exec', 'ln', '-s', '--', '/a b', '/c']);
  assert.ok(!args.includes('-lc'));
  assert.equal(wslDirectArgs('Ubuntu', 'sh', ['-c', 'x'], '/home/u')[3], '/home/u');
});
