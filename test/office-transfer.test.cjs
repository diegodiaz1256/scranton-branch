'use strict';

// Office files (shared/officeTransfer.ts + main/officeTransfer.ts): export an
// app office, open it as a new one, open the herdr plugin's export
// (fixtures/office-transfer/plugin-export.sboffice, written by the plugin's
// own exporter), and refuse unsafe files. SB_WRITE_FIXTURE=<file> also writes
// this test's app export there, for the plugin's Go test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const loadTs = require('./load-ts.cjs');

const shared = loadTs('src/shared/officeTransfer.ts');
const { buildOfficeFile, importOfficeFile, unpackOfficeFile, writeOfficeFile } = loadTs('src/main/officeTransfer.ts');

const SECRET = 'SUPERSECRET-env-value-0042';
const SLACK = 'xoxb-1234567890-abcdefghij';
const GH = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const PLUGIN_FIXTURE = path.join(__dirname, 'fixtures', 'office-transfer', 'plugin-export.sboffice');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sboffice-'));
function put(p, s) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); }

/** Every regular member of a .sboffice buffer, by path (a minimal ustar/pax reader). */
function members(gz) {
  const buf = zlib.gunzipSync(gz);
  const out = {};
  let pos = 0, paxPath = null;
  while (pos + 512 <= buf.length) {
    const h = buf.subarray(pos, pos + 512);
    if (h.every((b) => b === 0)) break;
    const cstr = (o, l) => { const s = h.subarray(o, o + l); const z = s.indexOf(0); return (z < 0 ? s : s.subarray(0, z)).toString('utf8'); };
    const size = parseInt(cstr(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = cstr(345, 155);
    const name = paxPath ?? (prefix ? `${prefix}/${cstr(0, 100)}` : cstr(0, 100));
    const body = buf.subarray(pos + 512, pos + 512 + size);
    paxPath = null;
    if (type === 'x') { const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); paxPath = m ? m[1] : null; }
    else if (type === '0') out[name] = body;
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

function assertNoSecrets(where, text) {
  for (const s of [SECRET, SLACK, GH]) assert.ok(!text.includes(s), `${where} holds ${s}`);
}

function makeAppOffice() {
  const root = tmp();
  const home = path.join(root, 'My Office');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'web'), { recursive: true });
  const hive = path.join(home, 'hive');
  put(path.join(hive, 'registry.json'), JSON.stringify({ godId: 'god', agents: {
    god: { id: 'god', name: 'Michael', provider: 'claude', role: 'orchestrator (god)', cwd: home, isGod: true, status: 'idle', lastSeen: 1, sessionId: 'sess-god-1' },
    'jim-1': { id: 'jim-1', name: 'Jim Halpert', provider: 'codex', role: 'sales', cwd: path.join(project, 'web'), status: 'idle', lastSeen: 1, sessionId: 'sess-jim-1' },
    old: { id: 'old', name: 'Jim', provider: 'claude', cwd: project, archived: true, supersededBy: 'jim-1' }
  } }));
  put(path.join(home, 'roster.json'), JSON.stringify({ version: 1, agents: [{ id: 'jim-1', name: 'Jim Halpert', description: 'sales', goal: 'close deals', model: 'gpt-5.5', character: 'jim', accent: 'sky' }], archived: [], restorable: [], queues: {}, selectedId: null }));
  put(path.join(hive, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'DUN-1', title: 'Call', status: 'todo', assignee: 'jim-1', dependsOn: [], priority: 1, createdAt: '2026-01-01' }] }));
  put(path.join(hive, 'board.md'), `# Hive board\n\nleaked ${GH}\n`);
  put(path.join(hive, 'agents', 'jim-1', 'memory.md'), `Jim remembers ${SECRET}\n`);
  put(path.join(hive, 'agents', 'jim-1', 'identity.md'), '# Jim\n');
  put(path.join(hive, 'agents', 'jim-1', 'settings.json'), JSON.stringify({ env: { TOKEN: SECRET } }));
  put(path.join(hive, 'agents', 'jim-1', 'inbox', '.done', 'm1.json'), JSON.stringify({ id: 'm1', conversation: 'c1', in_reply_to: null, from: 'god', to: 'jim-1', act: 'request', subject: 'call', body: 'please', hops: 0, requires_reply: true, needs_human: false, created_at: '2026-01-01T00:00:00Z' }));
  put(path.join(hive, 'agents', 'god', 'outbox', '.sent', 'm1.json'), JSON.stringify({ id: 'm1', from: 'god', to: 'jim-1', act: 'request', subject: 'call', body: 'please' }));
  put(path.join(hive, 'research', 'DUN-1', 'notes.md'), 'notes\n');
  put(path.join(hive, 'cost-ledger.jsonl'), `${JSON.stringify({ agent_id: 'jim-1', session_id: 'x', ts: 1, input: 10, output: 5, cache_read: 1, cache_creation: 2, model: 'm', usd: 0.5 })}\n`);
  try { fs.symlinkSync(path.join(os.homedir()), path.join(hive, 'research', 'home-link'), 'junction'); } catch { /* no link rights */ }
  const config = {
    harnessHome: home, registeredRepos: [project], godModel: 'claude-opus-4-8', costCapUsd: 12.5, agentTokenCaps: { 'jim-1': 90000 },
    slackBotToken: SLACK,
    envVars: [{ name: 'STRIPE_KEY', kind: 'secret', value: SECRET }],
    customMcp: [{ id: 'c1', name: 'Linear', transport: { kind: 'stdio', command: 'npx', args: ['linear-mcp', '--api-key', SECRET] }, env: { LINEAR_KEY: SECRET, VAULT: 'op://dev/linear/key' }, secretEnv: ['LINEAR_KEY'], enabled: true, agents: ['jim-1'] }]
  };
  return { root, home, project, config };
}

