import type { CommandContext, CommandDefinition } from '../command.js';
import { readJson } from '../compose.js';
import { CliError, EXIT, messageOf, networkError, usageError } from '../errors.js';
import type { Cell } from '../output.js';
import type { DocJson } from '../types.js';
import { readInput, renderDocPreview, requireDocJson, uuidArgument, writeDocument } from './support.js';

const MAX_UPDATES = 50;
const MAX_PLAN_BYTES = 1024 * 1024;
const FIELDS = ['title', 'parentId', 'content'] as const;

type MutationField = typeof FIELDS[number];
type Body = { expectedVersion: number; title?: string; parentId?: string | null; content?: DocJson };
type Update = { id: string; fields: MutationField[]; body: Body };
type Entry = { id: string; expectedVersion: number; fields: MutationField[] } & (
  { status: 'planned' | 'skipped' } |
  { status: 'updated'; version: number } |
  { status: 'failed' | 'conflict' | 'unconfirmed'; exitCode: number; error: string }
);

function knownObject(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw usageError(label + ' must be an object.');
  if (Object.keys(value).some(key => !allowed.includes(key))) throw usageError(label + ' contains unsupported fields.');
  return value as Record<string, unknown>;
}

function readPlan(text: string): Update[] {
  const { updates } = knownObject(readJson(text), ['updates'], 'Batch plan');
  if (!Array.isArray(updates) || updates.length < 1 || updates.length > MAX_UPDATES) {
    throw usageError('Batch plan must contain 1 to ' + MAX_UPDATES + ' updates.');
  }

  const seen = new Set<string>();
  return updates.map((value: unknown, index): Update => {
    const label = 'updates[' + index + ']';
    const item = knownObject(value, ['id', 'expectedVersion', ...FIELDS], label);
    if (typeof item.id !== 'string') throw usageError(label + '.id must be a document UUID.');
    const id = uuidArgument(item.id, label + '.id').toLowerCase();
    if (seen.has(id)) throw usageError(label + '.id duplicates an earlier update.');
    seen.add(id);
    if (typeof item.expectedVersion !== 'number' || !Number.isSafeInteger(item.expectedVersion) || item.expectedVersion < 1) {
      throw usageError(label + '.expectedVersion must be a positive integer.');
    }
    const body: Body = { expectedVersion: item.expectedVersion };
    if (item.title !== undefined) {
      if (typeof item.title !== 'string' || !item.title.trim() || item.title.trim().length > 500) {
        throw usageError(label + '.title must contain 1 to 500 characters.');
      }
      body.title = item.title.trim();
    }
    const parent = item.parentId;
    if (parent !== undefined) {
      if (parent !== null && typeof parent !== 'string') throw usageError(label + '.parentId must be a folder UUID or null.');
      body.parentId = parent === null ? null : uuidArgument(parent, label + '.parentId').toLowerCase();
      if (body.parentId === id) throw usageError(label + '.parentId cannot be the same as its document id.');
    }
    if (item.content !== undefined) body.content = requireDocJson(item.content, label + '.content');
    const fields = FIELDS.filter(key => Object.hasOwn(body, key));
    if (!fields.length) throw usageError(label + ' needs title, parentId or content.');
    return { id, body, fields };
  });
}

function printResult(ctx: CommandContext, mode: 'dry-run' | 'apply', results: Entry[], exitCode: number) {
  if (ctx.out.json) {
    ctx.out.envelope(ctx.commandName, { mode, atomic: false, results }, exitCode === EXIT.OK);
    return;
  }
  ctx.out.line(mode === 'dry-run'
    ? 'Plan validated locally. No requests sent. Use --apply to write.'
    : 'Applied sequentially; updates are not atomic.');
  ctx.out.table([{ header: 'id' }, { header: 'expected' }, { header: 'fields' }, { header: 'status' }, { header: 'result' }],
    results.map((entry): Cell[] => [
      entry.id, String(entry.expectedVersion), entry.fields.join(','), entry.status,
      'version' in entry ? 'version ' + entry.version : 'error' in entry ? entry.error : '-'
    ]));
}

