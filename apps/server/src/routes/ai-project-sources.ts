import { Buffer } from 'node:buffer'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import {
  AI_FILE_LIMITS,
  decodeAiFileBase64,
  detectAiFileType,
  safeAiFileName,
  type AiFileMimeType,
} from '../lib/ai/index.js'
import { requireProject } from '../domain/ai-project-guards.js'
import { requireDoc } from '../domain/guards.js'
import { readLiveDocument } from '../domain/live-document-read.js'
import { documentPlainTextSnapshot } from '../lib/markdown/index.js'
import { attachmentDisposition } from './ai-files.js'
import type { RouteDeps } from './deps.js'

/**
 * Inputs attached to one AI project, shared the same way the project is.
 *
 * Read access comes from `ai_project_access`, keyed by the exact (project,
 * workspace, user) triple: the owner, an `edit` member, and a `chat` member all
 * see the project's sources, while anybody else gets the same generic 404 a
 * missing project gets. Adding or removing a source needs `owner` or `edit`; a
 * `chat` member is refused with 403 when adding and matches no row — the same
 * 404 as a missing source — when removing.
 *
 * The rows themselves stay physically owned by the project owner. Every insert,
 * quota count and reply-dedup lookup uses the project's own (workspace, user)
 * columns, never the caller's, so a source has exactly one home no matter which
 * member uploaded it. A reply snapshot may quote any settled, ongoing
 * conversation in the accessible project, whoever wrote it.
 */

/** What the caller may do with a project, as reported by the access view. */
type ProjectAccessRole = 'owner' | 'chat' | 'edit'

const SOURCE_LIMITS = {
  nameChars: 80,
  textChars: 24_000,
  searchChars: 12_000,
  maxSources: 20,
  maxTotalBytes: 64 * 1024 * 1024,
} as const

/** 8 MiB of bytes plus base64 expansion, with a little JSON overhead. */
const SOURCE_BODY_LIMIT = AI_FILE_LIMITS.uploadBodyLimit

const projectParamsSchema = z.object({ projectId: z.string().uuid() }).strict()
const sourceParamsSchema = z.object({
  projectId: z.string().uuid(),
  sourceId: z.string().uuid(),
}).strict()

const sourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('file'),
    name: z.string().trim().min(1).max(AI_FILE_LIMITS.maxNameChars),
    base64: z.string().min(1).max(AI_FILE_LIMITS.uploadBodyLimit),
  }).strict(),
  z.object({
    kind: z.literal('text'),
    name: z.string().trim().min(1).max(SOURCE_LIMITS.nameChars),
    text: z.string().min(1).max(SOURCE_LIMITS.textChars),
  }).strict(),
  z.object({
    kind: z.literal('reply'),
    chatId: z.string().uuid(),
    messageId: z.string().trim().min(1).max(200),
  }).strict(),
  z.object({ kind: z.literal('document'), documentId: z.string().uuid() }).strict(),
])

type SourceKind = 'file' | 'text' | 'reply' | 'document'

type SourceRecord = {
  id: string
  name: string
  kind: SourceKind
  mimeType: string
  size: number
  createdAt: Date
  documentId?: string | null
}

type StoredMessage = {
  id?: unknown
  role?: unknown
  content?: unknown
  status?: unknown
  kind?: unknown
}

type NewSource = {
  kind: SourceKind
  name: string
  mimeType: AiFileMimeType
  data: Buffer
  searchText: string | null
  chatId: string | null
  messageId: string | null
  documentId: string | null
  documentVersion: number | null
}

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store, max-age=0')
  reply.header('Pragma', 'no-cache')
  reply.header('Expires', '0')
  reply.header('X-Content-Type-Options', 'nosniff')
}

function sourceJson(source: SourceRecord) {
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    mimeType: source.mimeType,
    size: Number(source.size),
    createdAt: new Date(source.createdAt).toISOString(),
    ...(source.kind === 'document' ? { documentId: source.documentId ?? null } : {}),
  }
}

/**
 * Only the MIME types whose bytes are actually text are searchable. Everything
 * else (images, PDF, Office archives) stores NULL. NUL is removed because the
 * column feeds a text search, not a byte comparison.
 */
function searchTextFor(mimeType: string, value: string): string | null {
  if (!(mimeType.startsWith('text/') || mimeType === 'application/json')) return null
  return value.replace(/\u0000/g, '').slice(0, SOURCE_LIMITS.searchChars)
}