test('app export carries the office and no secret or session id', () => {
  const { home, config } = makeAppOffice();
  const { manifest, bytes } = buildOfficeFile({ home, config, version: 'test', platform: 'linux' });
  const all = members(bytes);
  for (const [p, b] of Object.entries(all)) {
    assertNoSecrets(p, b.toString('latin1'));
    assert.ok(!b.toString('utf8').includes('sess-jim-1'), `${p} carries a session id`);
  }
  for (const want of ['manifest.json', 'hive/board.md', 'hive/tasks.json', 'hive/research/DUN-1/notes.md', 'hive/agents/jim-1/memory.md', 'hive/agents/jim-1/mail/read/m1.json', 'hive/agents/god/mail/sent/m1.json']) {
    assert.ok(all[want], `missing ${want}`);
  }
  assert.ok(!Object.keys(all).some((p) => p.includes('settings.json') || p.includes('home-link')), 'a CLI config or a link was carried');
  assert.deepEqual(manifest.agents.map((a) => a.id), ['god', 'jim-1']);
  const jim = manifest.agents[1];
  assert.equal(jim.cwd, '{{PROJECT}}/web');
  assert.equal(jim.model, 'gpt-5.5');
  assert.equal(manifest.office.orchestrator, 'god');
  assert.deepEqual(manifest.requiredSecrets, ['LINEAR_KEY', 'STRIPE_KEY']);
  assert.deepEqual(manifest.connectors[0].refs, { VAULT: 'op://dev/linear/key' });
  assert.deepEqual(manifest.connectors[0].args, ['linear-mcp', '--api-key', '[redacted]']);
  assert.equal(manifest.cost.totalUsd, 0.5);
  assert.match(JSON.parse(all['hive/tasks.json']).tasks[0].assignee, /^jim-1$/);
  if (process.env.SB_WRITE_FIXTURE) fs.writeFileSync(process.env.SB_WRITE_FIXTURE, bytes);
});

