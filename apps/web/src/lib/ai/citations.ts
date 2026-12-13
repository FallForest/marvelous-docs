import { MAX_AI_DOCUMENT_CITATIONS_PER_SOURCE } from './limits'

/**
 * Citation helpers for the assistant transcript.
 *
 * The server has already validated annotations, but this module is the last
 * line of defence before Markdown reaches the renderer:
 *   - only absolute http(s) URLs without credentials survive;
 *   - titles are never turned into Markdown (they belong to the React list);
 *   - a citation is inserted only at the end of a plain paragraph, never in a
 *     fence, list, table, link, or inline code span;
 *   - when that is not possible, a separate source paragraph is appended so
 *     the original Markdown is left intact.
 *
 * The output is ordinary Markdown. `lib/ai/markdown.ts` renders it with raw
 * HTML disabled, so the URL and the generated labels are the only untrusted
 * values in play here.
 */

export type AiWebSource = {
  url: string
  title: string
  startIndex: number
  endIndex: number
}

/** Ephemeral document links already resolved through documentSourceHref. */
export type AiInlineDocumentSource = {
  documentId: string
  href: string
  citationOffsets?: readonly number[]
}

export const MAX_AI_SOURCES = 30

const MAX_URL_CHARS = 4096
const MAX_TITLE_CHARS = 180
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g
const HAS_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/

const LIST_MARKER = /^\s{0,3}(?:[-+*]|\d{1,9}[.)])(?:\s+|$)/
const HEADING = /^\s{0,3}#{1,6}(?:\s|$)/
const THEMATIC_BREAK = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const SETEXT_UNDERLINE = /^\s{0,3}(?:=+|-+)\s*$/
const BLOCKQUOTE = /^\s{0,3}>/
const INDENTED_CODE = /^(?: {4}|\t)/
const LINK_DEFINITION = /^\s{0,3}\[[^\]]+\]:\s+\S/

type Line = {
  /** Offset of the line's first character. */
  start: number
  /** Offset just past the line's content, excluding `\n` and `\r`. */
  end: number
  text: string
}

type UnsafeRange = {
  start: number
  /** Exclusive, except that an unclosed construct uses `length + 1`. */
  end: number
}

type FenceScan = {
  lines: boolean[]
  /** Opening line of a fence that never closes, or null. */
  openStart: number | null
}

/**
 * Normalise a citation URL. `URL` performs the scheme, credential and host
 * checks deterministically; returning `href` also encodes spaces and control
 * characters that could otherwise break the Markdown destination.
 */
export function safeSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || raw.length > MAX_URL_CHARS || HAS_CONTROL_CHARS.test(raw)) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password || !url.hostname) return null
    return url.href
  } catch {
    return null
  }
}

/** Escape the characters that can terminate or reshape a Markdown destination. */
export function escapeMarkdownUrl(url: string): string {
  return url.replace(/[\\()<>[\]]/g, '\\$&')
}

/**
 * Keep source order and numbering stable. Invalid entries are dropped and the
 * list is capped before the caller assigns inline labels.
 */
export function normalizeSources(sources: readonly AiWebSource[]): AiWebSource[] {
  if (!Array.isArray(sources)) return []
  const result: AiWebSource[] = []
  for (const source of sources) {
    if (result.length >= MAX_AI_SOURCES) break
    if (!source || typeof source !== 'object') continue
    const url = safeSourceUrl(source.url)
    if (!url) continue
    const start = offsetNumber(source.startIndex)
    const end = offsetNumber(source.endIndex)
    if (start === null || end === null) continue
    result.push({
      url,
      title: cleanTitle(source.title),
      startIndex: start,
      endIndex: Math.max(start, end),
    })
  }
  return result
}

/** A readable, credential-free hostname for the source list. */
export function sourceHostname(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.hostname.toLowerCase().replace(/^www\./, '') || parsed.host
  } catch {
    return ''
  }
}

/**
 * Insert `[n](safeUrl)` labels at the end of the paragraph containing each
 * citation. Sources whose offsets land in unsuitable syntax are listed in one
 * fallback source paragraph instead of being forced into the Markdown.
 */
