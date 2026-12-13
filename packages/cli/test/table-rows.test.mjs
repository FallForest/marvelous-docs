import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness, parseJson } from './helpers.mjs';
import { IDS } from './mock-server.mjs';

const paragraph = (text, align, marks) => ({
  type: 'paragraph',
  ...(align ? { attrs: { textAlign: align } } : {}),
  content: [{ type: 'text', text, ...(marks ? { marks } : {}) }],
});
const cell = (type, text, attrs, align, marks) => ({ type, ...(attrs ? { attrs } : {}), content: [paragraph(text, align, marks)] });
const row = (...content) => ({ type: 'tableRow', content });
const first = { type: 'table', content: [
  row(cell('tableHeader', 'First')),
  row(cell('tableCell', 'Do not change')),
] };
const second = { type: 'table', content: [
  row(cell('tableHeader', 'Month', { colwidth: [180] }), cell('tableHeader', 'Orders')),
  row(cell('tableCell', 'Today'), cell('tableCell', '21', { colwidth: [91] }, 'right', [{ type: 'bold' }])),
] };
const args = ['table', 'append-rows', IDS.doc, '--table', '2', '--expected-version', '3', '--input', '-', '--json'];
const plan = rows => JSON.stringify({ rows });
function setup(h, target = second) {
  const doc = h.server.state.documents.get(IDS.doc);
  doc.content = { schemaVersion: 1, doc: { type: 'doc', content: [
    paragraph('Unrelated intro'), structuredClone(first), structuredClone(target), paragraph('Unrelated end'),
  ] } };
  return doc;
}

test('table append-rows adds data to the selected existing table without perturbing old rows or other blocks', async t => {
  const h = await createHarness(t);
  const doc = setup(h);
  const before = structuredClone(doc.content.doc.content);
  const result = await h.run(args, { input: plan([['\u5341\u6708', 25], ['Next', true], ['Later', '']]) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseJson(result).data, { id: IDS.doc, version: 4, table: 2, addedRows: 3, totalRows: 5 });
  const after = h.server.state.documents.get(IDS.doc).content.doc.content;
  assert.equal(after.length, before.length);
  assert.deepEqual([after[0], after[1], after[3]], [before[0], before[1], before[3]]);
  assert.deepEqual(after[2].content.slice(0, 2), before[2].content);
  const fields = after[2].content.slice(2).map(row => row.content.map(cell => cell.content[0].content[0]?.text ?? ''));
  assert.deepEqual(fields, [['\u5341\u6708', '25'], ['Next', 'true'], ['Later', '']]);
  assert.deepEqual(after[2].content[2].content.map(cell => cell.attrs.colwidth), [[180], [91]]);
  const number = after[2].content[2].content[1].content[0];
  assert.equal(number.attrs.textAlign, 'right');
  assert.equal(number.content[0].marks, undefined, 'do not copy the source cell text mark');
  assert.deepEqual(h.server.state.requests.map(request => request.method), ['GET', 'PUT']);
});

test('table append-rows fails without issuing a mutation for malformed, merged, stale or out-of-bounds data', async t => {
  const h = await createHarness(t);
  setup(h);
  for (const input of [plan([['A', 2], ['Too short']]), plan([]), plan([['A', null]]), plan([['A', { amount: 2 }]]),
    '{"rows":[["Overflow",1e309]]}', '{"rows":[["A",2]],"columns":["X","Y"]}']) {
    const result = await h.run(args, { input });
    assert.equal(result.status, 2, result.stderr);
  }
  assert.equal(h.server.state.requests.length, 0);
  const short = await h.run(args, { input: plan([['Wrong width']]) });
  assert.equal(short.status, 2);
  const stale = await h.run(args.map(arg => arg === '3' ? '2' : arg), { input: plan([['A', 25]]) });
  assert.equal(stale.status, 5);
  const merged = structuredClone(second);
  merged.content[0].content[0].attrs.colspan = 2;
  setup(h, merged);
  const notRectangular = await h.run(args, { input: plan([['Merged', 25]]) });
  assert.equal(notRectangular.status, 2);
  assert.match(notRectangular.stderr, /Merged cells/);
  setup(h, { type: 'table', content: Array.from({ length: 1000 }, () => second.content[1]) });
  const tooMany = await h.run(args, { input: plan([['Over limit', 25]]) });
  assert.equal(tooMany.status, 2);
  assert.match(tooMany.stderr, /1000/);
  assert.equal(h.server.state.documents.get(IDS.doc).version, 3);
  assert.ok(h.server.state.requests.every(request => request.method === 'GET'));
});
