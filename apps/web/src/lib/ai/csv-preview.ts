import type { AiVisual } from './types'

/** One display-ready preview of an uploaded CSV file. */
export type CsvPreview = { header: string[]; rows: string[][]; limited: boolean }

/** How many data rows one preview page shows. */
export const CSV_PREVIEW_PAGE_SIZE = 12
/** Parsing stops once a file contains more data rows than this. */
export const MAX_CSV_PREVIEW_ROWS = 5000

const MAX_CSV_PREVIEW_COLUMNS = 64
const MAX_CHART_TITLE = 80
const MAX_CHART_LABEL = 48
const MAX_CHART_VALUE = 1_000_000_000_000

/** Anchored decimal grammar: no hex, no grouping, no percent, no bare spaces. */
const CSV_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

const EMPTY_MESSAGE = 'CSV 内容为空'
const FORMAT_MESSAGE = 'CSV 格式错误'
const QUOTE_MESSAGE = 'CSV 引号未闭合'
const COLUMN_MESSAGE = 'CSV 列数超过 64 列'

function capText(value: string, max: number): string {
  if (value.length <= max) return value
  let end = max
  const last = value.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return value.slice(0, end)
}

/**
 * Parse one comma-separated file into a bounded, display-ready preview.
 *
 * The grammar is RFC 4180 without dialects: comma records, doubled quotes,
 * quoted newlines, and CRLF/LF/CR record endings. Blank physical lines are
 * skipped, the first remaining record is the header, and a data row wider than
 * the header widens the header with empty cells so callers can address every
 * column. Shorter rows stay sparse on purpose; a caller reads a missing cell as
 * `''`. Parsing is a single pass over the source, keeps at most
 * `MAX_CSV_PREVIEW_ROWS` rows and at most 64 columns per row, and throws only
 * short, content-free messages because the text is untrusted.
 */
export function parseCsvPreview(text: string): CsvPreview {
  if (typeof text !== 'string') throw new Error(EMPTY_MESSAGE)
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const length = source.length
  if (length === 0) throw new Error(EMPTY_MESSAGE)

  const records: string[][] = []
  let width = 0
  let limited = false
  let done = false
  let index = 0

  const appendRecord = (fields: string[], hasContent: boolean): boolean => {
    if (!hasContent) return false
    if (records.length === 0) {
      records.push(fields)
      width = fields.length
      return false
    }
    if (records.length - 1 >= MAX_CSV_PREVIEW_ROWS) {
      limited = true
      return true
    }
    records.push(fields)
    if (fields.length > width) width = fields.length
    return false
  }

  while (index < length && !done) {
    const fields: string[] = []
    let hasContent = false

    for (;;) {
      if (fields.length >= MAX_CSV_PREVIEW_COLUMNS) throw new Error(COLUMN_MESSAGE)
      let value = ''

      if (source.charCodeAt(index) === 34) {
        hasContent = true
        index += 1
        const chunks: string[] = []
        let chunkStart = index
        let closed = false

        while (index < length) {
          if (source.charCodeAt(index) === 34) {
            if (index > chunkStart) chunks.push(source.slice(chunkStart, index))
            if (index + 1 < length && source.charCodeAt(index + 1) === 34) {
              chunks.push('"')
              index += 2
              chunkStart = index
              continue
            }
            index += 1
            closed = true
            break
          }
          index += 1
        }

        if (!closed) throw new Error(QUOTE_MESSAGE)
        if (index < length) {
          const next = source.charCodeAt(index)
          if (next !== 44 && next !== 10 && next !== 13) throw new Error(FORMAT_MESSAGE)
        }
        value = chunks.length === 0 ? '' : chunks.length === 1 ? chunks[0] : chunks.join('')
      } else {
        const start = index
        while (index < length) {
          const code = source.charCodeAt(index)
          if (code === 44 || code === 10 || code === 13) break
          if (code === 34) throw new Error(FORMAT_MESSAGE)
          hasContent = true
          index += 1
        }
        value = source.slice(start, index)
      }

      fields.push(value)

      if (index >= length) {
        done = appendRecord(fields, hasContent)
        break
      }

      if (source.charCodeAt(index) === 44) {
        hasContent = true
        index += 1
        if (index >= length) {
          if (fields.length >= MAX_CSV_PREVIEW_COLUMNS) throw new Error(COLUMN_MESSAGE)
          fields.push('')
          done = appendRecord(fields, true)
          break
        }
        continue
      }

      if (source.charCodeAt(index) === 13) {
        index += 1
        if (index < length && source.charCodeAt(index) === 10) index += 1
      } else {
        index += 1
      }
      done = appendRecord(fields, hasContent)
      break
    }
  }

  if (records.length === 0) throw new Error(EMPTY_MESSAGE)
  const header = records[0]
  while (header.length < width) header.push('')
  return { header, rows: records.slice(1), limited }
}

/**
 * Build one line chart from the visible page of a parsed CSV table.
 *
 * The window is exactly `[start, start + 12)` and nothing is dropped, sorted or
 * reordered: if any visible value is empty or not a signed decimal/exponent
 * within ±1e12, the whole chart is rejected. Labels come from the selected
 * column when it has text, otherwise from the absolute data-row number.
 */
export function csvPreviewChart(
  table: CsvPreview,
  start: number,
  labelColumn: number | null,
  valueColumn: number,
): Extract<AiVisual, { type: 'line' }> | null {
  if (!Number.isInteger(start) || start < 0) return null
  if (!Number.isInteger(valueColumn) || valueColumn < 0 || valueColumn >= table.header.length) return null
  if (
    labelColumn !== null
    && (!Number.isInteger(labelColumn) || labelColumn < 0 || labelColumn >= table.header.length)
  ) return null

  const visible = table.rows.slice(start, start + CSV_PREVIEW_PAGE_SIZE)
  if (visible.length < 2) return null

  const titleText = (table.header[valueColumn] ?? '').trim()
  const title = capText(titleText || `第 ${valueColumn + 1} 列`, MAX_CHART_TITLE)
  const items: Array<{ label: string; value: number }> = []

  for (let offset = 0; offset < visible.length; offset += 1) {
    const row = visible[offset]
    const numericText = (row[valueColumn] ?? '').trim()
    if (!CSV_NUMBER.test(numericText)) return null
    const value = Number(numericText)
    if (!Number.isFinite(value) || Math.abs(value) > MAX_CHART_VALUE) return null

    const labelText = labelColumn === null ? '' : (row[labelColumn] ?? '').trim()
    const label = capText(labelText || `第 ${start + offset + 1} 行`, MAX_CHART_LABEL)
    items.push({ label, value })
  }

  return { type: 'line', title, items }
}