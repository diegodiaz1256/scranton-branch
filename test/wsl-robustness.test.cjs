'use strict';
// WSL offices under real conditions (src/main/wsl.ts): folders with spaces,
// several distros, noisy shell profiles, localized wsl.exe errors, and a
// wsl.exe that does not answer in time.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const wsl = loadTs('src/main/wsl.ts');

test('a quoted UNC path with spaces is translated whole', () => {
  const { linuxizeText } = wsl;
  assert.equal(
    linuxizeText('node "\\\\wsl.localhost\\Ubuntu\\home\\u\\My Office\\.hive\\x.cjs" run', 'Ubuntu'),
    'node "/home/u/My Office/.hive/x.cjs" run'
  );
  assert.equal(linuxizeText("cd '\\\\wsl$\\Ubuntu\\home\\u\\My Office'", 'Ubuntu'), "cd '/home/u/My Office'");
  assert.equal(linuxizeText('"\\\\wsl.localhost\\Ubuntu"', 'Ubuntu'), '"/"');
  // unquoted still ends at the first space
  assert.equal(linuxizeText('at \\\\wsl.localhost\\Ubuntu\\home\\u\\a b', 'Ubuntu'), 'at /home/u/a b');
});

test('a distro name is not a prefix of another distro', () => {
  const { linuxizeText } = wsl;
  assert.equal(linuxizeText('cd \\\\wsl.localhost\\Ubuntu-22.04\\home\\u', 'Ubuntu'), 'cd \\\\wsl.localhost\\Ubuntu-22.04\\home\\u');
  assert.equal(linuxizeText('"\\\\wsl.localhost\\Ubuntu-22.04\\home\\u x"', 'Ubuntu'), '"\\\\wsl.localhost\\Ubuntu-22.04\\home\\u x"');
  assert.equal(linuxizeText('cd \\\\wsl.localhost\\Ubuntu-22.04\\home\\u', 'Ubuntu-22.04'), 'cd /home/u');
  assert.equal(linuxizeText('root \\\\wsl.localhost\\Ubuntu', 'Ubuntu'), 'root /');
  assert.equal(linuxizeText('x \\\\wsl.localhost\\Ubuntu_2\\a', 'Ubuntu'), 'x \\\\wsl.localhost\\Ubuntu_2\\a');
  assert.equal(linuxizeText('x \\\\wsl.localhost\\Ubuntu.old\\a', 'Ubuntu'), 'x \\\\wsl.localhost\\Ubuntu.old\\a');
});

test('a distro root followed by punctuation is still translated', () => {
  const { linuxizeText } = wsl;
  assert.equal(linuxizeText('(\\\\wsl.localhost\\Ubuntu).', 'Ubuntu'), '(/).');
  assert.equal(linuxizeText('at \\\\wsl.localhost\\Ubuntu.', 'Ubuntu'), 'at /.');
  assert.equal(linuxizeText('at \\\\wsl.localhost\\Ubuntu, then', 'Ubuntu'), 'at /, then');
  assert.equal(linuxizeText('roots: \\\\wsl$\\Ubuntu; \\\\wsl$\\Ubuntu:', 'Ubuntu'), 'roots: /; /:');
  assert.equal(linuxizeText('at \\\\wsl.localhost\\Ubuntu-22.04.', 'Ubuntu-22.04'), 'at /.');
});

test('an env value that is one UNC or drive path keeps its spaces', () => {
  const { linuxizeEnvValue } = wsl;
  assert.equal(linuxizeEnvValue('\\\\wsl.localhost\\Ubuntu\\home\\u\\My Office\\.hive', 'Ubuntu'), '/home/u/My Office/.hive');
  assert.equal(linuxizeEnvValue('C:\\Program Files\\SB\\kg.cjs', 'Ubuntu'), '/mnt/c/Program Files/SB/kg.cjs');
  assert.equal(linuxizeEnvValue('\\\\wsl.localhost\\Debian\\x y', 'Ubuntu'), '\\\\wsl.localhost\\Debian\\x y', 'other distro untouched');
  assert.equal(linuxizeEnvValue('--flag \\\\wsl.localhost\\Ubuntu\\a', 'Ubuntu'), '--flag /a');
});

test('typed text with a UNC path is translated, plain typing is not', () => {
  const { hasWindowsPath } = wsl;
  assert.equal(hasWindowsPath('\\\\wsl.localhost\\Ubuntu\\x'), true);
  assert.equal(hasWindowsPath('see //wsl$/Ubuntu/x'), true);
  assert.equal(hasWindowsPath('C:\\x'), true);
  assert.equal(hasWindowsPath('a'), false);
  assert.equal(hasWindowsPath('hello world'), false);
});