export function appendInlineCitations(
  markdown: string,
  sources: readonly AiWebSource[],
  documents: readonly AiInlineDocumentSource[] = [],
): string {
  const text = typeof markdown === 'string' ? markdown : ''
  const normalized = normalizeSources(sources)
  if (!normalized.length && !documents.length) return text

  const lines = splitLines(text)
  const fences = scanFences(lines)
  const tables = markTables(lines)
  const placements = new Map<number, string[]>()
  const fallback: number[] = []

  for (let index = 0; index < normalized.length; index++) {
    const point = insertionPoint(text, lines, fences, tables, normalized[index])
    if (point === null) {
      fallback.push(index)
      continue
    }
    const labels = placements.get(point) ?? []
    labels.push(inlineLink(normalized[index], index + 1))
    placements.set(point, labels)
  }

  // Offsets are UTF-16 positions in the untouched answer. Duplicate offsets
  // for one document in the same paragraph collapse to one accessible label.
  const seenDocuments = new Set<string>()
  let documentNumber = 0
  for (const document of documents) {
    if (!document || typeof document.documentId !== 'string' || !document.documentId || seenDocuments.has(document.documentId)) continue
    seenDocuments.add(document.documentId)
    documentNumber++
    const href = safeSourceUrl(document.href)
    if (!href || !Array.isArray(document.citationOffsets)) continue
    const seenParagraphs = new Set<number>()
    for (const offset of document.citationOffsets.slice(0, MAX_AI_DOCUMENT_CITATIONS_PER_SOURCE)) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) continue
      // A marker sits just after the supported text, including at the end of the answer.
      const startIndex = Math.max(0, offset - 1)
      const point = insertionPoint(text, lines, fences, tables, { url: href, title: '', startIndex, endIndex: offset })
      if (point === null || seenParagraphs.has(point)) continue
      seenParagraphs.add(point)
      const labels = placements.get(point) ?? []
      labels.push('[文档 ' + documentNumber + '](' + escapeMarkdownUrl(href) + ')')
      placements.set(point, labels)
    }
  }

  let result = text
  // Apply from the end so earlier offsets remain valid.
  const ordered = [...placements.entries()].sort((a, b) => b[0] - a[0])
  for (const [at, labels] of ordered) {
    const links = labels.join('')
    result = result.slice(0, at) + ' ' + links + result.slice(at)
  }

  if (fallback.length) {
    const copy = citationCopy()
    const links = fallback.map((index) => {
      const number = index + 1
      return '[' + copy.label(number) + '](' + escapeMarkdownUrl(normalized[index].url) + ')'
    })
    result = appendFallbackParagraph(result, copy.prefix + links.join(copy.separator))
  }

  return result
}

function inlineLink(source: AiWebSource, number: number): string {
  return '[' + number + '](' + escapeMarkdownUrl(source.url) + ')'
}

function offsetNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.trunc(value))
}

function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_CHARS)
    .trim()
}

function splitLines(text: string): Line[] {
  const lines: Line[] = []
  let start = 0
  for (;;) {
    const newline = text.indexOf('\n', start)
    const rawEnd = newline === -1 ? text.length : newline
    const end = rawEnd > start && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd
    lines.push({ start, end, text: text.slice(start, end) })
    if (newline === -1) break
    start = newline + 1
  }
  return lines
}

function lineIndexAt(lines: readonly Line[], offset: number): number {
  let low = 0
  let high = lines.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (lines[middle].start <= offset) low = middle
    else high = middle - 1
  }
  return low
}

function scanFences(lines: readonly Line[]): FenceScan {
  const flagged = lines.map(() => false)
  let open: { char: string; size: number; start: number } | null = null

  for (let index = 0; index < lines.length; index++) {
    const value = lines[index].text
    if (open) {
      flagged[index] = true
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(value)
      if (close && close[1][0] === open.char && close[1].length >= open.size) open = null
      continue
    }
    const start = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(value)
    if (!start) continue
    const marker = start[1]
    // A backtick fence information string may not contain a backtick.
    if (marker[0] === '`' && start[2].includes('`')) continue
    flagged[index] = true
    open = { char: marker[0], size: marker.length, start: index }
  }

  return { lines: flagged, openStart: open ? open.start : null }
}

function markTables(lines: readonly Line[]): boolean[] {
  const flagged = lines.map(() => false)
  for (let index = 0; index + 1 < lines.length; index++) {
    const header = lines[index].text
    const delimiter = lines[index + 1].text
    if (!header.includes('|') || !isTableDelimiter(delimiter)) continue
    flagged[index] = true
    flagged[index + 1] = true
    let row = index + 2
    while (row < lines.length && lines[row].text.trim() !== '' && lines[row].text.includes('|')) {
      flagged[row] = true
      row++
    }
    index = row - 1
  }
  return flagged
}

function isTableDelimiter(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.includes('|') && trimmed.includes('-') && /^[|:\-\s]+$/.test(trimmed)
}

function isBlockBoundary(value: string): boolean {
  if (value.trim() === '') return true
  return LIST_MARKER.test(value)
    || HEADING.test(value)
    || THEMATIC_BREAK.test(value)
    || SETEXT_UNDERLINE.test(value)
    || BLOCKQUOTE.test(value)
    || INDENTED_CODE.test(value)
    || LINK_DEFINITION.test(value)
}

