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
