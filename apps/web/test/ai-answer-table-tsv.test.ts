import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAnswerTableCsv, formatAnswerTableTsv } from '../src/lib/ai/answer-table.ts'

/**
 * Copying an answer table must produce a header-first TSV grid without
 * structural surprises. These cases pin the parts that are easy to break:
 * blank cells, safe numbers, formula-looking text in ASCII and full-width
 * spellings, invisible prefixes, and tabs/CR/LF inside a cell.
 *
 * The CSV cases pin the spreadsheet details TSV does not have: a UTF-8 BOM so
 * Excel reads the file as UTF-8, RFC 4180 quoting for commas/quotes/line
 * breaks, CRLF between records, and the same formula prefixing applied before
 * a cell is quoted.
 */

test('keeps header, row order, and empty cells as tab-separated blanks', () => {
  const rows = [
    ['名称', '数量', '备注'],
    ['苹果', '', ''],
    ['', '2', 'ok'],
    [],
  ]
  assert.equal(
    formatAnswerTableTsv(rows),
    '名称\t数量\t备注\n苹果\t\t\n\t2\tok\n',
  )
})

test('leaves safe signed decimals and exponents unquoted', () => {
  const values = ['0', '-0', '1.5', '+2', '-.5', '.25', '3e4', '-4E-2', '+5.5e+1', '007']
  assert.equal(formatAnswerTableTsv([values]), values.join('\t'))
})

test('prefixes one quote to formula-looking text, full-width forms included', () => {
  const values = ['=1+1', '+1+1', '-1+1', '@SUM(A1)', '＝1+1', '＋1+1', '－1+1', '＠SUM(A1)']
  assert.equal(
    formatAnswerTableTsv([values]),
    values.map((value) => `'${value}`).join('\t'),
  )
})

test('checks the first character behind leading invisible controls', () => {
  assert.equal(
    formatAnswerTableTsv([['\u200B=1+1', '\u2060@cmd', '  =2+2']]),
    "'\u200B=1+1\t'\u2060@cmd\t'=2+2",
  )
})

test('flattens tabs, CR and LF inside a cell and trims its edges', () => {
  const rows = [['  a\tb  ', 'line1\r\nline2', 'x\ry\nz', '\t\r\n ']]
  assert.equal(formatAnswerTableTsv(rows), 'a b\tline1 line2\tx y z\t')
})

test('leaves ordinary text and non-leading signs alone', () => {
  const rows = [['a=b', 'x + y', '中文（＝）', 'user@example.com', '1+1', '- 1']]
  assert.equal(
    formatAnswerTableTsv(rows),
    'a=b\tx + y\t中文（＝）\tuser@example.com\t1+1\t\'- 1',
  )
})

/**
 * The CSV export shares the TSV safety rules but not its separators. These
 * cases pin the spreadsheet-facing details: one BOM so Excel decodes UTF-8,
 * RFC 4180 quoting for commas, double quotes and in-cell line breaks, CRLF
 * between records, and formula prefixing that happens before a cell is quoted.
 */

test('starts with a single UTF-8 BOM and ends records with CRLF', () => {
  const rows = [['名称', '数量'], ['苹果', '2'], []]
  const csv = formatAnswerTableCsv(rows)

  assert.equal(csv, '\uFEFF名称,数量\r\n苹果,2\r\n')
  assert.equal(csv.indexOf('\uFEFF'), 0)
  // The BOM appears once, at the head of the file, not once per record.
  assert.equal(csv.split('\uFEFF').length, 2)
  assert.ok(!csv.includes('\n\n') && !csv.endsWith('\r\n\r\n'))
})

test('quotes commas, double quotes and line breaks and doubles the quotes', () => {
  const rows = [['a,b', 'say "hi"', 'line1\r\nline2', 'x\ry', 'plain']]
  assert.equal(
    formatAnswerTableCsv(rows),
    '\uFEFF"a,b","say ""hi""","line1\r\nline2","x\ry",plain',
  )
})

test('leaves safe signed decimals and exponents unquoted', () => {
  const values = ['0', '-0', '1.5', '+2', '-.5', '.25', '3e4', '-4E-2', '+5.5e+1', '007']
  assert.equal(formatAnswerTableCsv([values]), '\uFEFF' + values.join(','))
  // A grouped number is not a safe number shape, so its comma forces quoting.
  assert.equal(formatAnswerTableCsv([['1,000']]), '\uFEFF"1,000"')
})

test('prefixes formula-like labels exactly, full-width and invisible forms included', () => {
  const values = ['=1+1', '+1+1', '-1+1', '@SUM(A1)', '＝1+1', '＋1+1', '－1+1', '＠SUM(A1)', '\u200B=1+1', '\u2060@cmd', '  =2+2']
  assert.equal(
    formatAnswerTableCsv([values]),
    '\uFEFF' + values.map((value) => `'${value}`).join(','),
  )
})

test('prefixes before quoting, so a formula with a comma stays protected', () => {
  const rows = [['=SUM(A1,B1)', '说明,含逗号', '"quoted"', '']]
  assert.equal(
    formatAnswerTableCsv(rows),
    '\uFEFF"\'=SUM(A1,B1)","说明,含逗号","""quoted""",',
  )
})