function blockAt(lines: readonly Line[], fences: boolean[], tables: boolean[], index: number): { top: number; bottom: number } | null {
  if (index < 0 || index >= lines.length) return null
  if (lines[index].text.trim() === '' || fences[index] || tables[index]) return null
  if (isBlockBoundary(lines[index].text)) return null

  let top = index
  while (top > 0) {
    const previous = lines[top - 1]
    if (previous.text.trim() === '' || fences[top - 1] || tables[top - 1] || isBlockBoundary(previous.text)) break
    top--
  }

  let bottom = index
  while (bottom + 1 < lines.length) {
    const next = lines[bottom + 1]
    if (next.text.trim() === '' || fences[bottom + 1] || tables[bottom + 1] || isBlockBoundary(next.text)) break
    bottom++
  }

  for (let line = top; line <= bottom; line++) {
    if (fences[line] || tables[line] || isBlockBoundary(lines[line].text)) return null
  }

  // A paragraph followed by `===` or `---` is a heading, not a paragraph.
  if (bottom + 1 < lines.length && SETEXT_UNDERLINE.test(lines[bottom + 1].text)) return null

  // A lazy continuation after a list marker is still list content.
  if (top > 0 && LIST_MARKER.test(lines[top - 1].text)) return null

  // An indented paragraph after a blank line can be a list item's continuation.
  let previous = top - 1
  while (previous >= 0 && lines[previous].text.trim() === '') previous--
  if (previous >= 0 && LIST_MARKER.test(lines[previous].text) && /^(?: {1,}|\t)/.test(lines[top].text)) {
    return null
  }

  return { top, bottom }
}

function insertionPoint(
  text: string,
  lines: readonly Line[],
  fences: FenceScan,
  tables: boolean[],
  source: AiWebSource,
): number | null {
  if (!text || !lines.length) return null

  const start = Math.min(source.startIndex, text.length)
  const end = Math.min(source.endIndex, text.length)
  if (start >= text.length) return null

  // Prefer the end of the annotated span; it is the paragraph the citation
  // supports, while the start can sit on a block boundary.
  const focus = end > start ? end - 1 : start
  let lineIndex = lineIndexAt(lines, Math.min(Math.max(focus, 0), text.length - 1))
  if (lines[lineIndex].text.trim() === '') {
    // A trailing offset can sit on a blank line. Use the preceding paragraph
    // rather than losing the citation to the fallback paragraph.
    let previous = lineIndex - 1
    while (previous >= 0 && lines[previous].text.trim() === '') previous--
    if (previous >= 0) {
      lineIndex = previous
    } else {
      let next = lineIndex + 1
      while (next < lines.length && lines[next].text.trim() === '') next++
      lineIndex = next < lines.length ? next : -1
    }
  }
  if (lineIndex < 0) return null
  const block = blockAt(lines, fences.lines, tables, lineIndex)
  if (!block) return null

  let at = lines[block.bottom].end
  while (at > lines[block.bottom].start && (text[at - 1] === ' ' || text[at - 1] === '\t')) at--
  if (at <= lines[block.bottom].start) return null

  let backslashes = 0
  for (let index = at - 1; index >= lines[block.bottom].start && text[index] === '\\'; index--) backslashes++
  if (backslashes % 2 === 1) return null

  const chunkStart = lines[block.top].start
  const chunkEnd = lines[block.bottom].end
  const ranges = unsafeInlineRanges(text.slice(chunkStart, chunkEnd))
  const relativeFocus = focus - chunkStart
  const relativeInsert = at - chunkStart

  if (insideRange(ranges, relativeFocus) || insideRange(ranges, relativeInsert)) return null
  return at
}

function insideRange(ranges: readonly UnsafeRange[], position: number): boolean {
  return ranges.some((range) => position >= range.start && position < range.end)
}

