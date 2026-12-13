/**
 * Answer-table text exports.
 *
 * Assistant Markdown tables render inside `.ai-answer-table`. Copying one
 * should paste a header-first grid into a spreadsheet: rows come from the
 * native `rows` collection and cells from the native `cells` collection in DOM
 * order, so `th` and `td` are treated alike and blank cells keep their
 * separators. This module only formats text; it never writes files or fetches
 * anything.
 */

/** A signed plain decimal or exponent; the only numeric shape left unquoted. */
const SAFE_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/

/**
 * The first character a spreadsheet may treat as a formula. Full-width forms
 * are folded by NFKC before this test, so `＝`, `＋`, `－` and `＠` are
 * recognized without rewriting the pasted spelling.
 */
const FORMULA_LEAD = /^[=+\-@]/

/**
 * Leading whitespace, C0/C1 controls and invisible format characters. They are
 * skipped only while deciding whether a cell is formula-looking, so a formula
 * cannot hide behind a zero-width space. The pasted text itself is untouched.
 */
const LEADING_NOISE = /^[\s\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]+/

function normalizeCell(value: string): string {
  return value.replace(/[\t\r\n]+/g, ' ').trim()
}

function protectAnswerTableCell(value: string): string {
  if (SAFE_NUMBER.test(value)) return value
  const probe = value.normalize('NFKC').replace(LEADING_NOISE, '')
  return FORMULA_LEAD.test(probe) ? `'${value}` : value
}

/**
 * Flatten a rectangular string grid into TSV.
 *
 * Each cell is trimmed and its tabs and CR/LF runs become single spaces, so a
 * cell can never add a column or row. Leading formula characters (`=`, `+`,
 * `-`, `@` and their full-width forms) get a single-quote prefix unless the
 * whole cell is a safe signed decimal/exponent. Empty rows and empty cells are
 * preserved in place.
 */
export function formatAnswerTableTsv(rows: readonly (readonly string[])[]): string {
  return rows
    .map((row) => row.map((cell) => protectAnswerTableCell(normalizeCell(cell))).join('\t'))
    .join('\n')
}

/** Format a rectangular grid as UTF-8 CSV that spreadsheet apps can open safely. */
export function formatAnswerTableCsv(rows: readonly (readonly string[])[]): string {
  const body = rows
    .map((row) => row.map((cell) => {
      const safe = protectAnswerTableCell(cell)
      return /[",\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe
    }).join(','))
    .join('\r\n')
  return '\uFEFF' + body
}

function cellText(cell: HTMLTableCellElement): string {
  const doc = cell.ownerDocument
  const clone = cell.cloneNode(true) as HTMLTableCellElement

  // KaTeX renders the same formula twice: hidden MathML plus visual HTML.
  // Prefer the MathML annotation, which is the readable TeX source, so copying
  // does not duplicate either representation.
  for (const math of Array.from(clone.querySelectorAll<HTMLElement>('.katex'))) {
    const annotation = math.querySelector('annotation[encoding="application/x-tex"]')
    const tex = annotation?.textContent?.trim() ?? ''
    if (tex) {
      math.replaceWith(doc.createTextNode(` ${tex} `))
    } else {
      math.querySelector('.katex-mathml')?.remove()
    }
  }

  for (const br of Array.from(clone.querySelectorAll('br'))) {
    br.replaceWith(doc.createTextNode(' '))
  }

  return clone.textContent ?? ''
}

/**
 * Read a rendered answer table in native DOM order.
 *
 * `table.rows` supplies thead/tbody/tfoot rows, including the header, and
 * `row.cells` supplies both `th` and `td`. Nested tables are not consulted:
 * the collections stop at this table. Colspan and rowspan are not expanded.
 */
export function answerTableTsv(table: HTMLTableElement): string {
  const rows: string[][] = []
  for (const row of Array.from(table.rows)) {
    const cells: string[] = []
    for (const cell of Array.from(row.cells)) cells.push(cellText(cell))
    rows.push(cells)
  }
  return formatAnswerTableTsv(rows)
}