test('wsl.exe stderr in UTF-16LE (localized) decodes to readable text', () => {
  const { decodeWslOutput, describeWslError } = wsl;
  const es = 'No hay ninguna distribución con el nombre proporcionado.\r\nCódigo de error: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n';
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(es, 'utf16le')]);
  assert.equal(decodeWslOutput(utf16), es);
  assert.equal(decodeWslOutput(Buffer.from(es, 'utf16le')), es, 'no BOM: told apart by its NUL high bytes');
  assert.equal(decodeWslOutput(Buffer.from('bash: claude: orden no encontrada\n', 'utf8')), 'bash: claude: orden no encontrada\n');
  assert.equal(decodeWslOutput('already text'), 'already text');
  assert.equal(decodeWslOutput(undefined), '');
  // an Error carrying that stderr: the distro-not-found pattern matches
  const err = Object.assign(new Error('Command failed: wsl.exe -d Foo'), { stderr: utf16 });
  assert.match(describeWslError(err, 'Foo'), /was not found/);
  const unknown = Object.assign(new Error('Command failed'), { code: 1, stderr: Buffer.from('Algo falló en la distribución\r\n', 'utf16le') });
  assert.match(describeWslError(unknown), /Algo falló en la distribución/);
});

test('the distro home survives a ~/.profile that prints', () => {
  const { parseHomeOutput } = wsl;
  assert.equal(parseHomeOutput('/home/u'), '/home/u');
  assert.equal(parseHomeOutput('\n/home/u\n'), '/home/u');
  assert.equal(parseHomeOutput('Bienvenido\n/home/u'), '/home/u');
  assert.equal(parseHomeOutput('Bienvenido a Ubuntu /usr/share/doc\n\n/home/u\n'), '/home/u', 'the last absolute line wins');
  assert.equal(parseHomeOutput('Bienvenido\r\n/home/u/\r\n'), '/home/u');
  assert.equal(parseHomeOutput('Bienvenido'), null);
  assert.equal(parseHomeOutput(''), null);
});

test('after a failed home lookup the sync path never blocks again; the retry runs in the background', async () => {
  const { distroHome, distroHomeAsync, HOME_RETRY_MS } = wsl;
  let calls = 0;
  const retries = [];
  const retry = (d) => retries.push(d);
  const failing = () => { calls++; throw new Error('timed out'); };
  assert.equal(distroHome('TestDistroA', failing, 1000, retry), null);
  assert.equal(distroHome('TestDistroA', failing, 1000 + HOME_RETRY_MS - 1, retry), null);
  assert.deepEqual(retries, [], 'no retry inside the window');
  assert.equal(distroHome('TestDistroA', failing, 1000 + 5 * HOME_RETRY_MS, retry), null);
  assert.equal(calls, 1, 'the sync path asked wsl.exe once only');
  assert.deepEqual(retries, ['TestDistroA'], 'after the window a background retry is started instead');
  // the background retry (distroHomeAsync) finds it, through a noisy profile
  let asyncCalls = 0;
  const noisy = async () => { asyncCalls++; return 'Hola\n/home/u'; };
  const [a, b] = await Promise.all([distroHomeAsync('TestDistroA', noisy), distroHomeAsync('TestDistroA', noisy)]);
  assert.equal(a, '/home/u');
  assert.equal(b, '/home/u');
  assert.equal(asyncCalls, 1, 'concurrent lookups share one wsl.exe call');
  assert.equal(distroHome('TestDistroA', failing, 0, retry), '/home/u', 'cached once found');
  assert.equal(calls, 1);
  assert.equal(distroHome('TestDistroB', () => 'no home here', 0, retry), null, 'output without a path is a failure, not /root');
});

/** A fake probeInDistro answering from a list, one entry per call:
 *  { error, timedOut? } fails the call, { path } is where the bin resolves (null: missing). */
function fakeProbe(answers) {
  const calls = [];
  const probe = async (distro, bins, onError) => {
    calls.push({ distro, bins });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a.error) { onError?.(a.error, { timedOut: !!a.timedOut }); return { [bins[0]]: null }; }
    return { [bins[0]]: a.path };
  };
  return { probe, calls };
}

