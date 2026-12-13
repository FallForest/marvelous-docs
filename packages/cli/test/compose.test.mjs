import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createHarness, parseJson } from './helpers.mjs';
import { IDS, TOKEN } from './mock-server.mjs';

const table = { columns: ['Metric', 'Result'], rows: [['Stable', 0], ['Retried', 32.75]] };
const plan = {
  title: 'Weekly review',
  summary: 'Hold rollout until verified.',
  sections: [
    { heading: 'Metrics', body: 'Section 1.\n\nSection 2.', bullets: ['No data loss'], table },
    { heading: 'Next', tasks: [{ text: 'Stage', checked: true }, { text: 'Verify' }] },
  ],
};

test('compose dry-run is deterministic offline; sections, tables and tasks are editor-native', async t => {
  const h = await createHarness(t);
  await writeFile(h.configPath, 'broken config should not be consulted');
  const doc = await h.run(['compose', '--dry-run', '--input', '-', '--json'], { input: JSON.stringify(plan) });
  assert.equal(doc.status, 0, doc.stderr);
  const blocks = parseJson(doc).content.doc.content;
  assert.deepEqual(blocks.map(block => block.type), ['blockquote','heading','paragraph','paragraph','bulletList','table','heading','taskList']);
  const rows = blocks[5].content;
  assert.equal(rows[0].content[0].type, 'tableHeader');
  assert.equal(rows[0].content[0].content[0].content[0].marks[0].type, 'bold');
  assert.equal(rows[1].content[1].content[0].content[0].text, '0');
  assert.equal(rows[1].content[1].content[0].attrs.textAlign, 'right');
  assert.deepEqual(blocks.at(-1).content.map(item => item.attrs.checked), [true, false]);
  assert.equal(h.server.state.requests.length, 0);
});

test('offline completion and machine-readable help need no profile or API', async t => {
  const h = await createHarness(t);
  await writeFile(h.configPath, '{');
  const help = parseJson(await h.run(['--help', '--json']));
  const update = help.data.commands.find(c => c.name === 'update');
  assert.ok(update.flags.some(f => f.name === 'append-table-data'));
  assert.equal(new Set(help.data.commands.map(command => command.name)).size, help.data.commands.length);
  assert.equal((await h.run(['completion', 'powershell'])).status, 0);
  assert.equal(h.server.state.requests.length, 0);
});

test('bad report keys, ragged rows, unsupported cell values and invalid task flags are not silently lost', async t => {
  const h = await createHarness(t);
  for (const invalid of [
    { table: { ...table, unknown: 3 } },
    { table: { ...table, rows: [['A']] } },
    { table: { ...table, rows: [['A', 2, 3]] } },
    { table: { ...table, rows: [['A', { amount: 22 }]] } },
    { table: { ...table, columns: ['Item', 'Item'] } },
    { tasks: [{ text: 'task', checked: 'false' }] },
    { body: 'ok', subheading: 'not supported' },
  ]) {
    const result = await h.run(['compose', '--input', '-', '--json'], { input: JSON.stringify({ title: 'Test', sections: [{ heading: 'Test', ...invalid }] }) });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).exitCode, 2);
  }
  assert.equal(h.server.state.requests.length, 0);
});

test('AI write guards prevent stale or ambiguous changes, including replace', async t => {
  const h = await createHarness(t);
  for (const options of [
    ['compose', '--replace', IDS.doc, '--input', '-'],
    ['compose', '--expected-version', '3', '--input', '-'],
    ['create', '--title', 'Check', '--append-table', '1000000x1000000'],
    ['create', '--title', 'Check', '--append-table', '0x3'],
    ['create', '--title', 'Check', '--append-text', 'test', '--template', 'blank'],
    ['create', '--title', 'Check', '--append-table-data', '-', '--append-markdown', '-'],
    ['update', IDS.doc, '--expected-version', '3', '--input', 'a', '--markdown', 'b'],
    ['comments', 'remove', IDS.doc, IDS.comment],
    ['links', 'create', IDS.doc],
    ['links', 'revoke', IDS.doc, IDS.created],
  ]) {
    const result = await h.run(options);
    assert.equal(result.status, 2, options.join(' '));
    assert.equal(result.stdout, '');
  }
  assert.equal(h.server.state.requests.length, 0);
  const stale = await h.run(['compose', '--replace', IDS.doc, '--expected-version', '2', '--input', '-', '--json'], { input: JSON.stringify(plan) });
  assert.equal(stale.status, 5);
  assert.equal(stale.stdout, '');
  assert.equal(JSON.parse(stale.stderr).exitCode, 5);
  assert.equal(h.server.state.documents.get(IDS.doc).version, 3);
  const ok = await h.run(['compose', '--replace', IDS.doc, '--expected-version', '3', '--input', '-', '--json'], { input: JSON.stringify(plan) });
  assert.equal(parseJson(ok).data.document.version, 4);
});

