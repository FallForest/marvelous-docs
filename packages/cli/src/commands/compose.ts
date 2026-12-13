import type { CommandContext, CommandDefinition } from '../command.js';
import { composeReport, readJson } from '../compose.js';
import { networkError, usageError } from '../errors.js';
import type { Document } from '../types.js';
import { emitDocument, readInput, renderDocPreview, uuidArgument, writeDocument } from './support.js';

async function compose(ctx: CommandContext) {
  const file = ctx.flags.required('input');
  const dryRun = ctx.flags.bool('dry-run');
  const preview = ctx.flags.str('preview');
  const replace = ctx.flags.str('replace');
  const expectedVersion = ctx.flags.integer('expected-version', { min: 1 });
  if ((replace === undefined) !== (expectedVersion === undefined)) {
    throw usageError('Replacing a report requires both --replace ID and --expected-version N.');
  }
  if (replace) uuidArgument(replace, '--replace');
  if (dryRun && preview) throw usageError('Choose --dry-run or --preview, not both.');
  const report = composeReport(readJson(await readInput(file, ctx.readStdin)), ctx.flags.str('title'));
  const parent = ctx.flags.str('parent');
  const payload = {
    ...report,
    ...(parent ? { parentId: parent === 'root' ? null : uuidArgument(parent, '--parent') } : {}),
    ...(replace ? { expectedVersion } : {}),
  };
  if (dryRun) {
    ctx.out.value(payload);
    return;
  }
  if (preview) {
    await ctx.out.write(await renderDocPreview(ctx.api(), report.title, report.content), preview);
    return;
  }
  const doc = replace
    ? await writeDocument(ctx.api(), replace, payload, 'compose')
    : (await ctx.api().post<{ document: Document }>('/documents', payload))?.document;
  if (!doc) throw networkError('No document returned by the server.');
  emitDocument(ctx, 'compose', doc, replace ? 'Replaced' : 'Created');
}

export const composeCommand: CommandDefinition = {
  name: 'compose', category: 'Documents',
  summary: 'Build a styled native report with a summary, headings, tables and tasks',
  usage: 'compose --input FILE|- [--title TITLE] [--parent ID|root] [--dry-run | --preview FILE|-] [--replace ID --expected-version N]',
  details: 'JSON: {"title":"Review","summary":"On track","sections":[{"heading":"Metrics","table":{"columns":["Item","Count"],"rows":[["Ready",5]]}}]}\nSections may contain body (text), bullets (text[]), table, tasks ([{"text":"Ship","checked":false}]).\nWithout preview/dry run this creates a document, or fully replaces one with --replace.',
  flags: [
    { name: 'input', valueName: 'FILE', description: 'Structured JSON report; - for stdin.' },
    { name: 'title', valueName: 'TITLE', description: 'Override title.' },
    { name: 'parent', valueName: 'ID', description: 'Set parent folder, or root. Omit to keep current location on replacement.' },
    { name: 'dry-run', kind: 'boolean', description: 'Print the native request locally without credentials or API calls.' },
    { name: 'preview', valueName: 'FILE', description: 'Render HTML on the selected server without saving a document.' },
    { name: 'replace', valueName: 'ID', description: 'Replace a document instead of creating one.' },
    { name: 'expected-version', valueName: 'N', description: 'Version read before replacement.' },
  ],
  positionals: [],
  examples: ['mdocs compose --input report.json --dry-run', 'mdocs compose --input report.json --preview report.html', 'mdocs compose --input report.json --json'],
  localOnly: flags => flags.bool('dry-run'),
  handler: compose,
};
