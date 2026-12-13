import { usageError } from './errors.js';
import type { DocJson, JsonValue } from './types.js';

type Data = Record<string, unknown>;

export function readJson(text: string): unknown {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw usageError('Expected valid UTF-8 JSON.'); }
}

function record(value: unknown, path: string, keys: string[]): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw usageError(path + ' must be an object.');
  const unsupported = Object.keys(value).filter(key => !keys.includes(key));
  if (unsupported.length) throw usageError(path + ' has unknown fields: ' + unsupported.join(', ') + '.');
  return value as Data;
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim()) throw usageError(path + ' must be nonempty text.');
  return value.trim();
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value) || !value.length) throw usageError(path + ' must be a non-empty array.');
  return value;
}

export function paragraph(text: string, bold = false, alignRight = false): Record<string, JsonValue> {
  const content: JsonValue[] = [];
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    if (index) content.push({ type: 'hardBreak' });
    if (line) content.push({ type: 'text', text: line, ...(bold ? { marks: [{ type: 'bold' }] } : {}) });
  }
  return { type: 'paragraph', content, ...(alignRight ? { attrs: { textAlign: 'right' } } : {}) };
}

export function checkDimensions(rows: number, cols: number) {
  if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols) || rows < 1 || cols < 1 ||
      rows > 1000 || cols > 50 || rows * cols > 10000) {
    throw usageError('Tables require 1–1000 rows, 1–50 columns and at most 10000 cells including the header.');
  }
}

type CellValue = string | number | boolean;

function tableValues(value: unknown, path: string, columnCount?: number): CellValue[][] {
  const rows = list(value, path);
  const first = rows[0];
  if (!Array.isArray(first)) throw usageError(path + '[0] must be an array of cells.');
  const width = columnCount ?? first.length;
  checkDimensions(rows.length, width);
  return rows.map((row, i) => {
    if (!Array.isArray(row) || row.length !== width) {
      throw usageError(path + '[' + i + '] must have exactly ' + width + ' values.');
    }
    return row.map((cell: unknown, j) => {
      if (typeof cell === 'string' || typeof cell === 'boolean' || (typeof cell === 'number' && Number.isFinite(cell))) return cell;
      throw usageError(path + '[' + i + '][' + j + '] must be text, a number or a boolean. Use "" for a blank cell.');
    });
  });
}

/** Accept only new rows, never column labels or an embedded whole-table replacement. */
export function tableAppendValues(value: unknown): CellValue[][] {
  return tableValues(record(value, 'Table input', ['rows']).rows, 'rows');
}

/** No HTML fragments or fonts: each cell is a native, theme-aware editor node. */
export function nativeTable(value: unknown, path = 'table'): Record<string, JsonValue> {
  const spec = record(value, path, ['columns', 'rows']);
  const columns = list(spec.columns, path + '.columns').map((name, i) => string(name, path + '.columns[' + i + ']'));
  if (new Set(columns).size !== columns.length) throw usageError(path + ' requires distinct header labels.');
  const data = tableValues(spec.rows, path + '.rows', columns.length);
  checkDimensions(data.length + 1, columns.length);
  const numeric = columns.map((_, j) => data.every(row => typeof row[j] === 'number'));
  return {
    type: 'table',
    content: [columns, ...data].map((row, i) => ({
      type: 'tableRow',
      content: row.map((cell, j) => ({
        type: i === 0 ? 'tableHeader' : 'tableCell',
        content: [paragraph(String(cell), i === 0, numeric[j])],
      })),
    })),
  };
}

export function composeReport(value: unknown, titleOverride?: string): { title: string; content: DocJson } {
  const report = record(value, 'report', ['title', 'summary', 'sections']);
  const title = string(titleOverride ?? report.title, 'title');
  if (title.length > 500) throw usageError('Title exceeds 500 characters.');
  const blocks: JsonValue[] = [];
  if (report.summary !== undefined) {
    blocks.push({ type: 'blockquote', content: [paragraph(string(report.summary, 'summary'))] });
  }
  for (const [index, item] of list(report.sections, 'sections').entries()) {
    const path = 'sections[' + index + ']';
    const section = record(item, path, ['heading', 'body', 'bullets', 'table', 'tasks']);
    const heading = string(section.heading, path + '.heading');
    if (Object.keys(section).length === 1) throw usageError(path + ' needs body, bullets, table or tasks.');
    blocks.push({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: heading }] });
    if (section.body !== undefined) {
      for (const line of string(section.body, path + '.body').split(/\r?\n\s*\r?\n/)) blocks.push(paragraph(line));
    }
    if (section.bullets !== undefined) {
      const bullets = list(section.bullets, path + '.bullets');
      blocks.push({ type: 'bulletList', content: bullets.map((entry, i) => ({
        type: 'listItem', content: [paragraph(string(entry, path + '.bullets[' + i + ']'))],
      })) });
    }
    if (section.table !== undefined) blocks.push(nativeTable(section.table, path + '.table'));
    if (section.tasks !== undefined) {
      const tasks = list(section.tasks, path + '.tasks');
      blocks.push({ type: 'taskList', content: tasks.map((entry, i) => {
        const label = path + '.tasks[' + i + ']';
        const task = record(entry, label, ['text', 'checked']);
        if (task.checked !== undefined && typeof task.checked !== 'boolean') throw usageError(label + '.checked must be true or false.');
        return { type: 'taskItem', attrs: { checked: task.checked ?? false }, content: [paragraph(string(task.text, label + '.text'))] };
      }) });
    }
  }
  return { title, content: { schemaVersion: 1, doc: { type: 'doc', content: blocks } } };
}
