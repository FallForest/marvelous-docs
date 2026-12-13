import type { CommandContext, CommandDefinition } from '../command.js';
import { conflictError, networkError, usageError } from '../errors.js';
import type { ApiClient } from '../http.js';
import type { DocJson, Document, JsonValue } from '../types.js';
import {
  collapseWhitespace,
  emitOk,
  isDocJson,
  parseDocJson,
  readInput,
  renderDocPreview,
  requirePositional,
  uuidArgument,
  writeDocument,
} from './support.js';

const MAX_FRAGMENT_BYTES = 1024 * 1024;
const MAX_PAGE = 500;
const PREVIEW_LENGTH = 120;
const PREVIEW_VISITS = 256;

function record(value: JsonValue): Record<string, JsonValue> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function previewOf(root: JsonValue): string {
  const pending = [root];
  let text = '';
  for (let i = 0; i < PREVIEW_VISITS && pending.length > 0; i += 1) {
    const node = record(pending.pop() ?? null);
    if (!node) continue;
    const alt = node.type === 'image' ? record(node.attrs ?? null)?.alt : undefined;
    const fragment = typeof node.text === 'string' ? node.text : typeof alt === 'string' ? alt : '';
    if (fragment) {
      text += (text ? ' ' : '') + collapseWhitespace(fragment.slice(0, PREVIEW_LENGTH * 2));
      if (text.length > PREVIEW_LENGTH) break;
    }
    if (Array.isArray(node.content)) {
      for (let k = Math.min(node.content.length, PREVIEW_VISITS - pending.length) - 1; k >= 0; k -= 1) {
        pending.push(node.content[k]!);
      }
    }
  }
  // Strip terminal/control sequences from untrusted previews in both output modes.
  const chars = Array.from(text).filter(char => {
    const code = char.codePointAt(0)!;
    return code >= 32 && (code < 127 || code > 159) && (code < 0xD800 || code > 0xDFFF);
  });
  return chars.length <= PREVIEW_LENGTH ? chars.join('') : chars.slice(0, PREVIEW_LENGTH - 1).join('') + '\u2026';
}

function testVersion(version: unknown): version is number {
  return typeof version === 'number' && Number.isSafeInteger(version) && version > 0;
}

async function snapshot(api: ApiClient, id: string): Promise<Document> {
  const result = await api.get<{ document?: Document }>('/documents/' + encodeURIComponent(id));
  const document = result?.document;
  if (!document || typeof document.id !== 'string' || document.id.toLowerCase() !== id ||
      !testVersion(document.version) || !['document', 'folder'].includes(document.kind)) {
    throw networkError('The server did not return a usable document snapshot.');
  }
  if (document.kind === 'folder') throw usageError('Folders do not contain editor blocks.');
  if (!isDocJson(document.content)) throw networkError('The server returned an unrecognized document body.');
  return document;
}

function targetId(ctx: CommandContext): string {
  return uuidArgument(requirePositional(ctx, 0, 'document id'), 'Document id').toLowerCase();
}

async function listBlocks(ctx: CommandContext): Promise<void> {
  const id = targetId(ctx);
  const start = ctx.flags.integer('start', { min: 1 }) ?? 1;
  const limit = ctx.flags.integer('limit', { min: 1, max: MAX_PAGE }) ?? 100;
  const document = await snapshot(ctx.api(), id);
  const content = document.content.doc.content;
  const blocks = content.slice(start - 1, start - 1 + limit).map((block, offset) => {
    const node = record(block);
    const type = typeof node?.type === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(node.type) ? node.type : 'unknown';
    const rawLevel = record(node?.attrs ?? null)?.level;
    const level = type === 'heading' && typeof rawLevel === 'number' && Number.isInteger(rawLevel) &&
      rawLevel >= 1 && rawLevel <= 6 ? rawLevel : undefined;
    return { index: start + offset, type, ...(level !== undefined ? { level } : {}), preview: previewOf(block) };
  });
  const nextStart = start + blocks.length <= content.length ? start + blocks.length : null;
  if (ctx.out.json) {
    ctx.out.envelope(ctx.commandName, { id, version: document.version, totalBlocks: content.length, nextStart, blocks });
  } else {
    ctx.out.line('Document version ' + document.version + '; ' + content.length + ' top-level blocks.');
    ctx.out.table([{ header: 'index' }, { header: 'type' }, { header: 'level' }, { header: 'preview' }],
      blocks.map(block => [String(block.index), block.type, block.level === undefined ? '-' : String(block.level), block.preview]));
    if (nextStart !== null) ctx.out.line('Continue with --start ' + nextStart + '.');
  }
}

