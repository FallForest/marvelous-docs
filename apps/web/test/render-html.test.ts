import test from 'node:test'
import assert from 'node:assert/strict'
import { renderDocHTML, renderDocPresentation } from '../src/lib/export/render-html'

const p = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })

test('public tables have a keyboard-focusable scroll surface, not present in static HTML', () => {
  const node = { type: 'table', content: [{ type: 'tableRow', content: [
    { type: 'tableHeader', content: [p('Revenue')] },
    { type: 'tableCell', content: [p('128,437.00')] },
  ] }] }
  const table = '<table><tr><th><p>Revenue</p></th><td><p>128,437.00</p></td></tr></table>'
  assert.equal(renderDocHTML(node), table)
  const { html, visuals } = renderDocPresentation(node)
  assert.deepEqual(visuals, [])
  assert.equal(html, '<div class="shared-table-scroll" role="region" aria-label="文档表格" tabindex="0">' + table + '</div>')
})
test('static and live HTML preserve spans on both table cell types', () => {
  const table = { type: 'table', content: [
    { type: 'tableRow', content: [
      { type: 'tableHeader', attrs: { rowspan: 2 }, content: [p('Category')] },
      { type: 'tableHeader', attrs: { colspan: 2 }, content: [p('Quarter')] },
    ] },
    { type: 'tableRow', content: [
      { type: 'tableCell', attrs: { colspan: 2, rowspan: 3, colwidth: [100, 100] }, content: [p('Results')] },
    ] },
  ] }
  const node = { type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Report' }] },
    table,
  ] }
  const grid = '<table><tr><th rowspan="2"><p>Category</p></th><th colspan="2"><p>Quarter</p></th></tr>'
    + '<tr><td colspan="2" rowspan="3"><p>Results</p></td></tr></table>'
  assert.equal(renderDocHTML(node), '<h2>Report</h2>' + grid)
  const publicView = renderDocPresentation(node)
  assert.match(publicView.html, /^<h2>Report<\/h2><div class="shared-table-scroll"/)
  assert.ok(publicView.html.endsWith(grid + '</div>'))
  assert.deepEqual(publicView.visuals, [])
})