test('append and cell edits preserve surrounding nodes, alignment and unrelated attributes', async t => {
  const h = await createHarness(t);
  const file = join(h.configDir, 'table.json');
  await writeFile(file, '\uFEFF' + JSON.stringify(table));
  const update = await h.run(['update', IDS.doc, '--expected-version', '3', '--append-table-data', file, '--json']);
  assert.equal(update.status, 0, update.stderr);
  const before = parseJson(update).data.document.content.doc.content;
  assert.equal(before[0].content[0].text, 'Quarterly plan body');
  const args = ['table', 'set', IDS.doc, '--table', '1', '--row', '2', '--column', '2', '--expected-version'];
  const change = await h.run([...args, '4', '--value', '128', '--json']);
  const after = parseJson(change).data.document.content.doc.content;
  assert.deepEqual(after[0], before[0]);
  assert.deepEqual(after[1].content[0], before[1].content[0]);
  assert.equal(after[1].content[1].content[1].content[0].content[0].text, '128');
  assert.equal(after[1].content[1].content[1].content[0].attrs.textAlign, 'right');
  const conflict = await h.run([...args, '4', '--clear']);
  assert.equal(conflict.status, 5);
  const persisted = h.server.state.documents.get(IDS.doc);
  persisted.content.doc.content[1].content[0].content[0].attrs = { colspan: 2 };
  assert.equal((await h.run([...args, '5', '--clear'])).status, 2);
  assert.equal(persisted.version, 5);
  assert.equal(h.server.state.requests.filter(r => r.method === 'PUT').length, 2);
});

test('token stays bound to a profile endpoint; login via stdin does not echo secrets or silently check updates', async t => {
  const h = await createHarness(t);
  const auth = await h.runAnonymous(['login', '--email', 'admin@example.com', '--password-stdin', '--json'], { input: 'secret\r\n' });
  assert.equal(auth.status, 0, auth.stderr);
  assert.ok(!auth.stdout.includes(TOKEN) && !auth.stdout.includes('secret'));
  assert.equal(await readFile(h.configPath, 'utf8').then(JSON.parse).then(config => config.profiles.default.token), TOKEN);
  const ok = await h.runAnonymous(['whoami']);
  assert.equal(ok.status, 0);
  assert.deepEqual(h.server.state.requests.map(r => r.path), ['/api/v1/auth/login','/api/v1/me']);
  const other = await createHarness(t);
  const mismatch = await h.runAnonymous(['list', '--server', other.server.url]);
  assert.equal(mismatch.status, 4);
  assert.equal(other.server.state.requests.length, 0);
  const unexpected = await h.run(['list', '--server', other.server.url, '--json']);
  assert.equal(unexpected.status, 4);
  assert.equal(other.server.state.requests.length, 0);
  const insecure = await h.runAnonymous(['login', '--server', 'http://docs.invalid', '--email', 'test@example.com'], { password: 'secret' });
  assert.equal(insecure.status, 2);
  assert.ok(!insecure.stderr.includes('secret'));
});

test('table set changes only text when existing table headers do not have a bold mark', async t => {
  const h = await createHarness(t);
  const doc = h.server.state.documents.get(IDS.doc);
  doc.content.doc.content.push({
    type: 'table', content: [{ type: 'tableRow', content: [
      { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Metric' }] }] },
      { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Value', marks: [{ type: 'italic' }] }] }] },
    ] }],
  });
  const change = await h.run([
    'table', 'set', IDS.doc, '--table', '1', '--row', '1', '--column', '1',
    '--expected-version', '3', '--value', 'New metric', '--json',
  ]);
  assert.equal(change.status, 0, change.stderr);
  const headers = parseJson(change).data.document.content.doc.content.at(-1).content[0].content;
  assert.deepEqual(headers[0].content[0].content[0], { type: 'text', text: 'New metric' });
  assert.deepEqual(headers[1].content[0].content[0].marks, [{ type: 'italic' }]);
});
