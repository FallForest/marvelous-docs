import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAssistantMarkdown } from '../src/lib/ai/markdown.ts'
import { parseVisualSpec, visualDocumentContent } from '../src/lib/ai/visual.ts'
import { appendInlineCitations } from '../src/lib/ai/citations.ts'

/**
 * The assistant renderer is the trust boundary between model output and
 * dangerouslySetInnerHTML. These cases pin the regressions that are easy to
 * reintroduce: math must render only when its delimiters are closed, "$10" is
 * currency rather than math, code stays literal, and neither Markdown markup
 * nor KaTeX macros can create an external link or image. The visual half pins
 * the line-chart domain that a bar-only chart share used to hide.
 */

function render(source: string): string {
  return parseAssistantMarkdown(source)
    .map((segment) => (segment.kind === 'markdown' ? segment.html : ''))
    .join('')
}

/** Every code slot carried by an answer, in segment and render order. */
function codeBlocks(source: string) {
  return parseAssistantMarkdown(source).flatMap((segment) =>
    segment.kind === 'markdown' ? segment.codeBlocks ?? [] : [])
}

const mathCount = (html: string): number => (html.match(/<math[\s>]/g) || []).length

function lineVisual(source: string) {
  const visual = parseVisualSpec(source)
  if (!visual || visual.type !== 'line') assert.fail('expected a line visual: ' + source)
  return visual
}

const points = (values: unknown[]) => values.map((value, index) => ({ label: 'P' + index, value }))
const lineJson = (items: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'line', title: '趋势', items, ...extra })

test('document offsets reuse the safe paragraph placement without changing tables or code', () => {
  const markdown = '第一份资料。补充。\n\n| 标题 |\n| --- |\n| 表格内容 |\n\n```js\nconsole.log(1)\n```\n\n第二段结论。'
  const positionAfter = (text: string) => markdown.indexOf(text) + text.length
  const first = { documentId: 'first', href: 'https://app.example/?doc=first' }
  const second = { documentId: 'second', href: 'https://app.example/?doc=second' }
  const rendered = appendInlineCitations(markdown, [], [
    first,
    { ...second, citationOffsets: ['第一份资料。', '补充。', '表格内容', 'console.log(1)', '第二段结论。'].map(positionAfter) },
  ])
  const link = '[文档 2](' + second.href + ')'
  assert.equal(rendered.split(link).length - 1, 2)
  assert.ok(rendered.startsWith('第一份资料。补充。 ' + link))
  assert.ok(rendered.endsWith('第二段结论。 ' + link))
  assert.ok(rendered.includes('| 表格内容 |\n\n```js\nconsole.log(1)\n```'))
})

test('one visual roundtrips through an editable ai-visual code block', () => {
  const inputs = [
    { type: 'flow', title: '流程', steps: ['开始', '结束'] },
    { type: 'bar', title: '柱状', items: [{ label: '甲', value: 3 }] },
    { type: 'line', title: '趋势', items: [{ label: '甲', value: -1 }, { label: '乙', value: 2 }] },
    { type: 'pie', title: '占比', items: [{ label: '甲', value: 1 }, { label: '乙', value: 2 }] },
    { type: 'scatter', title: '关系', xLabel: 'x', yLabel: 'y', items: [{ label: '甲', x: 1, y: 2 }, { label: '乙', x: 2, y: 3 }] },
    { type: 'tree', title: '结构', root: { label: '根', children: [{ label: '叶' }] } },
    { type: 'explore', title: '勾股', topic: 'pythagorean', initial: { a: 6, b: 8 } },
  ]

  for (const input of inputs) {
    const visual = parseVisualSpec(JSON.stringify(input))
    assert.ok(visual, `expected valid ${input.type} visual`)
    const content = visualDocumentContent(visual)
    const nodes = content.doc.content as Array<Record<string, any>>
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].type, 'codeBlock')
    assert.deepEqual(nodes[0].attrs, { language: 'ai-visual' })
    const serialized = nodes[0].content[0].text as string
    assert.deepEqual(parseVisualSpec(serialized), visual, `${input.type} keeps its validated shape`)
  }
})