test('table spans omit defaults and malformed values and accept native upper bounds independently', () => {
  function render(attrs: Record<string, unknown>, type = 'tableCell') {
    return renderDocHTML({ type, attrs, content: [p('Cell')] })
  }
  for (const value of [undefined, null, 1, 0, -1, 1.5, '2', true, [], {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(render({ colspan: value, rowspan: value }), '<td><p>Cell</p></td>')
  }
  assert.equal(render({ colspan: 1001, rowspan: 3 }, 'tableHeader'), '<th rowspan="3"><p>Cell</p></th>')
  assert.equal(render({ colspan: 2, rowspan: 65535 }), '<td colspan="2"><p>Cell</p></td>')
  assert.equal(render({ colspan: 1000, rowspan: 65534 }), '<td colspan="1000" rowspan="65534"><p>Cell</p></td>')
})

const task = (checked: unknown, content: Record<string, unknown>[] = [p('任务')]) => ({ type: 'taskItem', attrs: { checked }, content })
const list = (...content: Record<string, unknown>[]) => ({ type: 'taskList', content })

test('static task items preserve true, false and missing completion as disabled native checkboxes', () => {
  for (const checked of [true, false, undefined]) {
    const node = checked === undefined ? { type: 'taskItem', content: [p('缺省任务')] } : task(checked)
    const html = renderDocHTML(list(node))
    assert.equal((html.match(/type="checkbox"/g) || []).length, 1)
    assert.match(html, /<input type="checkbox" disabled(?: checked)? aria-label="任务完成状态">/)
    assert.equal(/disabled checked/.test(html), checked === true)
    assert.ok(html.includes('data-checked="' + String(checked === true) + '"'))
    assert.ok(!html.includes('contenteditable') && !html.includes('onclick') && !html.includes('tabindex'))
  }
})

test('nested task state is preserved independently of the parent and sibling items', () => {
  const html = renderDocHTML(list(
    task(true, [p('父任务'), list(task(false, [p('子任务未完成')]), task(true, [p('子任务已完成')]))]),
    task(false, [p('同级任务')]),
  ))
  assert.deepEqual([...html.matchAll(/data-checked="(true|false)"/g)].map(match => match[1]), ['true', 'false', 'true', 'false'])
  assert.equal((html.match(/type="checkbox" disabled/g) || []).length, 4)
  assert.equal((html.match(/disabled checked/g) || []).length, 2)
  assert.match(html, /<div class="task-item-content"><p>父任务<\/p><ul class="task-list">/)
  assert.match(html, /子任务已完成<\/p><\/div><\/li><\/ul><\/div><\/li>/)
})

test('only a boolean true creates checked state and task text remains escaped', () => {
  for (const value of ['true', 'checked" onclick="alert(1)', 1, null, {}]) {
    const html = renderDocHTML(list(task(value, [p('<img src=x onerror=alert(1)>')])))
    assert.ok(!html.includes('disabled checked'))
    assert.match(html, /data-checked="false"/)
    assert.ok(!html.includes('onclick') && !html.includes('<img'))
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  }
})

test('static task HTML contains document semantics without hand-drawn UI assets or editor classes', () => {
  const html = renderDocHTML(list(task(true)))
  assert.ok(!html.includes('/art/') && !html.includes('tiptap-content') && !html.includes('shared-readonly'))
  assert.match(html, /^<ul class="task-list">/)
})

const visualCode = (source: string) => ({
  type: 'codeBlock',
  attrs: { language: 'ai-visual' },
  content: [{ type: 'text', text: source }],
})
const barVisual = (title: string) => JSON.stringify({
  type: 'bar',
  title,
  items: [{ label: '一月', value: 3 }, { label: '二月', value: 5 }],
})

test('a validated ai-visual becomes a typed block and an inert numeric slot', () => {
  const source = barVisual('季度 <收入>')
  const presentation = renderDocPresentation({ type: 'doc', content: [visualCode(source)] })
  assert.equal(presentation.html, '<div data-document-visual="0"></div>')
  assert.equal(presentation.visuals.length, 1)
  assert.deepEqual(presentation.visuals[0], {
    type: 'bar',
    title: '季度 <收入>',
    items: [{ label: '一月', value: 3 }, { label: '二月', value: 5 }],
  })
  // Only the numeric slot index is markup; no source or title is echoed.
  assert.ok(!presentation.html.includes('ai-visual'))
  assert.ok(!presentation.html.includes('季度') && !presentation.html.includes('一月'))
  assert.ok(!presentation.html.includes('<script'))
})

test('visuals nested in other blocks are collected in document order', () => {
  const presentation = renderDocPresentation({
    type: 'doc',
    content: [
      visualCode(barVisual('外层')),
      {
        type: 'blockquote',
        content: [p('引用'), visualCode(barVisual('内层'))],
      },
    ],
  })
  assert.equal(presentation.visuals.length, 2)
  assert.equal(presentation.visuals[0].title, '外层')
  assert.equal(presentation.visuals[1].title, '内层')
  assert.equal(presentation.html.match(/data-document-visual="(\d)"/g)?.join(','), 'data-document-visual="0",data-document-visual="1"')
  // The slot keeps its document nesting rather than escaping the blockquote.
  assert.match(presentation.html, /<blockquote><p>引用<\/p><div data-document-visual="1"><\/div><\/blockquote>/)
})

test('an invalid ai-visual stays escaped code and creates no slot or visual', () => {
  const raw = '{"type":"bar","title":"<script>alert(1)</script>","items":[]}'
  for (const source of [raw, 'not json', '{"type":"unknown"}']) {
    const presentation = renderDocPresentation({ type: 'doc', content: [visualCode(source), p('后文')] })
    assert.deepEqual(presentation.visuals, [])
    assert.ok(!presentation.html.includes('data-document-visual'))
    assert.match(presentation.html, /^<pre><code>/)
    assert.match(presentation.html, /<\/code><\/pre><p>后文<\/p>$/)
    assert.ok(!presentation.html.includes('<script>'))
  }
})

test('ordinary renderDocHTML treats ai-visual as a normal escaped code block', () => {
  const source = barVisual('未启用')
  const html = renderDocHTML({ type: 'doc', content: [visualCode(source)] })
  assert.equal(html, '<pre><code>' + source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') + '</code></pre>')
  assert.ok(!html.includes('data-document-visual'))
})

test('heading levels are coerced to a safe integer 1..6 before entering tags', () => {
  const heading = (level: unknown) => renderDocHTML({ type: 'heading', attrs: { level }, content: [{ type: 'text', text: '标题' }] })
  assert.equal(heading(3), '<h3>标题</h3>')
  assert.equal(heading(9), '<h6>标题</h6>')
  assert.equal(heading(0), '<h1>标题</h1>')
  assert.equal(heading(-4), '<h1>标题</h1>')
  assert.equal(heading(2.9), '<h2>标题</h2>')
  assert.equal(heading(undefined), '<h1>标题</h1>')
  for (const level of ['</h1><script>alert(1)</script>', NaN, Infinity]) {
    const html = heading(level)
    assert.equal(html, '<h1>标题</h1>')
    assert.ok(!html.includes('script'))
  }
})

const mathInline = (latex: unknown) => ({ type: 'mathInline', attrs: { latex } })
const mathBlock = (latex: unknown) => ({ type: 'mathBlock', attrs: { latex } })
const image = (attrs: Record<string, unknown>) => ({ type: 'image', attrs })

test('static image output stays a bare img with safe width and alignment attributes', () => {
  const html = renderDocHTML(image({
    src: '/uploads/a.png',
    alt: '图 <x> "引号"',
    width: '35%',
    textAlign: 'center',
  }))
  assert.equal(
    html,
    '<img src="/uploads/a.png" alt="图 &lt;x&gt; &quot;引号&quot;" width="35%" data-align="center" loading="lazy">',
  )
  assert.ok(!html.includes('<button') && !html.includes('data-document-image-preview'))
})

test('legacy numeric and px image widths are normalized, while unsafe widths are ignored', () => {
  for (const width of ['640', '640px']) {
    const html = renderDocHTML(image({ src: '/a.png', alt: 'a', width }))
    assert.ok(html.includes(' width="640"'), 'kept ' + width)
  }
  for (const width of ['0', '-10', '600.5', '10001', '50%', '1e3', '10em', 'calc(100% - 1px)', '35%;background:red']) {
    const html = renderDocHTML(image({ src: '/a.png', alt: 'a', width }))
    assert.equal(html, '<img src="/a.png" alt="a" loading="lazy">', 'dropped ' + width)
  }
})

test('only the closed alignment set reaches static image markup', () => {
  for (const textAlign of ['left', 'center', 'right']) {
    assert.match(renderDocHTML(image({ src: '/a.png', alt: 'a', textAlign })), new RegExp('data-align="' + textAlign + '"'))
  }
  for (const textAlign of ['justify', 'LEFT', 'center;position:fixed', 'url(x)', 1, null]) {
    assert.ok(!renderDocHTML(image({ src: '/a.png', alt: 'a', textAlign })).includes('data-align'), 'dropped ' + String(textAlign))
  }
})

test('the live public reader wraps images in a fixed-marker preview button', () => {
  const presentation = renderDocPresentation({
    type: 'doc',
    content: [
      image({ src: '/uploads/a.png', alt: '第一张图', width: '60%', textAlign: 'right' }),
      image({ src: 'https://example.com/b.png?x=1&y=2', alt: '第二张 & 图' }),
      image({ src: 'javascript:alert(1)', alt: '被丢弃的图' }),
    ],
  })

  assert.deepEqual(presentation.visuals, [])
  assert.equal((presentation.html.match(/data-document-image-preview/g) || []).length, 2)
  // The button is only a marker around the real image; source and alt stay
  // escaped text, never an executable URL.
  assert.match(presentation.html, /^<button type="button" class="document-image-preview" data-document-image-preview data-width="60" data-align="right" aria-haspopup="dialog" aria-label="查看大图：第一张图"><img src="\/uploads\/a.png" alt="第一张图" loading="lazy" decoding="async"><\/button>/)
  assert.match(presentation.html, /<img src="https:\/\/example\.com\/b\.png\?x=1&amp;y=2" alt="第二张 &amp; 图" loading="lazy" decoding="async">/)
  assert.ok(!presentation.html.includes('javascript:'))
  assert.ok(!presentation.html.includes('被丢弃的图'))
})

test('preview buttons keep intrinsic sizing unless a validated width is present', () => {
  const intrinsic = renderDocPresentation({ type: 'doc', content: [image({ src: '/a.png', alt: 'a' })] }).html
  assert.ok(!intrinsic.includes('data-width') && !intrinsic.includes('style='), intrinsic)

  const preset = renderDocPresentation({ type: 'doc', content: [image({ src: '/a.png', alt: 'a', width: '100%' })] }).html
  assert.ok(preset.includes('data-width="100"'))
  assert.ok(!preset.includes('style='))

  const pixels = renderDocPresentation({ type: 'doc', content: [image({ src: '/a.png', alt: 'a', width: '640px' })] }).html
  assert.ok(pixels.includes('data-width-px="640" style="width:640px"'))
})

test('unsafe width and alignment never become preview CSS', () => {
  for (const attrs of [
    { width: '50%' },
    { width: '35%;position:fixed' },
    { width: 'calc(100% - 1px)' },
    { width: 10001 },
    { textAlign: 'center;position:fixed' },
    { textAlign: 'justify' },
  ]) {
    const html = renderDocPresentation({ type: 'doc', content: [image({ src: '/a.png', alt: 'a', ...attrs })] }).html
    assert.ok(!html.includes('data-width') && !html.includes('data-align') && !html.includes('style='), JSON.stringify(attrs))
    assert.ok(!html.includes('position') && !html.includes('calc'))
  }
})

test('images coexist with formulas and validated visuals in one presentation', () => {
  const presentation = renderDocPresentation({
    type: 'doc',
    content: [
      image({ src: '/a.png', alt: '图' }),
      { type: 'paragraph', content: [{ type: 'text', text: '面积 ' }, mathInline('x^2')] },
      visualCode(barVisual('图后图表')),
    ],
  })
  assert.equal((presentation.html.match(/data-document-image-preview/g) || []).length, 1)
  assert.match(presentation.html, /<span class="ai-math-inline"><span class="katex">/)
  assert.match(presentation.html, /<div data-document-visual="0"><\/div>/)
  assert.equal(presentation.visuals.length, 1)
})

test('math nodes render through the shared helper inside ai-math wrappers', () => {
  const html = renderDocHTML({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: '面积 ' }, mathInline('x^2')] },
      mathBlock('\\frac{a}{b}'),
    ],
  })

  // Inline math keeps the paragraph line box; display math is its own block.
  assert.match(html, /^<p>面积 <span class="ai-math-inline"><span class="katex">/)
  assert.match(html, /<div class="ai-math-display"><span class="katex-display">/)
  // The default output carries native MathML alongside the KaTeX HTML.
  assert.ok(html.includes('<math') && html.includes('katex-html'))
  // The source is renderer input, never an attribute or markup in the output.
  assert.ok(!html.includes('data-latex'))
})

test('an invalid formula falls back to escaped source in its math wrapper', () => {
  const bad = '\\frac{<img src=x onerror=alert(1)>'
  const html = renderDocHTML({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [mathInline(bad)] },
      mathBlock(bad),
      { type: 'paragraph', content: [{ type: 'text', text: '后文' }] },
    ],
  })

  // Both wrappers survive, and the original source is shown as fallback text.
  assert.match(html, /<p><span class="ai-math-inline"><span class="ai-math-fallback">[^<]*&lt;img src=x onerror=alert\(1\)&gt;[^<]*<\/span><\/span><\/p>/)
  assert.match(html, /<div class="ai-math-display"><span class="ai-math-fallback">[^<]*&lt;img src=x onerror=alert\(1\)&gt;[^<]*<\/span><\/div>/)
  assert.ok(!html.includes('<img src=x'))
  assert.match(html, /<\/div><p>后文<\/p>$/)
})