function unsafeInlineRanges(text: string): UnsafeRange[] {
  const code = codeSpans(text)
  const ranges: UnsafeRange[] = [...code]

  let index = 0
  while (index < text.length) {
    const codeRange = code.find((range) => index >= range.start && index < range.end)
    if (codeRange) {
      index = codeRange.end
      continue
    }

    const char = text[index]
    if (char === '\\' && index + 1 < text.length) {
      index += 2
      continue
    }

    if (char === '[') {
      if (isEscaped(text, index)) {
        index++
        continue
      }
      const start = index > 0 && text[index - 1] === '!' && !isEscaped(text, index - 1) ? index - 1 : index
      const labelEnd = closingBracket(text, index, code)
      if (labelEnd === -1) {
        ranges.push({ start, end: text.length + 1 })
        break
      }
      let end = labelEnd + 1
      if (text[end] === '(') {
        const destinationEnd = closingParenthesis(text, end, code)
        end = destinationEnd === -1 ? text.length + 1 : destinationEnd + 1
      } else if (text[end] === '[') {
        const referenceEnd = closingBracket(text, end, code)
        end = referenceEnd === -1 ? text.length + 1 : referenceEnd + 1
      }
      ranges.push({ start, end })
      index = end > text.length ? text.length : end
      continue
    }

    if (char === '<' && /^<[!/?A-Za-z]/.test(text.slice(index))) {
      if (isEscaped(text, index)) {
        index++
        continue
      }
      const close = text.indexOf('>', index + 1)
      if (close === -1) {
        ranges.push({ start: index, end: text.length + 1 })
        break
      }
      ranges.push({ start: index, end: close + 1 })
      index = close + 1
      continue
    }

    index++
  }

  return ranges
}

function codeSpans(text: string): UnsafeRange[] {
  const spans: UnsafeRange[] = []
  let index = 0
  while (index < text.length) {
    if (text[index] !== '`' || isEscaped(text, index)) {
      index++
      continue
    }
    let runEnd = index
    while (text[runEnd] === '`') runEnd++
    const size = runEnd - index
    let search = runEnd
    let close = -1
    while (search < text.length) {
      if (text[search] !== '`') {
        search++
        continue
      }
      let end = search
      while (text[end] === '`') end++
      if (end - search === size) {
        close = search
        break
      }
      search = end
    }
    if (close === -1) {
      spans.push({ start: index, end: text.length + 1 })
      break
    }
    spans.push({ start: index, end: close + size })
    index = close + size
  }
  return spans
}

function closingBracket(text: string, open: number, code: readonly UnsafeRange[]): number {
  let depth = 0
  for (let index = open; index < text.length; index++) {
    const range = code.find((item) => index >= item.start && index < item.end)
    if (range) {
      index = Math.min(range.end - 1, text.length)
      continue
    }
    if (text[index] === '\\' && index + 1 < text.length) {
      index++
      continue
    }
    if (text[index] === '[') depth++
    else if (text[index] === ']') {
      depth--
      if (depth === 0) return index
    }
  }
  return -1
}

function closingParenthesis(text: string, open: number, code: readonly UnsafeRange[]): number {
  let depth = 1
  for (let index = open + 1; index < text.length; index++) {
    const range = code.find((item) => index >= item.start && index < item.end)
    if (range) {
      index = Math.min(range.end - 1, text.length)
      continue
    }
    if (text[index] === '\\' && index + 1 < text.length) {
      index++
      continue
    }
    if (text[index] === '(') depth++
    else if (text[index] === ')') {
      depth--
      if (depth === 0) return index
    }
  }
  return -1
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let position = index - 1; position >= 0 && text[position] === '\\'; position--) backslashes++
  return backslashes % 2 === 1
}

function appendFallbackParagraph(text: string, paragraph: string): string {
  if (!text) return paragraph
  if (!text.trim()) return text + gapAfter(text) + paragraph

  const lines = splitLines(text)
  const fences = scanFences(lines)
  if (fences.openStart !== null) {
    // An unclosed fence would swallow a paragraph appended at EOF. Place the
    // source paragraph before the fence instead; no original text is removed.
    const at = lines[fences.openStart].start
    const before = text.slice(0, at)
    const after = text.slice(at)
    if (!before.trim()) return before + (before ? gapAfter(before) : '') + paragraph + '\n\n' + after
    return before + gapAfter(before) + paragraph + '\n\n' + after
  }

  return text + gapAfter(text) + paragraph
}

function gapAfter(text: string): string {
  if (text.endsWith('\n\n')) return ''
  if (text.endsWith('\n')) return '\n'
  return '\n\n'
}

type CitationCopy = {
  prefix: string
  separator: string
  label: (number: number) => string
}

function citationCopy(): CitationCopy {
  const appLanguage = typeof document !== 'undefined' ? document.documentElement?.lang || '' : 'zh-CN'
  const browserLanguage = typeof navigator !== 'undefined' ? navigator.language || '' : ''
  const language = (appLanguage || browserLanguage || 'zh-CN').toLowerCase()
  if (language.startsWith('zh')) {
    return { prefix: '来源：', separator: '、', label: (number) => '来源 ' + number }
  }
  return { prefix: 'Sources: ', separator: ', ', label: (number) => 'Source ' + number }
}