async function batchUpdate(ctx: CommandContext): Promise<number> {
  ctx.flags.exclusive(['apply', 'dry-run'], 'Use only one of --apply and --dry-run.');
  const plan = readPlan(await readInput(ctx.flags.required('input'), ctx.readStdin, MAX_PLAN_BYTES));
  const base = ({ id, body, fields }: Update) => ({ id, expectedVersion: body.expectedVersion, fields });
  if (!ctx.flags.bool('apply')) {
    printResult(ctx, 'dry-run', plan.map(update => ({ ...base(update), status: 'planned' })), EXIT.OK);
    return EXIT.OK;
  }

  const api = ctx.api();
  // Validate the editor-native schema against the target server before any PUT.
  // The render route returns HTML but does not save a document or change its version.
  for (const [index, { id, body }] of plan.entries()) {
    if (!body.content) continue;
    try {
      await renderDocPreview(api, body.title ?? 'Batch content validation', body.content);
    } catch (error) {
      throw new CliError('updates[' + index + '] (' + id + ') failed native content validation. No document writes sent. ' +
        messageOf(error), error instanceof CliError ? error.exitCode : EXIT.ERROR);
    }
  }

  const results: Entry[] = [];
  let exitCode: number = EXIT.OK;
  let stopped = false;
  for (const item of plan) {
    if (stopped) {
      results.push({ ...base(item), status: 'skipped' });
      continue;
    }
    try {
      const doc = await writeDocument(api, item.id, item.body, 'batch update');
      if (doc.id?.toLowerCase() !== item.id || !Number.isSafeInteger(doc.version) || doc.version <= item.body.expectedVersion) {
        throw networkError('Target server did not confirm the update. Read the latest version before any retry.');
      }
      results.push({ ...base(item), status: 'updated', version: doc.version });
    } catch (error) {
      const code = error instanceof CliError ? error.exitCode : EXIT.ERROR;
      if (exitCode === EXIT.OK || code === EXIT.CONFLICT) exitCode = code;
      stopped = code === EXIT.NETWORK || code === EXIT.ERROR;
      results.push({
        ...base(item),
        status: code === EXIT.CONFLICT ? 'conflict' : stopped ? 'unconfirmed' : 'failed',
        exitCode: code,
        error: messageOf(error) + (stopped ? ' Do not blindly retry; read the document first.' : ''),
      });
    }
  }
  printResult(ctx, 'apply', results, exitCode);
  return exitCode;
}

export const batchUpdateCommand: CommandDefinition = {
  name: 'batch update', category: 'Documents',
  summary: 'Plan or apply a version-checked batch of document edits',
  usage: 'batch update --input FILE|- [--dry-run | --apply] [--json]',
  details: 'JSON: {"updates":[{"id":"UUID","expectedVersion":3,"title":"Renamed","parentId":null}]}\n' +
    'Each item needs a unique document/folder ID, expectedVersion and at least one of title, parentId or content.\n' +
    'Null parentId moves to root. Native content fully replaces the body; omit it to preserve the current body.\n' +
    'Default runs offline. --apply validates native replacements on the server before any write, then writes in plan order.\n' +
    'Not atomic. Read results before retrying: earlier writes may succeed while later items conflict or fail.',
  flags: [
    { name: 'input', valueName: 'FILE', description: 'UTF-8 JSON plan (1-50 items, 1 MiB max); - for stdin.' },
    { name: 'dry-run', kind: 'boolean', description: 'Validate and summarize the plan offline. Default.' },
    { name: 'apply', kind: 'boolean', description: 'Explicitly execute the plan against the selected Docs instance.' },
  ],
  positionals: [],
  localOnly: flags => !flags.bool('apply') || flags.bool('dry-run'),
  examples: ['mdocs batch update --input changes.json --json', 'mdocs batch update --input changes.json --apply --json'],
  handler: batchUpdate,
};