test('closed inline \\(...\\) renders KaTeX MathML', () => {
  const html = render(String.raw`欧拉恒等式 \(e^{i\pi}+1=0\) 与 \(x^2\)。`)
  assert.equal(mathCount(html), 2, 'each closed formula becomes one MathML root')
  assert.ok(!html.includes(String.raw`\(x^2\)`), 'the delimiters are consumed')
})

test('multi-line \\[...\\] and $$...$$ render display MathML', () => {
  const html = render([
    '前文。',
    '',
    String.raw`\[`,
    String.raw`\int_0^1 x^2\,dx`,
    String.raw`\]`,
    '',
    '后文。',
    '',
    '$$',
    'a^2+b^2=c^2',
    '$$',
  ].join('\n'))
  assert.equal(mathCount(html), 2, 'both block formulas become MathML')
  assert.ok(!html.includes('$$'), 'dollar delimiters never leak as text')
  assert.ok(!html.includes(String.raw`\[`), 'bracket delimiters never leak as text')
  assert.match(html, /display="block"|katex-display/, 'block math is display math')
})

test('an unclosed streaming formula stays literal text', () => {
  const cases: Array<[string, string]> = [
    ['inline', String.raw`推导 \(x^2`],
    ['bracket block', String.raw`\[` + '\nx^2'],
    ['dollar block', '$$\nx^2'],
  ]
  for (const [name, source] of cases) {
    const html = render(source)
    assert.equal(mathCount(html), 0, name + ': unclosed math must not render')
    assert.ok(html.includes('x^2'), name + ': the source text stays visible')
  }
})

test('"$10 and $20" stays literal currency rather than math', () => {
  for (const source of ['$10 and $20', '价格是 $10，优惠 $20。', '总共 $10']) {
    const html = render(source)
    assert.equal(mathCount(html), 0, 'no formula from ' + source)
  }
  assert.ok(render('$10 and $20').includes('$10 and $20'))
})

test('inline and fenced code keep delimiters and markup literal', () => {
  const source = [
    '内联 `' + String.raw`\(x^2\)` + '` 和 `' + '<b>raw</b>' + '`。',
    '',
    '```ts',
    String.raw`const f = \(a + b\)`,
    '<img src=x onerror=alert(1)>',
    '```',
  ].join('\n')
  const html = render(source)
  const [fence] = codeBlocks(source)
  assert.equal(mathCount(html), 0, 'code is never parsed as math')
  assert.ok(html.includes(String.raw`\(x^2\)`), 'inline code text is untouched')
  assert.ok(html.includes('&lt;b&gt;raw&lt;/b&gt;'), 'inline code markup is escaped')
  assert.match(html, /<div data-assistant-code-block="0"><\/div>/, 'the fence becomes one inert slot')
  assert.ok(!html.includes('ai-code-block'), 'the old figure renderer is gone')
  assert.equal(fence?.language, 'ts', 'the language travels as plain metadata')
  assert.equal(
    fence?.text,
    String.raw`const f = \(a + b\)` + '\n<img src=x onerror=alert(1)>\n',
    'the fence text is carried verbatim, not escaped into HTML',
  )
  assert.ok(!html.includes('<img') && !html.includes('onerror'), 'the source never reaches the HTML')
  assert.ok(!html.includes('&lt;img'), 'nor is it encoded into the placeholder')
})

