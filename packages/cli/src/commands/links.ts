import type { CommandContext, CommandDefinition } from '../command.js';
import { networkError, usageError } from '../errors.js';
import { emitOk, formatTimestamp, requirePositional, uuidArgument } from './support.js';

type Link = { id: string; permission: string; expiresAt: string | null; createdAt: string; token?: string };
const target = { name: 'ID', description: 'Document UUID.' };
const yes = { name: 'yes', kind: 'boolean' as const, description: 'Confirm this change.' };

function documentLinks(ctx: CommandContext) {
  const documentId = uuidArgument(requirePositional(ctx, 0, 'document id'), 'Document id');
  return { documentId, path: '/documents/' + documentId + '/share-link' };
}

export const linkCommands: CommandDefinition[] = [
  {
    name: 'links list', category: 'Sharing', summary: 'List public-link metadata (no secret tokens)',
    usage: 'links list ID', flags: [], positionals: [target], examples: ['mdocs links list DOCUMENT_ID --json'],
    async handler(ctx) {
      const { documentId, path } = documentLinks(ctx);
      const { shareLinks } = await ctx.api().get<{ shareLinks: Link[] }>(path);
      if (ctx.out.json) return ctx.out.envelope(ctx.commandName, { documentId, shareLinks });
      ctx.out.table([{ header: 'id' }, { header: 'permission' }, { header: 'expires' }],
        shareLinks.map(link => [link.id, link.permission, formatTimestamp(link.expiresAt)]));
    },
  },
  {
    name: 'links create', category: 'Sharing', summary: 'Create an expiring public link (reveals a secret once)',
    usage: 'links create ID --yes [--days N] [--permission viewer|commenter]',
    details: 'Anyone holding this token can read the document. Do not log its output. Default expiry 7 days.',
    flags: [yes, { name: 'days', description: 'Expiry in days (1–365).', valueName: 'N' },
      { name: 'permission', description: 'Link permission, defaults to viewer.', valueName: 'ROLE' }],
    positionals: [target], examples: ['mdocs links create DOCUMENT_ID --days 3 --yes'],
    async handler(ctx) {
      const { documentId, path } = documentLinks(ctx);
      if (!ctx.flags.bool('yes')) throw usageError('Public link creation requires --yes.');
      const permission = ctx.flags.choice('permission', ['viewer', 'commenter'] as const) ?? 'viewer';
      const expiresInDays = ctx.flags.integer('days', { min: 1, max: 365 }) ?? 7;
      const { shareLink } = await ctx.api().post<{ shareLink: Link }>(path, { permission, expiresInDays });
      if (!shareLink?.token) throw networkError('The server did not return a share token. Check links list before retrying.');
      const url = ctx.api().server + '/shared/' + encodeURIComponent(shareLink.token);
      if (ctx.out.json) return ctx.out.envelope(ctx.commandName, { documentId, shareLink, url });
      ctx.out.line(url);
    },
  },
  {
    name: 'links revoke', category: 'Sharing', summary: 'Revoke one public link',
    usage: 'links revoke ID LINK_ID --yes', flags: [yes],
    positionals: [target, { name: 'LINK_ID', description: 'Share-link UUID (not the token).' }],
    examples: ['mdocs links revoke DOCUMENT_ID LINK_ID --yes'],
    async handler(ctx) {
      const { documentId, path } = documentLinks(ctx);
      const linkId = uuidArgument(requirePositional(ctx, 1, 'link id'), 'Link id');
      if (!ctx.flags.bool('yes')) throw usageError('Revoking a link requires --yes.');
      await ctx.api().delete(path + '/' + linkId);
      emitOk(ctx, ctx.commandName, { documentId, linkId }, 'Revoked link ' + linkId + '.');
    },
  },
];