/** A short, human-readable label for a reply snapshot, derived from its text. */
function replyName(content: string): string {
  const firstLine = content.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '回复'
  const heading = firstLine.replace(/^#{1,6}(?:\s+|$)/, '').trim()
  const safe = safeAiFileName(heading)
  if (!safe) return '回复'
  return safe.slice(0, SOURCE_LIMITS.nameChars)
}

/**
 * Resolve one assistant message from the authoritative chat transcript.
 *
 * The chat must belong to the accessible project and workspace. It may have
 * been authored by any member, but an archived conversation is readable only by
 * the member who owns it. The message must be an assistant text turn that has
 * finished; legacy rows without a `status` or `kind` field count as complete
 * text turns. Anything else is ineligible and indistinguishable from a missing
 * message.
 */
async function resolveReply(
  client: Pick<typeof pool, 'query'>,
  input: { workspaceId: string; callerId: string; projectId: string; chatId: string; messageId: string },
): Promise<string | null> {
  const result = await client.query<{ messages: unknown }>(
    `SELECT messages FROM ai_chats
     WHERE id = $1 AND workspace_id = $2 AND project_id = $3
       AND (archived = false OR user_id = $4)`,
    [input.chatId, input.workspaceId, input.projectId, input.callerId],
  )
  const chat = result.rows[0]
  if (!chat || !Array.isArray(chat.messages)) return null

  const message = (chat.messages as StoredMessage[]).find((candidate) => {
    if (!candidate || String(candidate.id) !== input.messageId) return false
    if (candidate.role !== 'assistant') return false
    if (typeof candidate.content !== 'string') return false
    if (candidate.status !== undefined && candidate.status !== 'complete') return false
    if (candidate.kind !== undefined && candidate.kind !== 'text') return false
    return true
  })
  if (!message || typeof message.content !== 'string' || message.content.length === 0) return null
  return message.content.slice(0, SOURCE_LIMITS.textChars)
}

export function registerAiProjectSourceRoutes(app: FastifyInstance, deps: RouteDeps) {
  const readHandlers = [deps.authenticate.preHandler, deps.rateLimit(300, 60_000)]
  const writeHandlers = [deps.authenticate.preHandler, deps.rateLimit(120, 60_000)]

  app.get(
    '/api/v1/ai/projects/:projectId/sources',
    { preHandler: readHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(projectParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const auth = request as AuthRequest

      // A project the caller cannot see — missing, in another workspace, or
      // simply not shared with them — is indistinguishable from one that does
      // not exist. The access view is the only way in.
      if (!await requireProject(auth, reply, params.projectId)) return

      // Sources are physically owned by the project owner, so the join reaches
      // them through the project's own owner columns rather than the caller's.
      const result = await pool.query<SourceRecord>(
        `SELECT source.id, source.name, source.kind,
                source.mime_type AS "mimeType", source.size,
                source.created_at AS "createdAt", source.source_document_id AS "documentId"
         FROM ai_project_access AS access
         JOIN ai_projects AS project
           ON project.id = access.project_id
          AND project.workspace_id = access.workspace_id
         JOIN ai_project_sources AS source
           ON source.project_id = project.id
          AND source.workspace_id = project.workspace_id
          AND source.user_id = project.user_id
         WHERE access.project_id = $1
           AND access.workspace_id = $2
           AND access.user_id = $3
         ORDER BY source.created_at DESC, source.id DESC`,
        [params.projectId, auth.user.workspaceId, auth.user.sub],
      )
      return { sources: result.rows.map(sourceJson) }
    },
  )

  app.post(
    '/api/v1/ai/projects/:projectId/sources',
    { bodyLimit: SOURCE_BODY_LIMIT, preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(projectParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const input = parse(sourceSchema, request.body)
      if (!input) {
        return fail(
          reply,
          400,
          'INVALID_INPUT',
          'A source must be a valid file, text, reply, or document payload within the size limits.',
        )
      }
      const auth = request as AuthRequest

      // Resolve the document outside the project transaction. A room flush may
      // use the same pool; keeping it out of the locked transaction avoids
      // deadlocking deployments whose pool has one connection.
      let documentSnapshot: { id: string; title: string; text: string; version: number } | null = null
      if (input.kind === 'document') {
        // Keep the project permission check ahead of any document lookup so a
        // caller who cannot write this project learns nothing about a document.
        if (!await requireProject(auth, reply, params.projectId, 'edit')) return
        const currentAccess = await readLiveDocument(input.documentId, async () => {
          const access = await requireDoc(auth, reply, input.documentId)
          return access ?? null
        })
        if (!currentAccess) return
        const row = currentAccess.row
        const text = documentPlainTextSnapshot(row.content).slice(0, SOURCE_LIMITS.textChars)
        if (!text.trim()) return fail(reply, 404, 'DOCUMENT_NOT_FOUND', 'Document was not found or has no text to copy.')
        documentSnapshot = { id: row.id, title: row.title, text, version: row.version }
      }

      const client = await pool.connect()
      try {
        await client.query('BEGIN')

        // Locking the project row serialises concurrent inserts for the same
        // project, so the count/size quota below cannot be raced. The access
        // view supplies the caller's role and the project owner's own columns;
        // `FOR UPDATE OF project` locks the real row, never the view.
        const project = await client.query<{
          workspaceId: string
          projectOwnerId: string
          role: ProjectAccessRole
        }>(
          `SELECT project.workspace_id AS "workspaceId",
                  project.user_id AS "projectOwnerId",
                  access.role
           FROM ai_projects AS project
           JOIN ai_project_access AS access
             ON access.project_id = project.id
            AND access.workspace_id = project.workspace_id
            AND access.user_id = $3
           WHERE project.id = $1 AND project.workspace_id = $2
           FOR UPDATE OF project`,
          [params.projectId, auth.user.workspaceId, auth.user.sub],
        )
        const granted = project.rows[0]
        if (!granted) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
        }
        // A chat member may read the project and quote its conversations, but
        // changing its source list needs `owner` or `edit`.
        if (granted.role === 'chat') {
          await client.query('ROLLBACK')
          return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
        }

        // The stored row belongs to the project owner, not to the member who
        // uploaded it, so one project always has exactly one set of source rows.
        const owner = {
          workspaceId: granted.workspaceId,
          userId: granted.projectOwnerId,
          projectId: params.projectId,
        }

        // A repeated reply request returns the existing snapshot before the
        // original transcript is consulted or quota is checked, so a retry
        // still succeeds after the source chat has been deleted.
        if (input.kind === 'reply') {
          const existing = await client.query<SourceRecord>(
            `SELECT id, name, kind, mime_type AS "mimeType", size, created_at AS "createdAt"
             FROM ai_project_sources
             WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
               AND kind = 'reply' AND source_chat_id = $4 AND source_message_id = $5`,
            [owner.projectId, owner.workspaceId, owner.userId, input.chatId, input.messageId],
          )
          const replay = existing.rows[0]
          if (replay) {
            await client.query('COMMIT')
            return reply.code(200).send({ source: sourceJson(replay) })
          }
        }

        // Document copies are keyed by their original id. Identical retries do
        // not touch usage or spend quota; changed documents replace the snapshot.
        if (input.kind === 'document' && documentSnapshot) {
          const existing = await client.query<SourceRecord>(
            `SELECT id, name, kind, mime_type AS "mimeType", size, created_at AS "createdAt",
                    source_document_id AS "documentId", source_document_version AS "documentVersion", data
             FROM ai_project_sources
             WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
               AND kind = 'document' AND source_document_id = $4`,
            [owner.projectId, owner.workspaceId, owner.userId, documentSnapshot.id],
          )
          const previous = existing.rows[0] as (SourceRecord & { data?: Buffer; documentVersion?: number }) | undefined
          const name = (safeAiFileName(documentSnapshot.title) || '文档').slice(0, SOURCE_LIMITS.nameChars)
          const data = Buffer.from(documentSnapshot.text, 'utf8')
          if (previous) {
            // Requests capture the source before acquiring this project's lock.
            // A newer request may therefore commit first; never let a delayed
            // response replace that snapshot with an older document version.
            if (Number(previous.documentVersion ?? 0) > documentSnapshot.version) {
              await client.query('COMMIT')
              return reply.code(200).send({ source: sourceJson(previous) })
            }
            if (previous.name === name && previous.data?.equals(data)) {
              if (Number(previous.documentVersion ?? 0) < documentSnapshot.version) {
                await client.query(
                  `UPDATE ai_project_sources SET source_document_version = $2
                   WHERE id = $1 AND project_id = $3 AND workspace_id = $4 AND user_id = $5`,
                  [previous.id, documentSnapshot.version, owner.projectId, owner.workspaceId, owner.userId],
                )
              }
              await client.query('COMMIT')
              return reply.code(200).send({ source: sourceJson(previous) })
            }
            const usage = await client.query<{ total: string | null }>(
              `SELECT COALESCE(sum(size), 0)::bigint AS total FROM ai_project_sources
               WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3`,
              [owner.projectId, owner.workspaceId, owner.userId],
            )
            if (Number(usage.rows[0]?.total ?? 0) - Number(previous.size) + data.length > SOURCE_LIMITS.maxTotalBytes) {
              await client.query('ROLLBACK')
              return fail(reply, 409, 'SOURCE_QUOTA_EXCEEDED', 'A project holds at most 20 sources and 64 MiB in total.')
            }
            const updated = await client.query<SourceRecord>(
              `UPDATE ai_project_sources
                  SET name = $5, size = $6, data = $7, search_text = $8, source_document_version = $9
                WHERE id = $1 AND project_id = $2 AND workspace_id = $3 AND user_id = $4
                RETURNING id, name, kind, mime_type AS "mimeType", size,
                          created_at AS "createdAt", source_document_id AS "documentId"`,
              [previous.id, owner.projectId, owner.workspaceId, owner.userId, name, data.length, data,
                searchTextFor('text/plain', documentSnapshot.text), documentSnapshot.version],
            )
            await client.query('COMMIT')
            return reply.code(200).send({ source: sourceJson(updated.rows[0]!) })
          }
        }

        let created: NewSource
        if (input.kind === 'file') {
          const name = safeAiFileName(input.name)
          if (!name) {
            await client.query('ROLLBACK')
            return fail(reply, 400, 'INVALID_INPUT', 'The file name is invalid.')
          }
          const data = decodeAiFileBase64(input.base64)
          if (!data) {
            await client.query('ROLLBACK')
            return fail(reply, 400, 'INVALID_INPUT', 'File content must be valid Base64 and at most 8 MB.')
          }
          const mimeType = detectAiFileType(name, data)
          if (!mimeType) {
            await client.query('ROLLBACK')
            return fail(
              reply,
              415,
              'UNSUPPORTED_MEDIA_TYPE',
              'Only PNG/JPEG/WebP, PDF, UTF-8 TXT/MD/CSV/JSON, and DOCX/PPTX/XLSX files are supported.',
            )
          }
          created = {
            kind: 'file',
            name,
            mimeType,
            data,
            searchText: searchTextFor(mimeType, data.toString('utf8')),
            chatId: null,
            messageId: null,
            documentId: null,
            documentVersion: null,
          }
        } else if (input.kind === 'text') {
          const name = safeAiFileName(input.name)
          if (!name) {
            await client.query('ROLLBACK')
            return fail(reply, 400, 'INVALID_INPUT', 'The source name is invalid.')
          }
          created = {
            kind: 'text',
            name,
            mimeType: 'text/plain',
            data: Buffer.from(input.text, 'utf8'),
            searchText: searchTextFor('text/plain', input.text),
            chatId: null,
            messageId: null,
            documentId: null,
            documentVersion: null,
          }
        } else if (input.kind === 'reply') {
          const content = await resolveReply(client, {
            workspaceId: owner.workspaceId,
            callerId: auth.user.sub,
            projectId: owner.projectId,
            chatId: input.chatId,
            messageId: input.messageId,
          })
          if (!content) {
            await client.query('ROLLBACK')
            return fail(reply, 404, 'MESSAGE_NOT_FOUND', 'The reply is not available in this project.')
          }
          created = {
            kind: 'reply',
            name: replyName(content),
            mimeType: 'text/plain',
            data: Buffer.from(content, 'utf8'),
            searchText: searchTextFor('text/plain', content),
            chatId: input.chatId,
            messageId: input.messageId,
            documentId: null,
            documentVersion: null,
          }
        } else {
          if (!documentSnapshot) {
            await client.query('ROLLBACK')
            return fail(reply, 404, 'DOCUMENT_NOT_FOUND', 'Document was not found.')
          }
          const name = (safeAiFileName(documentSnapshot.title) || '文档').slice(0, SOURCE_LIMITS.nameChars)
          created = {
            kind: 'document', name, mimeType: 'text/plain',
            data: Buffer.from(documentSnapshot.text, 'utf8'),
            searchText: searchTextFor('text/plain', documentSnapshot.text),
            chatId: null, messageId: null, documentId: documentSnapshot.id, documentVersion: documentSnapshot.version,
          }
        }

        const usage = await client.query<{ count: number; total: string | null }>(
          `SELECT count(*)::int AS count, COALESCE(sum(size), 0)::bigint AS total
           FROM ai_project_sources
           WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3`,
          [owner.projectId, owner.workspaceId, owner.userId],
        )
        const count = usage.rows[0]?.count ?? 0
        const total = Number(usage.rows[0]?.total ?? 0)
        if (count >= SOURCE_LIMITS.maxSources
          || total + created.data.length > SOURCE_LIMITS.maxTotalBytes) {
          await client.query('ROLLBACK')
          return fail(
            reply,
            409,
            'SOURCE_QUOTA_EXCEEDED',
            'A project holds at most 20 sources and 64 MiB in total.',
          )
        }

        const inserted = await client.query<SourceRecord>(
          `INSERT INTO ai_project_sources(
             project_id, workspace_id, user_id, kind, name, mime_type, size, data,
             search_text, source_chat_id, source_message_id, source_document_id, source_document_version
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           RETURNING id, name, kind, mime_type AS "mimeType", size, created_at AS "createdAt",
                     source_document_id AS "documentId"`,
          [
            owner.projectId,
            owner.workspaceId,
            owner.userId,
            created.kind,
            created.name,
            created.mimeType,
            created.data.length,
            created.data,
            created.searchText,
            created.chatId,
            created.messageId,
            created.documentId,
            created.documentVersion,
          ],
        )
        await client.query('COMMIT')
        return reply.code(201).send({ source: sourceJson(inserted.rows[0]!) })
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    },
  )

  app.get(
    '/api/v1/ai/projects/:projectId/sources/:sourceId',
    { preHandler: readHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(sourceParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project and source ids must be UUIDs.')
      const auth = request as AuthRequest

      // Read access comes from the sharing view; the bytes themselves are
      // reached through the project's owner columns, never the caller's.
      const result = await pool.query<{
        name: string
        mimeType: string
        size: number
        data: Buffer
      }>(
        `SELECT source.name, source.mime_type AS "mimeType", source.size, source.data
         FROM ai_project_access AS access
         JOIN ai_projects AS project
           ON project.id = access.project_id
          AND project.workspace_id = access.workspace_id
         JOIN ai_project_sources AS source
           ON source.project_id = project.id
          AND source.workspace_id = project.workspace_id
          AND source.user_id = project.user_id
         WHERE access.project_id = $1
           AND access.workspace_id = $2
           AND access.user_id = $3
           AND source.id = $4`,
        [params.projectId, auth.user.workspaceId, auth.user.sub, params.sourceId],
      )
      const source = result.rows[0]
      if (!source || !Buffer.isBuffer(source.data) || source.data.length !== Number(source.size)) {
        return fail(reply, 404, 'SOURCE_NOT_FOUND', 'Source was not found.')
      }

      reply.header('Content-Type', source.mimeType)
      reply.header('Content-Length', String(source.size))
      reply.header('Content-Disposition', attachmentDisposition(source.name))
      return reply.send(source.data)
    },
  )

  app.delete(
    '/api/v1/ai/projects/:projectId/sources/:sourceId',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(sourceParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project and source ids must be UUIDs.')
      const auth = request as AuthRequest

      // The access view decides who may remove a source, and the role filter is
      // part of the DELETE itself: a `chat` member, a foreign workspace and a
      // missing source all match no row and answer the same 404.
      const result = await pool.query(
        `DELETE FROM ai_project_sources
         USING ai_projects AS project, ai_project_access AS access
         WHERE ai_project_sources.id = $1
           AND ai_project_sources.project_id = $2
           AND ai_project_sources.workspace_id = $3
           AND project.id = ai_project_sources.project_id
           AND project.workspace_id = ai_project_sources.workspace_id
           AND ai_project_sources.user_id = project.user_id
           AND access.project_id = project.id
           AND access.workspace_id = project.workspace_id
           AND access.user_id = $4
           AND access.role IN ('owner', 'edit')
         RETURNING ai_project_sources.id`,
        [params.sourceId, params.projectId, auth.user.workspaceId, auth.user.sub],
      )
      if (!result.rowCount) return fail(reply, 404, 'SOURCE_NOT_FOUND', 'Source was not found.')
      return reply.code(204).send()
    },
  )
}