test('a WSL probe that fails is retried, then reported as an error, never as "not installed"', async () => {
  const { checkBinInDistro } = wsl;
  const failing = fakeProbe([{ error: 'Catastrophic failure' }]);
  assert.deepEqual(await checkBinInDistro('ProbeA', 'claude', failing.probe), { found: false, error: 'Catastrophic failure' });
  assert.equal(failing.calls.length, 2, 'one retry');

  const flaky = fakeProbe([{ error: 'busy' }, { path: '/home/u/.local/bin/claude' }]);
  assert.deepEqual(await checkBinInDistro('ProbeB', 'claude', flaky.probe), { found: true });
  assert.equal(flaky.calls.length, 2);

  const missing = fakeProbe([{ path: null }]);
  assert.deepEqual(await checkBinInDistro('ProbeC', 'claude', missing.probe), { found: false });
  assert.equal(missing.calls.length, 1, 'a clean "not found" is not retried');
});

test('a timed-out probe is not retried, and the queue behind it fails fast', async () => {
  const { checkBinInDistro, WSL_SILENT_MS } = wsl;
  let t = 1000;
  const now = () => t;
  const hung = fakeProbe([{ error: 'WSL (Hung) took too long to answer.', timedOut: true }]);
  const first = await checkBinInDistro('Hung', 'claude', hung.probe, now);
  assert.deepEqual(first, { found: false, error: 'WSL (Hung) took too long to answer.' });
  assert.equal(hung.calls.length, 1, 'no second 45 s wait');
  // the next requests for that distro (any bin) are answered without asking WSL
  assert.deepEqual(await checkBinInDistro('hung', 'codex', hung.probe, now), first);
  assert.equal(hung.calls.length, 1);
  // after the window WSL is asked again, and an answer clears the mark
  t += WSL_SILENT_MS;
  const back = fakeProbe([{ path: '/usr/bin/codex' }]);
  assert.deepEqual(await checkBinInDistro('Hung', 'codex', back.probe, now), { found: true });
  assert.deepEqual(await checkBinInDistro('Hung', 'qwen', fakeProbe([{ path: null }]).probe, now), { found: false });
});

test('a bin found in a distro is trusted for a while, then asked again', async () => {
  const { checkBinInDistro, BIN_FOUND_TTL_MS } = wsl;
  let t = 5000;
  const now = () => t;
  const found = fakeProbe([{ path: '/usr/bin/codex' }]);
  assert.deepEqual(await checkBinInDistro('ProbeD', 'codex', found.probe, now), { found: true });
  t += BIN_FOUND_TTL_MS - 1;
  assert.deepEqual(await checkBinInDistro('ProbeD', 'codex', found.probe, now), { found: true });
  assert.equal(found.calls.length, 1, 'cached');
  t += 1;
  await checkBinInDistro('ProbeD', 'codex', found.probe, now);
  assert.equal(found.calls.length, 2, 'asked again after the TTL');
  // a miss is never cached: the user may install it right away
  const gone = fakeProbe([{ path: null }]);
  await checkBinInDistro('ProbeE', 'qwen', gone.probe, now);
  await checkBinInDistro('ProbeE', 'qwen', gone.probe, now);
  assert.equal(gone.calls.length, 2);
});

test('files dropped on a WSL agent terminal arrive as Linux paths, before any shell escaping', () => {
  const { agentSidePaths } = wsl;
  assert.deepEqual(
    agentSidePaths(['C:\\Users\\John Doe\\Desktop\\a.png', '\\\\wsl.localhost\\Ubuntu\\home\\u\\My Office\\b.txt'], 'Ubuntu'),
    ['/mnt/c/Users/John Doe/Desktop/a.png', '/home/u/My Office/b.txt']
  );
  assert.deepEqual(agentSidePaths(['\\\\wsl.localhost\\Debian\\x'], 'Ubuntu'), ['\\\\wsl.localhost\\Debian\\x'], "another distro's file is kept");
  assert.deepEqual(agentSidePaths(['C:\\a b.png', 7, ''], null), ['C:\\a b.png'], 'not a WSL agent: unchanged');
});

test('the terminal view asks main for agent paths before escaping a drop', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const view = readFileSync(join(__dirname, '..', 'src/renderer/src/components/PtyTerminalView.tsx'), 'utf8');
  assert.match(view, /window\.cth\.ptyAgentPaths\(ptyId, raw\)[^]*?\.map\(escapeDroppedPath\)[^]*?window\.cth\.writePty\(/);
});