test('Markdown and raw markup from the model cannot emit elements', () => {
  const html = render([
    '<img src=x onerror=alert(1)> <script>alert(1)</script>',
    '',
    '[点我](javascript:alert(1))',
    '',
    '![像素](https://evil.example/pixel.png)',
  ].join('\n'))
  assert.ok(!html.includes('<img') && !html.includes('<script'), 'raw markup stays text')
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(!/href\s*=\s*["']?javascript:/i.test(html), 'a javascript: href never survives')
  assert.ok(!html.includes('evil.example'), 'a Markdown image is dropped, not fetched')
  assert.ok(html.includes('点我'), 'link text still renders')
})

test('untrusted KaTeX \\href and \\includegraphics cannot emit external links or images', () => {
  const cases = [
    String.raw`\(\href{https://evil.example/steal}{点我}\)`,
    String.raw`\(\href{javascript:alert(1)}{点我}\)`,
    String.raw`\(\includegraphics{https://evil.example/pixel.png}\)`,
  ]
  for (const source of cases) {
    const html = render(source)
    assert.ok(!html.includes('<img'), 'no image element: ' + source)
    assert.ok(
      !/\b(?:href|src)\s*=\s*["']?(?:https?:|javascript:|data:)/i.test(html),
      'untrusted URL never reaches an attribute: ' + source,
    )
  }
})

test('a Markdown table renders once inside the fixed figure with alignments intact', () => {
  const html = render([
    '| 名称 | 数量 | 备注 |',
    '| :--- | :---: | ---: |',
    '| 苹果 | 3 | 脆 |',
    '| 香蕉 | 12 | 甜 |',
  ].join('\n'))
  assert.equal((html.match(/<figure class="ai-answer-table">/g) || []).length, 1)
  assert.equal((html.match(/<table>/g) || []).length, 1)
  assert.equal((html.match(/data-ai-table-action="copy"/g) || []).length, 1)
  assert.equal((html.match(/data-ai-table-action="expand"/g) || []).length, 1)
  assert.match(html, /<figure class="ai-answer-table"><div class="ai-answer-table-toolbar" role="group" aria-label="表格操作"><button type="button" data-ai-table-action="copy">复制表格<\/button><button type="button" data-ai-table-action="expand" aria-haspopup="dialog">展开表格<\/button><\/div><div class="ai-answer-table-scroll" tabindex="0" role="region" aria-label="表格内容">\s*<table>/)
  assert.match(html, /<\/table>\s*<\/div><\/figure>/)
  assert.match(html, /<th style="text-align:left" scope="col">名称<\/th>/)
  assert.match(html, /<th style="text-align:center" scope="col">数量<\/th>/)
  assert.match(html, /<th style="text-align:right" scope="col">备注<\/th>/)
  assert.ok(!html.includes('data-assistant-code-block'), 'a table is not a code block')
})

test('raw model button markup stays escaped text rather than real table controls', () => {
  const html = render([
    '| 操作 |',
    '| --- |',
    '| <button type="button" data-ai-table-action="copy">伪造</button> |',
  ].join('\n'))
  assert.ok(html.includes('&lt;button type=&quot;button&quot; data-ai-table-action=&quot;copy&quot;&gt;伪造&lt;/button&gt;'))
  assert.equal((html.match(/<button /g) || []).length, 2, 'only the two toolbar buttons are real')
  assert.equal((html.match(/data-ai-table-action="copy"/g) || []).length, 1, 'escaped text never becomes an attribute')
})

test('a fenced Markdown table stays literal code and never becomes table UI', () => {
  const source = ['```md', '| A | B |', '| :- | -: |', '| 1 | 2 |', '```'].join('\n')
  const html = render(source)
  const [fence] = codeBlocks(source)
  assert.match(html, /<div data-assistant-code-block="0"><\/div>/)
  assert.deepEqual(fence, { text: '| A | B |\n| :- | -: |\n| 1 | 2 |\n', language: 'md' })
  assert.ok(!html.includes('ai-answer-table'))
  assert.equal((html.match(/<table>/g) || []).length, 0)
  assert.ok(!html.includes('| A | B |'), 'the fence source is only in the typed slot')
})

test('a hostile fence info string becomes a bounded plain language', () => {
  const source = ['```ts"><img src=x onerror=alert(1)', 'x', '```'].join('\n')
  const html = render(source)
  const [fence] = codeBlocks(source)
  assert.equal(fence?.text, 'x\n')
  assert.ok(fence && /^[A-Za-z0-9+#._-]*$/.test(fence.language), 'the language is a plain token')
  assert.ok((fence?.language.length ?? 0) <= 32, 'the chip label is bounded')
  assert.ok(!html.includes('<img') && !html.includes('onerror'), 'no info-string markup reaches HTML')
  assert.ok(!html.includes('&quot;'), 'no attribute-encoded fragment either')

  const long = '```' + 'y'.repeat(200) + '\nx\n```'
  assert.equal(codeBlocks(long)[0]?.language.length, 32, 'an oversized language is clipped')
})

test('ordered lists and quotes keep their structure around fenced and indented code', () => {
  const source = [
    '1. 第一步',
    '',
    '   ```ts',
    '   const a = 1',
    '   ```',
    '',
    '2. 第二步',
    '',
    '   > 引用：',
    '   >',
    '   >     const b = 2',
  ].join('\n')
  const html = render(source)
  assert.match(html, /<ol>/, 'the ordered list survives')
  assert.match(html, /<blockquote>/, 'the quote survives')
  assert.equal((html.match(/<div data-assistant-code-block="\d+"><\/div>/g) || []).length, 2)
  assert.ok(
    html.indexOf('data-assistant-code-block="0"') < html.indexOf('data-assistant-code-block="1"'),
    'slots are numbered in render order',
  )
  assert.deepEqual(codeBlocks(source), [
    { text: 'const a = 1\n', language: 'ts' },
    { text: 'const b = 2\n', language: '' },
  ], 'the indented block has no language and keeps its de-indented text')
  assert.ok(!html.includes('const a = 1') && !html.includes('const b = 2'))
})

test('tables around an ai-visual fence keep segmentation and one shell each', () => {
  const segments = parseAssistantMarkdown([
    '| A | B |',
    '| - | - |',
    '| 1 | 2 |',
    '',
    '```ai-visual',
    lineJson(points([1, 2])),
    '```',
    '',
    '| C | D |',
    '| - | - |',
    '| 3 | 4 |',
  ].join('\n'))
  assert.deepEqual(segments.map((segment) => segment.kind), ['markdown', 'visual', 'markdown'])
  const [before, visual, after] = segments
  if (before.kind !== 'markdown' || visual.kind !== 'visual' || after.kind !== 'markdown') {
    assert.fail('expected markdown / visual / markdown segments')
  }
  assert.equal(visual.visual.type, 'line')
  assert.equal(before.codeBlocks, undefined, 'a chunk without code has no code metadata')
  assert.equal(after.codeBlocks, undefined)
  assert.equal((before.html.match(/<figure class="ai-answer-table">/g) || []).length, 1)
  assert.equal((after.html.match(/<figure class="ai-answer-table">/g) || []).length, 1)
  assert.ok(before.html.includes('<td>1</td>'))
  assert.ok(after.html.includes('<td>3</td>'))
})

test('line visuals accept two to sixteen finite signed values and a unit', () => {
  const two = lineVisual(lineJson(points([-1.5, 2])))
  assert.deepEqual(two.items, [
    { label: 'P0', value: -1.5 },
    { label: 'P1', value: 2 },
  ])
  assert.equal(two.unit, undefined)

  const withUnit = lineVisual(lineJson(points([-3, 0, 4.25]), { unit: '℃' }))
  assert.equal(withUnit.unit, '℃')
  assert.deepEqual(withUnit.items.map((item) => item.value), [-3, 0, 4.25])

  const sixteen = lineVisual(lineJson(points(Array.from({ length: 16 }, (_, index) => index - 8))))
  assert.equal(sixteen.items.length, 16)
  assert.deepEqual(
    sixteen.items.map((item) => item.value),
    Array.from({ length: 16 }, (_, index) => index - 8),
  )
})

test('line visuals reject one point, seventeen points, numeric strings and Infinity', () => {
  for (const source of [
    lineJson(points([1])),
    lineJson(points(Array.from({ length: 17 }, (_, index) => index))),
    lineJson([{ label: 'A', value: 1 }, { label: 'B', value: '5' }]),
  ]) {
    assert.equal(parseVisualSpec(source), null, 'rejects ' + source)
  }
  const infinite = '{"type":"line","title":"趋势","items":[{"label":"A","value":1},{"label":"B","value":1e999}]}'
  assert.equal(parseVisualSpec(infinite), null, 'Infinity is not a finite value')
  const negativeInfinite = '{"type":"line","title":"趋势","items":[{"label":"A","value":1},{"label":"B","value":-1e999}]}'
  assert.equal(parseVisualSpec(negativeInfinite), null)
})

test('bar visuals still reject negatives while positive bars parse', () => {
  const negative = JSON.stringify({
    type: 'bar',
    title: '销量',
    items: [{ label: 'A', value: 1 }, { label: 'B', value: -1 }],
  })
  assert.equal(parseVisualSpec(negative), null)
  const positive = parseVisualSpec(JSON.stringify({
    type: 'bar',
    title: '销量',
    items: [{ label: 'A', value: 1 }, { label: 'B', value: 2 }],
  }))
  assert.ok(positive && positive.type === 'bar', 'positive bars are still valid')
})

function pieVisual(source: string) {
  const visual = parseVisualSpec(source)
  if (!visual || visual.type !== 'pie') assert.fail('expected a pie visual: ' + source)
  return visual
}

function scatterVisual(source: string) {
  const visual = parseVisualSpec(source)
  if (!visual || visual.type !== 'scatter') assert.fail('expected a scatter visual: ' + source)
  return visual
}

const pieJson = (items: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'pie', title: '占比', items, ...extra })

const scatterBase = {
  type: 'scatter',
  title: '相关性',
  xLabel: '温度 ℃',
  yLabel: '销量 件',
  items: [
    { label: '甲', x: 1, y: 2 },
    { label: '乙', x: 3, y: 4 },
  ],
}
const scatterJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ ...scatterBase, ...overrides })

test('pie visuals accept two to eight slices, keeping source order and the unit', () => {
  const ordered = [
    { label: '北美', value: 12 },
    { label: '欧洲', value: 40 },
    { label: '亚太', value: 3 },
    { label: '拉美', value: 25.5 },
    { label: '非洲', value: 0.5 },
    { label: '中东', value: 18 },
    { label: '大洋洲', value: 0.125 },
    { label: '南极', value: 7 },
  ]
  const eight = pieVisual(pieJson(ordered))
  assert.deepEqual(eight.items, ordered, 'source order survives, slices are never sorted')

  const two = pieVisual(pieJson(ordered.slice(0, 2), { unit: '%' }))
  assert.equal(two.items.length, 2, 'two slices are the minimum split')
  assert.deepEqual(two.items.map((item) => item.value), [12, 40])
  assert.equal(two.unit, '%', 'the optional unit is echoed verbatim')
  assert.equal(pieVisual(pieJson(ordered.slice(0, 2))).unit, undefined, 'an omitted unit stays undefined')
})

test('pie visuals allow a zero beside a positive and keep a tiny positive intact', () => {
  const tiny = 1e-9
  const visual = pieVisual(pieJson([
    { label: '零', value: 0 },
    { label: '微', value: tiny },
    { label: '主', value: 5 },
  ]))
  assert.deepEqual(visual.items, [
    { label: '零', value: 0 },
    { label: '微', value: tiny },
    { label: '主', value: 5 },
  ], 'a zero slice is kept in place rather than dropped')
  assert.equal(visual.items[1].value, tiny, 'a tiny positive keeps its exact magnitude')
  assert.ok(visual.items[1].value > 0)
})

test('pie visuals reject all-zero, negative and out-of-range slice counts', () => {
  const cases: Array<[string, string]> = [
    ['one slice', pieJson(points([5]))],
    ['nine slices', pieJson(points(Array.from({ length: 9 }, (_, index) => index + 1)))],
    ['all zero', pieJson(points([0, 0]))],
    ['eight zeros', pieJson(points(Array.from({ length: 8 }, () => 0)))],
    ['negative beside positive', pieJson(points([3, -1]))],
    ['all negative', pieJson(points([-3, -1]))],
  ]
  for (const [name, source] of cases) {
    assert.equal(parseVisualSpec(source), null, name + ' cannot be drawn as a pie')
  }
})

test('scatter visuals accept signed coordinates in source order with exact labels', () => {
  const rows = [
    { label: '周一', x: -3.5, y: 12 },
    { label: '周二', x: 0, y: -0.25 },
    { label: '周三', x: 8, y: 40 },
    { label: '上限', x: 1_000_000_000_000, y: -1_000_000_000_000 },
  ]
  const visual = scatterVisual(scatterJson({ items: rows }))
  assert.equal(visual.xLabel, '温度 ℃')
  assert.equal(visual.yLabel, '销量 件')
  assert.deepEqual(visual.items, rows, 'points keep source order and signed values')
  assert.deepEqual(visual.items.map((item) => item.label), ['周一', '周二', '周三', '上限'])

  assert.equal(scatterVisual(scatterJson()).items.length, 2, 'two points are valid')
  const sixteen = scatterVisual(scatterJson({
    items: Array.from({ length: 16 }, (_, index) => ({ label: 'P' + index, x: index - 8, y: 16 - index })),
  }))
  assert.equal(sixteen.items.length, 16)
})

test('scatter visuals reject missing axis labels, bad coordinates and bad counts', () => {
  const cases: Array<[string, string]> = [
    ['missing xLabel', scatterJson({ xLabel: undefined })],
    ['missing yLabel', scatterJson({ yLabel: undefined })],
    ['blank axis label', scatterJson({ xLabel: '   ' })],
    ['string x', scatterJson({ items: [{ label: '甲', x: '1', y: 2 }, { label: '乙', x: 3, y: 4 }] })],
    ['null y', scatterJson({ items: [{ label: '甲', x: 1, y: null }, { label: '乙', x: 3, y: 4 }] })],
    ['x beyond range', scatterJson({ items: [{ label: '甲', x: 1_000_000_000_001, y: 2 }, { label: '乙', x: 3, y: 4 }] })],
    ['y below range', scatterJson({ items: [{ label: '甲', x: 1, y: 2 }, { label: '乙', x: 3, y: -1_000_000_000_001 }] })],
    ['one point', scatterJson({ items: [{ label: '甲', x: 1, y: 2 }] })],
    ['seventeen points', scatterJson({
      items: Array.from({ length: 17 }, (_, index) => ({ label: 'P' + index, x: index, y: index })),
    })],
  ]
  for (const [name, source] of cases) {
    assert.equal(parseVisualSpec(source), null, name + ' is rejected')
  }
  // Infinity cannot round-trip through JSON.stringify, so it is written literally.
  const infinite = '{"type":"scatter","title":"相关性","xLabel":"温度","yLabel":"销量","items":[{"label":"甲","x":1,"y":2},{"label":"乙","x":1e999,"y":4}]}'
  assert.equal(parseVisualSpec(infinite), null, 'an infinite coordinate is rejected')
  const infiniteY = '{"type":"scatter","title":"相关性","xLabel":"温度","yLabel":"销量","items":[{"label":"甲","x":1,"y":2},{"label":"乙","x":3,"y":-1e999}]}'
  assert.equal(parseVisualSpec(infiniteY), null)
})

test('bar visuals carry an optional unit verbatim', () => {
  const items = [{ label: '甲', value: 1 }, { label: '乙', value: 2.5 }]
  const withUnit = parseVisualSpec(JSON.stringify({ type: 'bar', title: '销量', unit: '件', items }))
  if (!withUnit || withUnit.type !== 'bar') assert.fail('expected a bar visual with a unit')
  assert.equal(withUnit.unit, '件')
  assert.deepEqual(withUnit.items, items)

  const withoutUnit = parseVisualSpec(JSON.stringify({ type: 'bar', title: '销量', items }))
  if (!withoutUnit || withoutUnit.type !== 'bar') assert.fail('expected a bar visual without a unit')
  assert.equal(withoutUnit.unit, undefined, 'an omitted unit is not fabricated')
})