test('app export -> app import makes a new office, workers archived, mail renamed', async () => {
  const { home, config } = makeAppOffice();
  const file = path.join(tmp(), 'o.sboffice');
  writeOfficeFile(file, buildOfficeFile({ home, config }).bytes);
  const before = fs.readFileSync(path.join(home, 'hive', 'registry.json'), 'utf8');
  const dest = tmp();
  const project = tmp();
  fs.mkdirSync(path.join(project, 'web'));
  const res = await importOfficeFile(file, { parentDir: dest, name: 'Copy', project });
  assert.equal(fs.readFileSync(path.join(home, 'hive', 'registry.json'), 'utf8'), before, 'the source office changed');
  assert.equal(res.home, path.join(dest, 'Copy'));
  const reg = JSON.parse(fs.readFileSync(path.join(res.home, 'hive', 'registry.json'), 'utf8'));
  assert.equal(reg.godId, 'god');
  assert.equal(reg.agents['jim-1'].archived, true);
  assert.equal(reg.agents['jim-1'].cwd, path.join(project, 'web'));
  assert.equal(reg.agents['jim-1'].sessionId, undefined);
  assert.equal(reg.agents.god.cwd, res.home);
  const roster = JSON.parse(fs.readFileSync(path.join(res.home, 'roster.json'), 'utf8'));
  assert.equal(roster.restorable.length, 0, 'nothing may auto-restore');
  assert.deepEqual(roster.archived.map((c) => [c.id, c.model, c.character]), [['jim-1', 'gpt-5.5', 'jim']]);
  assert.ok(fs.existsSync(path.join(res.home, 'hive', 'agents', 'jim-1', 'inbox', '.done', 'm1.json')));
  assert.deepEqual(fs.readdirSync(dest), ['Copy'], 'the staging folder was left behind');
  await assert.rejects(importOfficeFile(file, { parentDir: dest, name: 'Copy', project }), /already exists/);
});

test('plugin export -> app import (fixture written by the plugin)', async () => {
  const dest = tmp();
  const project = tmp();
  fs.mkdirSync(path.join(project, 'api'));
  const res = await importOfficeFile(PLUGIN_FIXTURE, { parentDir: dest, project, platform: 'linux' });
  assert.equal(res.manifest.source.app, 'plugin');
  assert.equal(path.basename(res.home), 'alpha');
  const reg = JSON.parse(fs.readFileSync(path.join(res.home, 'hive', 'registry.json'), 'utf8'));
  assert.equal(reg.godId, 'god');
  assert.equal(reg.agents.dev.provider, 'codex');
  assert.equal(reg.agents.dev.cwd, path.join(project, 'api'));
  const tasks = JSON.parse(fs.readFileSync(path.join(res.home, 'hive', 'tasks.json'), 'utf8'));
  assert.equal(tasks.tasks[0].assignee, 'dev');
  const mem = fs.readFileSync(path.join(res.home, 'hive', 'agents', 'dev', 'memory.md'), 'utf8');
  assert.match(mem, /Office memory \(imported\)/);
  assert.match(mem, /port 8080/);
  const done = JSON.parse(fs.readFileSync(path.join(res.home, 'hive', 'agents', 'dev', 'inbox', '.done', '2026-01-01T00-00-00-000Z-1.json'), 'utf8'));
  assert.equal(done.from, 'god');
  assert.ok(fs.existsSync(path.join(res.home, 'hive', 'agents', 'dev', 'inbox', 'm2.json')), 'pending mail');
  assert.ok(res.warnings.some((w) => /GITHUB_TOKEN/.test(w)), res.warnings.join('\n'));
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(res.home)) assertNoSecrets(f, fs.readFileSync(f, 'latin1'));
});