async function replaceBlocks(ctx: CommandContext): Promise<void> {
  const id = targetId(ctx);
  const start = ctx.flags.integer('start', { min: 1 });
  if (start === undefined) throw usageError('blocks replace requires --start N (one-based block index).');
  const end = ctx.flags.integer('end', { min: start }) ?? start;
  const expectedVersion = ctx.flags.integer('expected-version', { min: 1 });
  if (expectedVersion === undefined) throw usageError('blocks replace requires --expected-version N from blocks list.');
  ctx.flags.requireOne(['input', 'markdown'], 'Provide exactly one of --input or --markdown.');
  const input = ctx.flags.str('input');
  const file = input ?? ctx.flags.required('markdown');
  const text = await readInput(file, ctx.readStdin, MAX_FRAGMENT_BYTES);
  if (!text.trim()) throw usageError('Replacement content must not be empty; this command does not delete blocks.');
  const fragment = input !== undefined ? parseDocJson(text, 'Replacement editor JSON') : undefined;
  if (fragment?.doc.content.length === 0) throw usageError('Replacement must contain at least one block.');

  const api = ctx.api();
  const current = await snapshot(api, id);
  if (current.version !== expectedVersion) {
    throw conflictError('Document version conflict; run blocks list again before retrying.');
  }
  const previous = current.content.doc.content;
  if (end > previous.length) throw usageError('Block range exceeds the document (it has ' + previous.length + ' blocks).');

  let replacement: DocJson;
  if (fragment) {
    await renderDocPreview(api, '', fragment);
    replacement = fragment;
  } else {
    const converted = await api.post<{ content?: DocJson }>('/markdown/convert', { markdown: text });
    if (!isDocJson(converted?.content)) throw networkError('Target server returned invalid Markdown conversion.');
    replacement = converted.content;
  }
  const inserted = replacement.doc.content;
  if (!inserted.length) throw usageError('Replacement must contain at least one block.');
  const content: DocJson = { ...current.content, doc: { ...current.content.doc,
    content: [...previous.slice(0, start - 1), ...inserted, ...previous.slice(end)] } };

  const saved = await writeDocument(api, id, { expectedVersion, content }, ctx.commandName);
  if (typeof saved.id !== 'string' || saved.id.toLowerCase() !== id || !testVersion(saved.version) || saved.version <= expectedVersion) {
    throw networkError('The server did not confirm this block edit. Read the document before retrying.');
  }
  emitOk(ctx, ctx.commandName, { id, version: saved.version, replaced: { start, end }, insertedBlocks: inserted.length },
    'Replaced blocks ' + start + '-' + end + ' with ' + inserted.length + ' blocks. New version: ' + saved.version + '.');
}

const documentId = { name: 'ID', description: 'Document UUID.' };
const startFlag = { name: 'start', valueName: 'N', description: 'First top-level block; indexes start at 1.' };

export const blockCommands: CommandDefinition[] = [
  {
    name: 'blocks list', category: 'Documents',
    summary: 'Inspect versioned top-level document block indexes, headings and text previews',
    usage: 'blocks list ID [--start N] [--limit N] [--json]',
    details: 'Lists top-level editor blocks (including whole tables and lists) without marking the document visited.\n' +
      'Indexes refer only to the returned document version. If paging and versions change, restart from the first block.',
    flags: [startFlag, { name: 'limit', valueName: 'N', description: 'Maximum blocks per page (1-500; default 100).' }],
    positionals: [documentId],
    examples: ['mdocs blocks list DOCUMENT_ID --json', 'mdocs blocks list DOCUMENT_ID --start 101 --limit 50'],
    handler: listBlocks,
  },
  {
    name: 'blocks replace', category: 'Documents',
    summary: 'Replace one inclusive range of top-level blocks without rebuilding neighboring rich content',
    usage: 'blocks replace ID --start N [--end N] --expected-version N (--markdown FILE|- | --input FILE|-) [--json]',
    details: 'Use blocks list to find indexes and a version. Omit --end to replace only the starting block.\n' +
      'Input is Markdown or a native JSON document fragment. At least one replacement block is required.\n' +
      'This is a write. It keeps blocks outside the range as native nodes; it does not retarget existing comment anchors.',
    flags: [
      startFlag,
      { name: 'end', valueName: 'N', description: 'Last block to replace (inclusive; defaults to --start).' },
      { name: 'expected-version', valueName: 'N', description: 'Version returned by blocks list before edits.' },
      { name: 'markdown', valueName: 'FILE', description: 'Server-converted UTF-8 Markdown; - for stdin.' },
      { name: 'input', valueName: 'FILE', description: 'Native DocJson fragment; - for stdin.' },
    ],
    positionals: [documentId],
    examples: [
      'mdocs blocks replace DOCUMENT_ID --start 4 --expected-version 3 --markdown revised.md',
      'mdocs blocks replace DOCUMENT_ID --start 5 --end 7 --expected-version 3 --input fragment.json --json',
    ],
    handler: replaceBlocks,
  },
];
