import type { CommandContext, CommandDefinition } from '../command.js';
import { checkDimensions, paragraph, readJson, tableAppendValues } from '../compose.js';
import { conflictError, networkError, usageError } from '../errors.js';
import type { Document, JsonValue } from '../types.js';
import { emitDocument, emitOk, isDocJson, readInput, requirePositional, uuidArgument, writeDocument } from './support.js';

type Node = { type: string; attrs?: Record<string, JsonValue>; content?: Node[]; marks?: JsonValue[]; text?: string };

function index(ctx: CommandContext, flag: string): number {
  const n = ctx.flags.integer(flag, { min: 1 });
  if (!n) throw usageError('--' + flag + ' is required (count from 1).');
  return n - 1;
}

async function targetTable(ctx: CommandContext) {
  const id = uuidArgument(requirePositional(ctx, 0, 'document id'), 'Document id').toLowerCase();
  const expectedVersion = ctx.flags.integer('expected-version', { min: 1 });
  if (!expectedVersion) throw usageError(ctx.commandName + ' requires --expected-version N.');
  const tableIndex = index(ctx, 'table');
  const api = ctx.api();
  const result = await api.get<{ document?: Document }>('/documents/' + encodeURIComponent(id));
  const document = result?.document;
  if (!document || typeof document.id !== 'string' || document.id.toLowerCase() !== id ||
      !Number.isSafeInteger(document.version) || !isDocJson(document.content)) {
    throw networkError('Missing document snapshot.');
  }
  if (document.version !== expectedVersion) throw conflictError('Document version conflict; read the latest version before retrying.');
  const nodes = document.content.doc.content as Node[];
  const rows = nodes.filter(block => block?.type === 'table')[tableIndex]?.content;
  if (!Array.isArray(rows) || rows.some(row => !row || row.type !== 'tableRow' ||
      !Array.isArray(row.content) || row.content.some(cell => !cell || !['tableCell', 'tableHeader'].includes(cell.type)))) {
    throw usageError('Top-level native table not found.');
  }
  if (rows.some(r => r.content?.some(c => (c.attrs?.colspan ?? 1) !== 1 || (c.attrs?.rowspan ?? 1) !== 1))) {
    throw usageError('Merged cells need native JSON editing. Export JSON to preserve the spans.');
  }
  return { api, id, document, rows, expectedVersion, tableNumber: tableIndex + 1 };
}

async function setCell(ctx: CommandContext) {
  const row = index(ctx, 'row');
  const column = index(ctx, 'column');
  const clear = ctx.flags.bool('clear');
  if (clear && ctx.flags.str('value') !== undefined) throw usageError('Use --value or --clear, not both.');
  const value = clear ? '' : ctx.flags.required('value');
  if (value.includes('\n') || value.includes('\r')) throw usageError('Use a single line for table set.');
  const { api, id, expectedVersion, document, rows } = await targetTable(ctx);
  const cell = rows[row]?.content?.[column];
  if (!cell || !['tableCell', 'tableHeader'].includes(cell.type)) throw usageError('Cell outside table.');
  const old = cell.content?.[0];
  const oldText = old?.content ?? [];
  if (cell.content?.length !== 1 || old?.type !== 'paragraph' || oldText.length > 1 ||
      oldText.some(child => child.type !== 'text' || child.marks?.some(mark => (mark as Node)?.type === 'link'))) {
    throw usageError('Rich or linked cells need native JSON editing. No document changed.');
  }
  const replacement = paragraph(value, cell.type === 'tableHeader' && oldText.length === 0) as Node;
  if (replacement.content?.[0] && oldText[0]?.marks) replacement.content[0].marks = oldText[0].marks;
  old.content = replacement.content;
  const result = await writeDocument(api, id, { expectedVersion, content: document.content }, ctx.commandName);
  emitDocument(ctx, ctx.commandName, result, 'Updated cell in');
}

export const setCellCommand: CommandDefinition = {
  name: 'table set', category: 'Documents',
  summary: 'Replace or clear one plain, unmerged table cell without flattening the document',
  usage: 'table set ID --table N --row N --column N (--value TEXT | --clear) --expected-version N',
  details: 'All coordinates start at 1. The first row includes any header. Multi-block, linked and merged cells require native JSON editing.',
  flags: [
    { name: 'table', valueName: 'N', description: 'Top-level table number.' },
    { name: 'row', valueName: 'N', description: 'Row number (including header).' },
    { name: 'column', valueName: 'N', description: 'Column number.' },
    { name: 'value', valueName: 'TEXT', description: 'New text.' },
    { name: 'clear', kind: 'boolean', description: 'Empty this cell.' },
    { name: 'expected-version', valueName: 'N', description: 'Version read before editing.' },
  ],
  positionals: [{ name: 'ID', description: 'Document UUID.' }],
  examples: ['mdocs table set DOCUMENT_ID --table 1 --row 2 --column 3 --value 72 --expected-version 4'],
  handler: setCell,
};

