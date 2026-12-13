import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { createHarness, parseJson, runCli } from './helpers.mjs';
import { IDS, TOKEN } from './mock-server.mjs';

const gbk = Buffer.from([0x23, 0x20, 0xc4, 0xe3, 0xba, 0xc3, 0x0d, 0x0a]);
const named = ['create', '--title', 'Unicode fixture', '--markdown'];

test('CLI refuses legacy or binary text files and stdin before any document requests', async t => {
  const h = await createHarness(t);
  const bad = join(h.configDir, 'legacy.md');
  await writeFile(bad, gbk);
  const cases = [
    { args: ['import', bad] },
    { args: [...named, bad] },
    { args: ['import', '-'], input: gbk },
    { args: ['update', IDS.doc, '--expected-version', '3', '--markdown', bad] },
    { args: ['update', IDS.doc, '--expected-version', '3', '--append-markdown', '-'], input: gbk },
    { args: [...named, '-'], input: Buffer.from('\uFEFF# \u6587\u6863', 'utf16le') },
    { args: [...named, '-'], input: Buffer.from('# Plain ASCII encoded as UTF-16', 'utf16le') },
    { args: [...named, '-'], input: Buffer.from([0x23, 0x20, 0x00, 0x61]) },
  ];
  for (const { args, input } of cases) {
    const result = await h.run([...args, '--json'], { input });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(JSON.parse(result.stderr).error, /UTF-8/);
  }
  assert.equal(h.server.state.requests.length, 0);
  assert.equal(h.server.state.documents.get(IDS.doc).version, 3);
});

test('CLI preserves ordinary UTF-8, CRLF, a literal replacement character, and strips an optional input BOM', async t => {
  const h = await createHarness(t);
  const valid = '# \u4F60\u597D\uFFFD\r\n\r\n- [x] \u5B8C\u6210\r\n';
  const bom = Buffer.from('\uFEFF' + valid, 'utf8');
  const file = join(h.configDir, 'utf8-bom.md');
  await writeFile(file, bom);
  const results = await Promise.all([
    h.run([...named, file, '--json']),
    h.run([...named, '-', '--json'], { input: bom }),
  ]);
  for (const r of results) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(parseJson(r).ok, true);
  }
  assert.equal(h.server.state.requests.length, 2);
  assert.ok(h.server.state.requests.every(r => r.body.markdown === valid));
});

test('CLI binary upload still transmits the exact bytes, including invalid UTF-8 and NUL', async t => {
  const h = await createHarness(t);
  const file = join(h.configDir, 'fixture.bin');
  const original = Buffer.from([0xff, 0xfe, 0x00, 0xc4, 0xe3, 0x80, 0x01]);
  await writeFile(file, original);
  let request;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    request = { method: req.method, path: req.url, body: Buffer.concat(chunks), auth: req.headers.authorization };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ file: { name: 'fixture.bin', url: '/uploads/fixture', size: request.body.length } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const result = await runCli(['upload', file, '--json'], {
    server: 'http://127.0.0.1:' + server.address().port, token: TOKEN, configDir: h.configDir,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(request, { method: 'PUT', path: '/api/v1/uploads', body: original, auth: 'Bearer ' + TOKEN });
  assert.equal(parseJson(result).data.file.size, original.length);
});
