'use strict';
// Memory status is polled every few seconds. On a WSL floor, finding mempalace
// is a wsl.exe call: only the first look may block; later polls get the last
// answer at once and a stale one is looked up again in the background
// (src/main/memory.ts wslBin).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const loadTs = require('./load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => os.tmpdir() } } };
const { MemoryManager } = loadTs('src/main/memory.ts');

function manager() {
  const m = new MemoryManager(() => null, () => ({ enabled: false, model: 'minilm' }));
  const calls = { sync: 0, async: 0 };
  let answer = '';
  m.wslProbe = () => { calls.sync++; return answer; };
  m.wslProbeAsync = async () => { calls.async++; return answer; };
  return { m, calls, set: (a) => { answer = a; } };
}

test('a missing mempalace is not looked for with a blocking wsl.exe on every poll', async () => {
  const { m, calls, set } = manager();
  assert.equal(m.wslBin('Ubuntu'), null);
  assert.equal(calls.sync, 1);
  // Polls within the window: no call at all.
  for (let i = 0; i < 5; i++) assert.equal(m.wslBin('Ubuntu'), null);
  assert.equal(calls.sync + calls.async, 1);
  // Stale: answered from the cache at once, looked up in the background.
  m.wslBinCache.at -= 31_000;
  set('/home/u/.local/bin/mempalace');
  assert.equal(m.wslBin('Ubuntu'), null);
  assert.equal(m.wslBin('Ubuntu'), null, 'one lookup at a time');
  assert.equal(calls.sync, 1, 'never blocking again');
  assert.equal(calls.async, 1);
  await m.wslBinRefresh;
  assert.equal(m.wslBin('Ubuntu'), '/home/u/.local/bin/mempalace');
});

test('after an install the next look asks again at once', () => {
  const { m, calls, set } = manager();
  m.wslBin('Ubuntu');
  set('/usr/bin/mempalace');
  m.resetBinCache();
  assert.equal(m.wslBin('Ubuntu'), '/usr/bin/mempalace');
  assert.equal(calls.sync, 2);
});