// Width and alignment describe a column, not content. Never clone text, marks,
// links, spans or user-supplied attributes from an earlier data row.
function formatsByColumn(rows: Node[][], width: number) {
  return Array.from({ length: width }, (_, col) => {
    let colwidth: number | undefined;
    let textAlign: string | undefined;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const cell = rows[index]![col]!;
      const widths = cell.attrs?.colwidth;
      const candidate = Array.isArray(widths) && widths.length === 1 ? widths[0] : undefined;
      if (colwidth === undefined && typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0) colwidth = candidate;
      const p = cell.content?.[0];
      const align = p?.type === 'paragraph' ? p.attrs?.textAlign : undefined;
      if (textAlign === undefined && cell.type === 'tableCell' && typeof align === 'string' &&
          ['left', 'center', 'right', 'justify'].includes(align)) textAlign = align;
      if (colwidth !== undefined && textAlign !== undefined) break;
    }
    return { colwidth, textAlign };
  });
}

async function appendRows(ctx: CommandContext): Promise<void> {
  const file = ctx.flags.required('input');
  const values = tableAppendValues(readJson(await readInput(file, ctx.readStdin, 1024 * 1024)));
  const { api, id, expectedVersion, document, rows, tableNumber } = await targetTable(ctx);
  const cells = rows.map(row => row.content ?? []);
  const width = cells[0]?.length ?? 0;
  if (!width || cells.some(row => row.length !== width)) {
    throw usageError('Appending rows requires a rectangular native table.');
  }
  for (const [i, row] of values.entries()) {
    if (row.length !== width) throw usageError('rows[' + i + '] must have ' + width + ' values for this table.');
  }
  checkDimensions(rows.length + values.length, width);
  const formats = formatsByColumn(cells, width);
  const added: Node[] = values.map(row => ({
    type: 'tableRow',
    content: row.map((value, col) => {
      const { textAlign, colwidth } = formats[col]!;
      const block = paragraph(String(value)) as Node;
      if (textAlign !== undefined) block.attrs = { textAlign };
      return {
        type: 'tableCell',
        ...(colwidth !== undefined ? { attrs: { colwidth: [colwidth] } } : {}),
        content: [block],
      };
    }),
  }));
  rows.push(...added);
  const saved = await writeDocument(api, id, { expectedVersion, content: document.content }, ctx.commandName);
  if (typeof saved.id !== 'string' || saved.id.toLowerCase() !== id ||
      !Number.isSafeInteger(saved.version) || saved.version <= expectedVersion) {
    throw networkError('The server did not confirm the row append. Read the document before retrying.');
  }
  emitOk(ctx, ctx.commandName, {
    id, version: saved.version, table: tableNumber, addedRows: added.length, totalRows: rows.length,
  }, 'Added ' + added.length + ' data rows to table ' + tableNumber + '. New version: ' + saved.version + '.');
}

export const appendRowsCommand: CommandDefinition = {
  name: 'table append-rows', category: 'Documents',
  summary: 'Add typed data rows to an existing native table without rebuilding it',
  usage: 'table append-rows ID --table N --input FILE|- --expected-version N [--json]',
  details: 'UTF-8 JSON: {"rows":[["April",23,true],["May",26,false]]}. The row width must match the table.\n' +
    'Tables are numbered from 1 among top-level tables. Accepts only rectangular, unmerged tables.\n' +
    'Cells allow strings, finite numbers and booleans. Use "" for a blank cell.\n' +
    'Old rows, headings and surrounding content stay in place. No write on stale or invalid input.',
  flags: [
    { name: 'table', valueName: 'N', description: 'Top-level table number (one-based).' },
    { name: 'input', valueName: 'FILE', description: 'UTF-8 JSON rows (1 MiB max); - for stdin.' },
    { name: 'expected-version', valueName: 'N', description: 'Document version read before the edit.' },
  ],
  positionals: [{ name: 'ID', description: 'Document UUID.' }],
  examples: ['mdocs table append-rows DOCUMENT_ID --table 1 --input weekly-rows.json --expected-version 2 --json'],
  handler: appendRows,
};
