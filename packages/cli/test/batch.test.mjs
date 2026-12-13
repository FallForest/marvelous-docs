import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { createHarness, parseJson, runCli } from './helpers.mjs';
import { IDS, TOKEN } from './mock-server.mjs';

const replacement = { schemaVersion: 1, doc: { type: 'doc', content: [
  { type: 'paragraph', content: [{ type: 'text', text: '\u4FDD\u6301\u539F\u751F\u5185\u5BB9' }] },
] } };
const edit = { id: IDS.doc, expectedVersion: 3, title: 'Fresh title', parentId: null };
const folderEdit = { id: IDS.folder, expectedVersion: 3, title: 'New folder title' };
const command = ['batch', 'update', '--input', '-', '--json'];
const plan = updates => JSON.stringify({ updates });

test('batch update default is deterministic offline, does not load profiles or echo document content', async t => {
  const harness = await createHarness(t);
  await writeFile(harness.configPath, '{');
  const options = { input: '\uFEFF' + plan([{ ...edit, content: replacement }, folderEdit]),
    env: { MDOCS_CHECK_UPDATES: '1' } };
  const first = await harness.run(command, options);
  const second = await harness.run([...command, '--dry-run'], options);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.equal(first.stderr, '');
  assert.deepEqual(parseJson(first), {
    ok: true, command: 'batch update',
    data: { mode: 'dry-run', atomic: false, results: [
      { id: IDS.doc, expectedVersion: 3, fields: ['title', 'parentId', 'content'], status: 'planned' },
      { id: IDS.folder, expectedVersion: 3, fields: ['title'], status: 'planned' },
    ] },
  });
  assert.equal(harness.server.state.requests.length, 0);
});

test('batch update validates the entire bounded plan before any request', async t => {
  const h = await createHarness(t);
  const duplicateId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  for (const input of [
    '{',
    plan([{ ...edit, action: 'delete' }]),
    plan([edit, { ...folderEdit, expectedVersion: '3' }]),
    plan([edit, { ...folderEdit, title: ' ' }]),
    plan([edit, { ...folderEdit, parentId: IDS.folder }]),
    plan([edit, { ...folderEdit, content: { schemaVersion: 2, doc: {} } }]),
    plan([edit, { id: IDS.folder, expectedVersion: 3 }]),
    plan([edit, { ...folderEdit, expectedVersion: 1.25 }]),
    plan([edit, { ...folderEdit, expectedVersion: Number.MAX_SAFE_INTEGER + 1 }]),
    plan([{ ...edit, id: duplicateId }, { ...edit, id: duplicateId.toUpperCase() }]),
    plan(Array.from({ length: 51 }, () => edit)),
    Buffer.from([0xff, 0xfe]),
  ]) {
    const result = await h.run([...command, '--apply'], { input });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).exitCode, 2);
  }
  const conflictFlags = await h.run([...command, '--apply', '--dry-run'], { input: plan([edit]) });
  assert.equal(conflictFlags.status, 2);
  const big = join(h.configDir, 'too-large.json');
  await writeFile(big, plan([edit]) + ' '.repeat(1024 * 1024));
  const oversized = await h.run(['batch', 'update', '--input', big, '--apply', '--json']);
  assert.equal(oversized.status, 2);
  assert.match(oversized.stderr, /exceeds 1048576 bytes/);
  assert.equal(h.server.state.requests.length, 0);
});

test('batch update reports real successes and version conflicts in plan order without retry', async t => {
  const h = await createHarness(t);
  const first = { ...edit, expectedVersion: 2, title: 'Do not overwrite' };
  const result = await h.run([...command, '--apply'], { input: plan([first, folderEdit]) });
  assert.equal(result.status, 5, result.stderr);
  assert.equal(result.stderr, '');
  const report = parseJson(result);
  assert.equal(report.ok, false);
  assert.deepEqual(report.data.results.map(item => [item.id, item.status, item.exitCode ?? item.version]), [
    [IDS.doc, 'conflict', 5], [IDS.folder, 'updated', 4],
  ]);
  assert.equal(h.server.state.documents.get(IDS.doc).title, 'Quarterly plan');
  assert.equal(h.server.state.documents.get(IDS.folder).title, folderEdit.title);
  assert.deepEqual(h.server.state.requests.map(req => req.path), [IDS.doc, IDS.folder].map(id => '/api/v1/documents/' + id));
  const followUp = await h.run([...command, '--apply'], { input: plan([edit]) });
  assert.equal(followUp.status, 0, followUp.stderr);
  assert.equal(parseJson(followUp).data.results[0].status, 'updated');
  assert.equal(h.server.state.documents.get(IDS.doc).parentId, null);
});

async function protocolFixture(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const text = Buffer.concat(parts).toString('utf8');
    requests.push({ method: req.method, path: req.url, auth: req.headers.authorization,
      body: text ? JSON.parse(text) : undefined });
    const [status, value] = respond(requests.at(-1));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { requests, run: input => runCli([...command, '--apply'], {
    server: 'http://127.0.0.1:' + server.address().port, token: TOKEN, input: plan(input),
    env: { MDOCS_CHECK_UPDATES: '1' }
  }) };
}

test('batch update preflights every native replacement before any mutation; earlier edits are not sent if content is invalid', async t => {
  const h = await protocolFixture(t, ({ body }) => body.title === 'Invalid fixture'
    ? [400, { error: { code: 'INVALID_INPUT', message: 'content.doc must be a valid editor document.' } }]
    : [200, { html: '<p>Preview only</p>' }]);
  const result = await h.run([{ ...edit, content: replacement }, { ...folderEdit, content: replacement, title: 'Invalid fixture' }]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(JSON.parse(result.stderr).error, /updates\[1\].*No document writes sent/);
  assert.deepEqual(h.requests.map(req => [req.method, req.path]), [
    ['POST', '/api/v1/markdown/render-html'], ['POST', '/api/v1/markdown/render-html'],
  ]);
  assert.deepEqual(h.requests[0].body.content, replacement);
  assert.ok(h.requests.every(req => req.auth === 'Bearer ' + TOKEN));
});

test('batch update stops after an unconfirmed write and marks later entries skipped', async t => {
  const h = await protocolFixture(t, ({ method }) => method === 'POST' ? [200, { html: '<p>OK</p>' }]
    : [503, { error: { code: 'UNAVAILABLE', message: 'No confirmation' } }]);
  const result = await h.run([{ ...edit, content: replacement }, folderEdit]);
  assert.equal(result.status, 3);
  const report = parseJson(result);
  assert.equal(report.ok, false);
  assert.deepEqual(report.data.results.map(item => item.status), ['unconfirmed', 'skipped']);
  assert.deepEqual(h.requests.map(req => req.method), ['POST', 'PUT']);
  assert.match(report.data.results[0].error, /read the document first/);
});

test('batch update preserves per-item authorization and not-found failures', async t => {
  const h = await createHarness(t);
  const result = await h.run([...command, '--apply'], { input: plan([
    { ...edit, id: IDS.forbidden }, { ...edit, id: IDS.created }, folderEdit,
  ]) });
  assert.equal(result.status, 4);
  assert.equal(parseJson(result).ok, false);
  assert.deepEqual(parseJson(result).data.results.map(item => [item.status, item.exitCode ?? item.version]), [
    ['failed', 4], ['failed', 6], ['updated', 4],
  ]);
});