// A tar.gz with exactly these members (ustar headers written here, so a
// test can make what a well-behaved writer never would).
function rawTarGz(list) {
  const blocks = [];
  for (const m of list) {
    const h = Buffer.alloc(512);
    h.write(m.name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 8, 'ascii');
    h.write('0000000\0', 108, 8); h.write('0000000\0', 116, 8);
    const body = Buffer.from(m.body ?? '');
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    h.write('00000000000\0', 136, 12, 'ascii');
    h.fill(0x20, 148, 156);
    h.write(m.type ?? '0', 156, 1, 'ascii');
    if (m.link) h.write(m.link, 157, 100, 'utf8');
    h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
    let sum = 0; for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(h);
    if ((m.type ?? '0') === '0') blocks.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test('unsafe files are refused, links skipped and never created', async () => {
  const bad = {
    'zip-slip': [{ name: 'hive/research/../../../evil', body: 'x' }],
    absolute: [{ name: '/etc/evil', body: 'x' }],
    backslash: [{ name: 'hive\\research\\x', body: 'x' }],
    unknown: [{ name: 'hive/.launch/dev.json', body: '{}' }],
    'agent-config': [{ name: 'hive/agents/dev/settings.json', body: '{}' }],
    duplicate: [{ name: 'hive/board.md', body: 'a' }, { name: 'hive/board.md', body: 'b' }]
  };
  for (const [name, list] of Object.entries(bad)) {
    const dir = tmp();
    const f = path.join(dir, 'f.sboffice');
    fs.writeFileSync(f, rawTarGz(list));
    await assert.rejects(unpackOfficeFile(f, path.join(dir, 'out')), undefined, name);
    assert.ok(!fs.existsSync(path.join(dir, 'evil')) && !fs.existsSync(path.join(os.tmpdir(), 'evil')), `${name} wrote outside`);
  }
  const dir = tmp();
  const f = path.join(dir, 'f.sboffice');
  fs.writeFileSync(f, rawTarGz([
    { name: 'hive/research/link', type: '2', link: '/etc/passwd' },
    { name: 'hive/research/hard', type: '1', link: 'manifest.json' },
    { name: 'hive/research/ok.md', body: 'fine' }
  ]));
  const { skipped } = await unpackOfficeFile(f, path.join(dir, 'out'));
  assert.equal(skipped.length, 2);
  assert.ok(!fs.existsSync(path.join(dir, 'out', 'hive', 'research', 'link')));
  assert.equal(fs.readFileSync(path.join(dir, 'out', 'hive', 'research', 'ok.md'), 'utf8'), 'fine');
  // A file that is not an office: nothing is left behind.
  const parent = tmp();
  const notOffice = path.join(tmp(), 'n.sboffice');
  fs.writeFileSync(notOffice, rawTarGz([{ name: 'hive/board.md', body: 'x' }]));
  await assert.rejects(importOfficeFile(notOffice, { parentDir: parent }), /manifest/);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('paths map between Windows and WSL; engines map with a fallback', () => {
  assert.equal(shared.winToWsl('C:\\Users\\me\\proj'), '/mnt/c/Users/me/proj');
  assert.equal(shared.winToWsl('\\\\wsl.localhost\\Ubuntu\\home\\me'), '/home/me');
  assert.equal(shared.wslToWin('/mnt/d/work/x'), 'D:\\work\\x');
  assert.equal(shared.wslToWin('/home/me', 'Ubuntu'), '\\\\wsl.localhost\\Ubuntu\\home\\me');
  assert.equal(shared.localPath('/home/me', 'win32', null), '/home/me');
  assert.equal(shared.toPlaceholder('C:\\Users\\Me\\Proj\\api', { project: 'c:\\users\\me\\proj' }), '{{PROJECT}}/api');
  assert.equal(shared.fromPlaceholder('{{PROJECT}}/../../etc', { project: '/p' }, path.posix.join), '/p');
  assert.deepEqual(shared.providerForImport('opencode'), { provider: 'opencode' });
  assert.equal(shared.providerForImport('herdr-thing').provider, 'claude');
  assert.ok(shared.providerForImport('herdr-thing').warning);
  assert.equal(shared.isSafeMemberPath('hive/agents/dev/mail/pending/x.json'), true);
  assert.equal(shared.isSafeMemberPath('hive/agents/dev/.codex/auth.json'), false);
  assert.equal(shared.safeUrl('https://u:p@h.example/x?token=abc&v=1'), 'https://h.example/x?v=1');
  const ids = shared.mapAgentIds({ office: { orchestrator: 'boss' }, agents: [{ id: 'boss' }, { id: 'dev_1' }, { id: 'god' }] });
  assert.deepEqual(ids, { boss: 'god', dev_1: 'dev-1', god: 'god-agent' });
});
