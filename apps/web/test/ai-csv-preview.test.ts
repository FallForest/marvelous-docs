import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CSV_PREVIEW_PAGE_SIZE,
  MAX_CSV_PREVIEW_ROWS,
  csvPreviewChart,
  parseCsvPreview,
} from '../src/lib/ai/csv-preview.ts'

test('parses BOM, CRLF, quoted commas, doubled quotes and multiline cells', () => {
  const text = '\uFEFFname,note\r\n"Smith, J","line1\r\nline2"\r\n"","quote ""inside"""\r\n'
  assert.deepEqual(parseCsvPreview(text), {
    header: ['name', 'note'],
    rows: [
      ['Smith, J', 'line1\r\nline2'],
      ['', 'quote "inside"'],
    ],
    limited: false,
  })
})

test('skips blank physical lines and keeps duplicate headers and trailing empty fields', () => {
  const text = 'a,a,b\r\n\r\n1,2,\r\n\n3,4,5\r\n6\r\n\r\n'
  assert.deepEqual(parseCsvPreview(text), {
    header: ['a', 'a', 'b'],
    rows: [
      ['1', '2', ''],
      ['3', '4', '5'],
      ['6'],
    ],
    limited: false,
  })
})

test('accepts bare CR record endings', () => {
  assert.deepEqual(parseCsvPreview('a,b\r1,2\r'), {
    header: ['a', 'b'],
    rows: [['1', '2']],
    limited: false,
  })
})

test('pads the header to the widest row and leaves shorter rows sparse', () => {
  assert.deepEqual(parseCsvPreview('a,b\n1,2,3,4\n5\n'), {
    header: ['a', 'b', '', ''],
    rows: [
      ['1', '2', '3', '4'],
      ['5'],
    ],
    limited: false,
  })
})

test('allows 64 columns and rejects 65', () => {
  const atLimit = Array.from({ length: 64 }, (_, index) => `c${index}`).join(',')
  const parsed = parseCsvPreview(`${atLimit}\n${atLimit}`)
  assert.equal(parsed.header.length, 64)
  assert.equal(parsed.rows[0].length, 64)

  assert.throws(
    () => parseCsvPreview(`${atLimit},extra`),
    (error: unknown) => error instanceof Error && /64/.test(error.message) && !error.message.includes('c0'),
  )
})

test('throws short safe errors for empty, malformed and unclosed input', () => {
  for (const text of ['', '\uFEFF', '\n', '\r\n\r\n']) {
    assert.throws(() => parseCsvPreview(text), /CSV 内容为空/)
  }
  assert.throws(() => parseCsvPreview('a,"b"c'), /CSV 格式错误/)
  assert.throws(() => parseCsvPreview('a"b'), /CSV 格式错误/)
  assert.throws(() => parseCsvPreview('a,"b'), /CSV 引号未闭合/)

  assert.throws(
    () => parseCsvPreview('secret,"oops'),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /^CSV /)
      assert.equal(error.message.includes('secret'), false)
      assert.equal(error.message.includes('oops'), false)
      return true
    },
  )
})

test('stops at the row cap and flags one additional data row', () => {
  const lines = ['h']
  for (let row = 0; row < MAX_CSV_PREVIEW_ROWS; row += 1) lines.push(String(row))

  const exact = parseCsvPreview(lines.join('\n'))
  assert.equal(exact.rows.length, MAX_CSV_PREVIEW_ROWS)
  assert.equal(exact.limited, false)

  lines.push('overflow')
  const capped = parseCsvPreview(lines.join('\n'))
  assert.equal(capped.rows.length, MAX_CSV_PREVIEW_ROWS)
  assert.equal(capped.limited, true)
  assert.equal(capped.rows.at(-1)?.[0], String(MAX_CSV_PREVIEW_ROWS - 1))
})

const chartTable = parseCsvPreview('month,value\nJan,1\nFeb,-2.5\nMar,+3e2\nApr,4.5e-1\n')

test('maps visible rows to signed line items in source order', () => {
  assert.deepEqual(csvPreviewChart(chartTable, 0, 0, 1), {
    type: 'line',
    title: 'value',
    items: [
      { label: 'Jan', value: 1 },
      { label: 'Feb', value: -2.5 },
      { label: 'Mar', value: 300 },
      { label: 'Apr', value: 0.45 },
    ],
  })
})

test('uses exactly the visible page and absolute row-number fallbacks', () => {
  const lines = ['label,amount']
  for (let row = 0; row < 14; row += 1) lines.push(`r${row},${row}`)
  const table = parseCsvPreview(lines.join('\n'))

  const chart = csvPreviewChart(table, 2, 0, 1)
  assert.ok(chart)
  assert.equal(chart.items.length, CSV_PREVIEW_PAGE_SIZE)
  assert.deepEqual(chart.items[0], { label: 'r2', value: 2 })
  assert.deepEqual(chart.items.at(-1), { label: 'r13', value: 13 })

  const numbered = csvPreviewChart(table, 2, null, 1)
  assert.ok(numbered)
  assert.deepEqual(numbered.items[0], { label: '第 3 行', value: 2 })
  assert.deepEqual(numbered.items.at(-1), { label: '第 14 行', value: 13 })
})

test('falls back to a column title and numbered labels for empty cells', () => {
  const untitled = parseCsvPreview(',v\n1,a\n2,b\n')
  assert.deepEqual(csvPreviewChart(untitled, 0, 1, 0), {
    type: 'line',
    title: '第 1 列',
    items: [
      { label: 'a', value: 1 },
      { label: 'b', value: 2 },
    ],
  })

  const blanks = parseCsvPreview('label,value\n  Jan  ,1\n,2\n ,3\n')
  const chart = csvPreviewChart(blanks, 0, 0, 1)
  assert.ok(chart)
  assert.deepEqual(chart.items.map((item) => item.label), ['Jan', '第 2 行', '第 3 行'])
})

test('caps a long chart title and label', () => {
  const title = 'T'.repeat(100)
  const label = 'L'.repeat(60)
  const table = parseCsvPreview(`${label},${title}\n${label},1\n${label},2\n`)
  const chart = csvPreviewChart(table, 0, 0, 1)
  assert.ok(chart)
  assert.equal(chart.title.length, 80)
  assert.equal(chart.items[0].label.length, 48)
})

test('rejects short windows, invalid columns and any non-numeric visible row', () => {
  const withValue = (value: string) => parseCsvPreview(`label,value\na,1\nb,${value}\n`)

  for (const value of ['', 'abc', '"1,234"', '12%', '0x10', '1e13', '  ', '1 2']) {
    assert.equal(csvPreviewChart(withValue(value), 0, 0, 1), null, value)
  }

  const boundary = csvPreviewChart(withValue('1000000000000'), 0, 0, 1)
  assert.ok(boundary)
  assert.equal(boundary.items[1].value, 1_000_000_000_000)

  assert.equal(csvPreviewChart(parseCsvPreview('label,value\na,1\n'), 0, 0, 1), null)
  assert.equal(csvPreviewChart(withValue('2'), 5, 0, 1), null)
  assert.equal(csvPreviewChart(withValue('2'), -1, 0, 1), null)
  assert.equal(csvPreviewChart(withValue('2'), 0, 0, 2), null)
  assert.equal(csvPreviewChart(withValue('2'), 0, 2, 1), null)
  assert.equal(csvPreviewChart(parseCsvPreview('l,v\na,1\nb,oops\nc,3\n'), 0, 0, 1), null)
})