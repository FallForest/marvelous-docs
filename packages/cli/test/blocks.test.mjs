import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createHarness, parseJson, runCli } from './helpers.mjs';
import { IDS, TOKEN } from './mock-server.mjs';

const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const heading = { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'A heading' }] };
const source = { schemaVersion: 1, doc: { type: 'doc', content: [
  heading, paragraph('\x1B[31m' + '\u6587'.repeat(300)), paragraph('After range'),
] } };

test('blocks list returns bounded versioned pages, not raw nodes, with no visit side effect', async t => {
  const h = await createHarness(t);
  h.server.state.documents.get(IDS.doc).content = source;
  const first = await h.run(['blocks', 'list', IDS.doc, '--limit', '1', '--json']);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(parseJson(first).data, {
    id: IDS.doc, version: 3, totalBlocks: 3, nextStart: 2,
    blocks: [{ index: 1, type: 'heading', level: 2, preview: 'A heading' }],
  });
  const next = await h.run(['blocks', 'list', IDS.doc, '--start', '2', '--json']);
  const page = parseJson(next).data;
  assert.equal(page.nextStart, null);
  assert.equal(page.blocks[0].preview.includes('\x1B'), false);
  assert.equal([...page.blocks[0].preview].length, 120);
  assert.equal(page.blocks[0].preview.endsWith('\u2026'), true);
  assert.deepEqual(page.blocks[1], { index: 3, type: 'paragraph', preview: 'After range' });
  assert.equal(h.server.state.requests.every(r => r.method === 'GET' && Object.keys(r.query).length === 0), true);
  assert.equal((await h.run(['blocks', 'list', IDS.folder, '--json'])).status, 2);
});

test('blocks replace refuses bad ranges and empty or conflicting sources before a network request', async t => {
  const h = await createHarness(t);
  const prefix = ['blocks', 'replace', IDS.doc, '--json'];
  for (const [args, input] of [
    [['--start', '1', '--markdown', '-'], 'replacement'],
    [['--start', '3', '--end', '2', '--expected-version', '3', '--markdown', '-'], 'replacement'],
    [['--start', '1', '--expected-version', '3', '--input', '-', '--markdown', '-'], 'replacement'],
    [['--start', '1', '--expected-version', '3', '--markdown', '-'], '\r\n '],
    [['--start', '1', '--expected-version', '3', '--input', '-'], '{"schemaVersion":1,"doc":{"type":"doc","content":[]}}'],
    [['--start', '1', '--expected-version', '3', '--input', '-'], '\u0013'],
  ]) {
    const result = await h.run([...prefix, ...args], { input });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
  }
  assert.equal(h.server.state.requests.length, 0);
});

test('blocks replace sends expectedVersion to the server and handles a race after reading the original snapshot', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const content = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, token: req.headers.authorization, body: content ? JSON.parse(content) : undefined });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') {
      res.end(JSON.stringify({ document: { id: IDS.doc, version: 3, kind: 'document', content: source } }));
    } else if (req.method === 'POST') {
      res.end(JSON.stringify({ content: { schemaVersion: 1, doc: { type: 'doc', content: [paragraph('Revision')] } } }));
    } else {
      res.statusCode = 409;
      res.end(JSON.stringify({ error: { code: 'VERSION_CONFLICT', message: 'A concurrent edit reached version 4.' } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await runCli(['blocks', 'replace', IDS.doc, '--start', '2', '--expected-version', '3',
    '--markdown', '-', '--json'], { server: 'http://127.0.0.1:' + server.address().port, token: TOKEN, input: 'Revision' });
  assert.equal(result.status, 5, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr).exitCode, 5);
  assert.deepEqual(requests.map(({ method, url }) => [method, url]), [
    ['GET', '/api/v1/documents/' + IDS.doc], ['POST', '/api/v1/markdown/convert'], ['PUT', '/api/v1/documents/' + IDS.doc],
  ]);
  assert.ok(requests.every(r => r.token === 'Bearer ' + TOKEN));
  assert.deepEqual(requests.at(-1).body, { expectedVersion: 3, content: {
    schemaVersion: 1, doc: { type: 'doc', content: [heading, paragraph('Revision'), source.doc.content[2]] },
  } });
});
