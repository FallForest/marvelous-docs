import test from 'node:test';
import assert from 'node:assert/strict';

import { parseVisualSpec } from '../src/lib/ai/visual.ts';
import { calculateExplore } from '../src/lib/ai/explore.ts';
import { parseAssistantMarkdown } from '../src/lib/ai/markdown.ts';

/**
 * `parseVisualSpec` reads raw JSON text, so every object envelope goes through
 * `JSON.stringify`. Cases that JSON cannot express (`__proto__`, non-finite
 * numbers) are written as literal JSON strings by their callers instead.
 */
const explore = (input: Record<string, unknown>) =>
  parseVisualSpec(JSON.stringify(input));

const near = (actual: number, expected: number): void => {
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `expected ${expected}, got ${actual}`,
  );
};

test('parseVisualSpec fills in topic defaults', () => {
  const pythagorean = explore({ type: 'explore', topic: 'pythagorean' });
  assert.ok(pythagorean?.type === 'explore');
  assert.equal(pythagorean.topic, 'pythagorean');
  assert.equal(typeof pythagorean.title, 'string');
  assert.ok(pythagorean.title.length > 0);
  assert.deepEqual(pythagorean.initial, { a: 3, b: 4 });

  const circle = explore({ type: 'explore', topic: 'circle-area' });
  assert.ok(circle?.type === 'explore');
  assert.deepEqual(circle.initial, { r: 3 });

  const gas = explore({ type: 'explore', topic: 'ideal-gas' });
  assert.ok(gas?.type === 'explore');
  assert.deepEqual(gas.initial, { n: 1, t: 300, v: 25 });
});

test('parseVisualSpec keeps defaults for omitted params', () => {
  const spec = explore({
    type: 'explore',
    topic: 'pythagorean',
    initial: { a: 6 },
  });
  assert.ok(spec?.type === 'explore');
  assert.equal(spec.initial.a, 6);
  assert.equal(spec.initial.b, 4);
  assert.deepEqual(spec.initial, { a: 6, b: 4 });
});

test('parseVisualSpec rejects malformed and out-of-range specs', () => {
  // `parseVisualSpec` is a trust boundary: invalid input yields `null`, it
  // never throws and never returns a partial spec.
  const invalid: Array<[string, string]> = [
    ['empty source', ''],
    ['malformed json', '{"type":"explore",'],
    ['null', 'null'],
    ['array', '[]'],
    ['unknown topic', '{"type":"explore","topic":"constructor"}'],
    ['prototype topic toString', '{"type":"explore","topic":"toString"}'],
    ['expression topic', '{"type":"explore","topic":"expression"}'],
    [
      'extra top-level formula',
      '{"type":"explore","topic":"pythagorean","formula":"a + b"}',
    ],
    [
      'extra param',
      '{"type":"explore","topic":"pythagorean","initial":{"a":3,"c":1}}',
    ],
    [
      '__proto__ param',
      '{"type":"explore","topic":"pythagorean","initial":{"a":3,"__proto__":5}}',
    ],
    [
      'fractional param',
      '{"type":"explore","topic":"pythagorean","initial":{"a":3.5}}',
    ],
    [
      'string param',
      '{"type":"explore","topic":"pythagorean","initial":{"a":"3"}}',
    ],
    [
      'non-finite param',
      '{"type":"explore","topic":"pythagorean","initial":{"a":1e999}}',
    ],
    [
      'pythagorean a below range',
      '{"type":"explore","topic":"pythagorean","initial":{"a":0}}',
    ],
    [
      'pythagorean a above range',
      '{"type":"explore","topic":"pythagorean","initial":{"a":13}}',
    ],
    [
      'pythagorean b above range',
      '{"type":"explore","topic":"pythagorean","initial":{"b":13}}',
    ],
    [
      'circle r below range',
      '{"type":"explore","topic":"circle-area","initial":{"r":0}}',
    ],
    [
      'circle r above range',
      '{"type":"explore","topic":"circle-area","initial":{"r":13}}',
    ],
    [
      'ideal-gas n above range',
      '{"type":"explore","topic":"ideal-gas","initial":{"n":11}}',
    ],
    [
      'ideal-gas t below range',
      '{"type":"explore","topic":"ideal-gas","initial":{"t":199}}',
    ],
    [
      'ideal-gas t above range',
      '{"type":"explore","topic":"ideal-gas","initial":{"t":601}}',
    ],
    [
      'ideal-gas v below range',
      '{"type":"explore","topic":"ideal-gas","initial":{"v":4}}',
    ],
    [
      'ideal-gas v above range',
      '{"type":"explore","topic":"ideal-gas","initial":{"v":101}}',
    ],
  ];

  for (const [name, source] of invalid) {
    assert.equal(parseVisualSpec(source), null, `${name} should be rejected`);
  }
});

test('calculateExplore evaluates each topic formula', () => {
  const pythagorean = explore({
    type: 'explore',
    topic: 'pythagorean',
    initial: { a: 6, b: 8 },
  });
  assert.ok(pythagorean?.type === 'explore');
  near(calculateExplore(pythagorean.topic, pythagorean.initial), Math.hypot(6, 8));

  const circle = explore({
    type: 'explore',
    topic: 'circle-area',
    initial: { r: 2 },
  });
  assert.ok(circle?.type === 'explore');
  near(calculateExplore(circle.topic, circle.initial), Math.PI * 2 ** 2);

  const gas = explore({
    type: 'explore',
    topic: 'ideal-gas',
    initial: { n: 2, t: 400, v: 10 },
  });
  assert.ok(gas?.type === 'explore');
  near(
    calculateExplore(gas.topic, gas.initial),
    (2 * 8.314462618 * 400) / 10,
  );
});

test('parseAssistantMarkdown turns valid fences into visuals and keeps invalid ones inert', () => {
  const valid = 'Before\n\n```ai-visual\n{"type":"explore","topic":"pythagorean"}\n```\n\nAfter\n';
  const validSegments = parseAssistantMarkdown(valid);
  const visualSegment = validSegments.find((segment) => segment.kind === 'visual');
  assert.ok(visualSegment?.kind === 'visual');
  assert.equal(visualSegment.visual.type, 'explore');
  assert.equal(visualSegment.visual.topic, 'pythagorean');

  const invalid = '```ai-visual\n{"type":"explore","topic":"constructor"}\n```';
  const invalidSegments = parseAssistantMarkdown(invalid);
  assert.ok(invalidSegments.length > 0);
  assert.ok(invalidSegments.every((segment) => segment.kind !== 'visual'));
  assert.ok(invalidSegments.some((segment) => segment.kind === 'markdown'));
  const invalidHtml = invalidSegments
    .map((segment) => (segment.kind === 'markdown' ? segment.html : ''))
    .join('');
  assert.match(
    invalidHtml,
    /<div data-assistant-code-block="0"><\/div>/,
    'the invalid fence keeps an inert code slot',
  );
  assert.ok(
    !invalidHtml.includes('constructor'),
    'no source text is encoded into the placeholder HTML',
  );
  const invalidBlocks = invalidSegments.flatMap((segment) =>
    segment.kind === 'markdown' ? segment.codeBlocks ?? [] : [],
  );
  assert.deepEqual(invalidBlocks, [
    { text: '{"type":"explore","topic":"constructor"}\n', language: 'ai-visual' },
  ]);
});