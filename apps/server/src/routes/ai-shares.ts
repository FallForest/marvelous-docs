import { Buffer, type Buffer as BufferType } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import { AI_LIMITS, rasterKind, replyQuoteTextSchema, safeCitationUrl, safeImageUrl } from '../lib/ai/index.js'
import type { RouteDeps } from './deps.js'

/**
 * Public snapshots of a private AI chat.
 *
 * The snapshot is built here, once, from the owner's current transcript. It
 * never stores message ids, files, versions, errors, prompts, settings, raw
 * data URLs, or live chat references. A public read only ever sees that stored
 * projection, so later edits to the chat cannot change or reveal more.
 */

const SHARE_LIMIT = 20
const MAX_MESSAGES = 160
const MAX_TITLE_CHARS = 500
const MAX_SOURCES = 30
const MAX_SNAPSHOT_CHARS = 2_400_000
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/
const UUID = z.string().uuid()

type SnapshotSource = {
  url: string
  title: string
  startIndex: number
  endIndex: number
}

type SnapshotMessage = {
  role: 'user' | 'assistant'
  content: string
  replyQuote?: { text: string }
  sources?: SnapshotSource[]
  image?: { assetId: string }
}

type Snapshot = {
  title: string
  messages: SnapshotMessage[]
}

const chatIdParams = z.object({ chatId: z.string().uuid() }).strict()
const shareIdParams = z.object({
  chatId: z.string().uuid(),
  id: z.string().uuid(),
}).strict()
const publicTokenParams = z.object({ token: z.string().regex(TOKEN_PATTERN) }).strict()
const publicAssetParams = z.object({
  token: z.string().regex(TOKEN_PATTERN),
  assetId: z.string().uuid(),
}).strict()
const accountSharesQuery = z.object({
  cursor: z.string().max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
}).strict()
const accountSharesCursor = z.object({
  at: z.string().datetime({ precision: 6 }),
  id: z.string().uuid(),
}).strict()

function decodeAccountSharesCursor(value: string) {
  try {
    return parse(accountSharesCursor, JSON.parse(Buffer.from(value, 'base64url').toString('utf8')))
  } catch {
    return null
  }
}

const publicSourceSchema = z.object({
  url: z.string().max(4_096).refine((value) => safeCitationUrl(value) !== null),
  title: z.string().trim().min(1).max(4_096),
  startIndex: z.number().int().nonnegative(),
  endIndex: z.number().int().nonnegative(),
}).refine((value) => value.endIndex > value.startIndex, { path: ['endIndex'] })

const publicMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(AI_LIMITS.outputChars),
  replyQuote: replyQuoteTextSchema.optional(),
  sources: z.array(publicSourceSchema).max(MAX_SOURCES).optional(),
  image: z.object({ assetId: z.string().uuid() }).optional(),
})

const publicSnapshotSchema = z.object({
  title: z.string().max(MAX_TITLE_CHARS),
  messages: z.array(publicMessageSchema).max(MAX_MESSAGES),
})

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store, max-age=0')
  reply.header('Pragma', 'no-cache')
  reply.header('Expires', '0')
  reply.header('X-Content-Type-Options', 'nosniff')
}

/** Public responses are anonymous but still carry the no-index/no-referrer contract. */
function publicHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store')
  reply.header('Pragma', 'no-cache')
  reply.header('Expires', '0')
  reply.header('Referrer-Policy', 'no-referrer')
  reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive')
  reply.header('X-Content-Type-Options', 'nosniff')
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function isRole(value: unknown): value is 'user' | 'assistant' {
  return value === 'user' || value === 'assistant'
}

function snapshotSource(value: unknown, contentLength: number): SnapshotSource | null {
  const source = record(value)
  if (!source) return null
  const url = safeCitationUrl(source.url)
  const title = typeof source.title === 'string' ? source.title.trim() : ''
  const startIndex = source.startIndex
  const endIndex = source.endIndex
  if (!url || !title || title.length > 4_096) return null
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex)) return null
  const start = startIndex as number
  const end = endIndex as number
  if (start < 0 || end <= start || end > contentLength) return null
  return { url, title, startIndex: start, endIndex: end }
}

/**
 * Build the only fields a public reader may see. Malformed entries are
 * omitted; an oversized transcript rejects the whole share.
 */
function buildSnapshot(titleValue: unknown, messagesValue: unknown): { snapshot: Snapshot; assetIds: string[] } | null {
  if (!Array.isArray(messagesValue) || messagesValue.length > MAX_MESSAGES) return null
  const title = typeof titleValue === 'string' ? titleValue.slice(0, MAX_TITLE_CHARS) : ''
  const messages: SnapshotMessage[] = []
  const assetIds = new Set<string>()
  let totalChars = title.length

  for (const value of messagesValue) {
    const message = record(value)
    if (!message) continue
    const role = message.role
    if (!isRole(role)) continue
    const content = typeof message.content === 'string' ? message.content : ''
    if (content.length > AI_LIMITS.outputChars) return null
    totalChars += content.length
    if (totalChars > MAX_SNAPSHOT_CHARS) return null

    const publicMessage: SnapshotMessage = { role, content }

    const replyQuote = record(message.replyQuote)
    if (role === 'user' && typeof replyQuote?.text === 'string') {
      const text = replyQuote.text.trim()
      if (text && text.length <= 3600) {
        totalChars += text.length
        if (totalChars > MAX_SNAPSHOT_CHARS) return null
        publicMessage.replyQuote = { text }
      }
    }

    if (Array.isArray(message.sources)) {
      const sources: SnapshotSource[] = []
      for (const sourceValue of message.sources.slice(0, MAX_SOURCES)) {
        const source = snapshotSource(sourceValue, content.length)
        if (!source) continue
        totalChars += source.url.length + source.title.length
        if (totalChars > MAX_SNAPSHOT_CHARS) return null
        sources.push(source)
      }
      if (sources.length) publicMessage.sources = sources
    }

    const image = record(message.image)
    const assetId = image?.assetId
    if (typeof assetId === 'string' && UUID.safeParse(assetId).success) {
      publicMessage.image = { assetId }
      assetIds.add(assetId)
    }

    // An empty streaming shell or a stopped turn has no visible text and no
    // public attachment; it is not useful in a read-only snapshot.
    if (publicMessage.content || publicMessage.replyQuote || publicMessage.sources || publicMessage.image) messages.push(publicMessage)
  }

  return { snapshot: { title, messages }, assetIds: [...assetIds] }
}

async function ownsChat(chatId: string, workspaceId: string, userId: string): Promise<boolean> {
  const result = await pool.query(
    'SELECT 1 FROM ai_chats WHERE id=$1 AND workspace_id=$2 AND user_id=$3',
    [chatId, workspaceId, userId],
  )
  return Boolean(result.rowCount)
}

export function registerAiShareRoutes(app: FastifyInstance, deps: RouteDeps) {
  const readHandlers = [deps.authenticate.preHandler, deps.rateLimit(300, 60_000)]
  const writeHandlers = [deps.authenticate.preHandler, deps.rateLimit(60, 60_000)]

  app.get('/api/v1/ai/chat-shares', { preHandler: readHandlers }, async (request, reply) => {
    noStore(reply)
    const query = parse(accountSharesQuery, request.query)
    if (!query) return fail(reply, 400, 'INVALID_INPUT', 'Provide a limit between 1 and 50 and an optional share cursor.')
    const limit = query.limit ?? 25
    const cursor = query.cursor === undefined ? null : decodeAccountSharesCursor(query.cursor)
    if (query.cursor !== undefined && !cursor) return fail(reply, 400, 'INVALID_CURSOR', 'The share cursor is invalid.')
    const auth = request as AuthRequest
    const result = await pool.query<{ id: string; chatId: string; title: string; createdAt: Date; cursorAt: string }>(
      `SELECT share.id, share.chat_id AS "chatId",
              share.snapshot->>'title' AS title,
              share.created_at AS "createdAt",
              to_char(share.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM ai_chat_shares AS share
       WHERE share.workspace_id=$1 AND share.user_id=$2
         AND ($3::timestamptz IS NULL OR (share.created_at, share.id) < ($3, $4::uuid))
       ORDER BY share.created_at DESC, share.id DESC
       LIMIT $5`,
      [auth.user.workspaceId, auth.user.sub, cursor?.at ?? null, cursor?.id ?? null, limit + 1],
    )
    const page = result.rows.slice(0, limit)
    const last = page.at(-1)
    const nextCursor = result.rows.length > limit && last
      ? Buffer.from(JSON.stringify({ at: last.cursorAt, id: last.id })).toString('base64url')
      : null
    const shares = page.map(({ id, chatId, title, createdAt }) => ({ id, chatId, title, createdAt }))
    return { shares, nextCursor }
  })

  app.delete('/api/v1/ai/chat-shares', { preHandler: writeHandlers }, async (request, reply) => {
    noStore(reply)
    const auth = request as AuthRequest
    const result = await pool.query(
      `DELETE FROM ai_chat_shares
       WHERE workspace_id=$1 AND user_id=$2`,
      [auth.user.workspaceId, auth.user.sub],
    )
    return { revoked: result.rowCount ?? 0 }
  })

  app.get('/api/v1/ai/chats/:chatId/shares', { preHandler: readHandlers }, async (request, reply) => {
    noStore(reply)
    const params = parse(chatIdParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id must be a UUID.')
    const auth = request as AuthRequest
    if (!await ownsChat(params.chatId, auth.user.workspaceId, auth.user.sub)) {
      return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
    }

    const result = await pool.query(
      `SELECT id, created_at AS "createdAt" FROM ai_chat_shares
       WHERE chat_id=$1 AND workspace_id=$2 AND user_id=$3
       ORDER BY created_at DESC, id DESC`,
      [params.chatId, auth.user.workspaceId, auth.user.sub],
    )
    return { shares: result.rows }
  })

  app.post('/api/v1/ai/chats/:chatId/shares', { preHandler: writeHandlers }, async (request, reply) => {
    noStore(reply)
    const params = parse(chatIdParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id must be a UUID.')
    const auth = request as AuthRequest
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // Locking the chat row serialises the count and insert, so two concurrent
      // requests cannot take the per-chat cap over its limit. The current
      // project's sharing state is read in the same statement so the refusal
      // below and the snapshot insert cannot be split by a role change.
      const chat = await client.query<{ title: unknown; messages: unknown; projectShared: boolean }>(
        `SELECT chat.title, chat.messages,
                coalesce(project.is_shared, false) AS "projectShared"
         FROM ai_chats AS chat
         LEFT JOIN ai_projects AS project
           ON project.id = chat.project_id
          AND project.workspace_id = chat.workspace_id
         WHERE chat.id=$1 AND chat.workspace_id=$2 AND chat.user_id=$3
         FOR UPDATE OF chat`,
        [params.chatId, auth.user.workspaceId, auth.user.sub],
      )
      if (!chat.rowCount) {
        await client.query('ROLLBACK')
        return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
      }
      // A chat that currently belongs to a shared project is other members'
      // shared context, so it must never become an anonymous public link.
      if (chat.rows[0]!.projectShared) {
        await client.query('ROLLBACK')
        return fail(
          reply,
          409,
          'PROJECT_SHARED',
          'Chats in a shared project cannot be shared publicly.',
        )
      }

      const count = await client.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM ai_chat_shares WHERE chat_id=$1',
        [params.chatId],
      )
      if (count.rows[0]!.count >= SHARE_LIMIT) {
        await client.query('ROLLBACK')
        return fail(
          reply,
          409,
          'SHARE_LIMIT_REACHED',
          `A chat can have at most ${SHARE_LIMIT} share links. Revoke one before creating another.`,
        )
      }

      const built = buildSnapshot(chat.rows[0]!.title, chat.rows[0]!.messages)
      if (!built) {
        await client.query('ROLLBACK')
        return fail(reply, 409, 'SNAPSHOT_INVALID', 'Chat history is too large or malformed to share.')
      }

      // A transcript may only carry an image asset that the same owner can
      // still read. Non-owned references are dropped from the snapshot.
      const owned = new Set<string>()
      if (built.assetIds.length) {
        const assets = await client.query<{ id: string }>(
          `SELECT id FROM ai_chat_assets
           WHERE workspace_id=$1 AND user_id=$2 AND id = ANY($3::uuid[])`,
          [auth.user.workspaceId, auth.user.sub, built.assetIds],
        )
        for (const row of assets.rows) owned.add(row.id)
      }
      for (const message of built.snapshot.messages) {
        if (message.image && !owned.has(message.image.assetId)) delete message.image
      }

      const token = randomBytes(24).toString('base64url')
      const result = await client.query<{ id: string; createdAt: Date }>(
        `INSERT INTO ai_chat_shares(chat_id, workspace_id, user_id, token_hash, snapshot)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         RETURNING id, created_at AS "createdAt"`,
        [params.chatId, auth.user.workspaceId, auth.user.sub, hashToken(token), JSON.stringify(built.snapshot)],
      )
      await client.query('COMMIT')
      return reply.code(201).send({ share: { ...result.rows[0]!, token } })
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })

  app.delete('/api/v1/ai/chats/:chatId/shares/:id', { preHandler: writeHandlers }, async (request, reply) => {
    noStore(reply)
    const params = parse(shareIdParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id and share id must be UUIDs.')
    const auth = request as AuthRequest
    if (!await ownsChat(params.chatId, auth.user.workspaceId, auth.user.sub)) {
      return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
    }

    const removed = await pool.query(
      `DELETE FROM ai_chat_shares
       WHERE id=$1 AND chat_id=$2 AND workspace_id=$3 AND user_id=$4
       RETURNING id`,
      [params.id, params.chatId, auth.user.workspaceId, auth.user.sub],
    )
    if (!removed.rowCount) return fail(reply, 404, 'SHARE_NOT_FOUND', 'Share link was not found.')
    return reply.code(204).send()
  })

  /**
   * Public read of a stored snapshot. Malformed, unknown, and revoked tokens
   * are intentionally indistinguishable: all are a 404 without database detail.
   * The token is also dead once its current chat belongs to a shared project,
   * even though the snapshot itself was taken before that happened.
   */
  app.get('/api/v1/shared/ai/:token', { preHandler: [deps.rateLimit(120, 60_000)] }, async (request, reply) => {
    publicHeaders(reply)
    const params = parse(publicTokenParams, request.params)
    if (!params) return fail(reply, 404, 'SHARE_NOT_FOUND', 'Share link is invalid or revoked.')

    const result = await pool.query<{ snapshot: unknown; createdAt: Date }>(
      `SELECT share.snapshot, share.created_at AS "createdAt"
       FROM ai_chat_shares AS share
       JOIN ai_chats AS chat
         ON chat.id = share.chat_id
        AND chat.workspace_id = share.workspace_id
       LEFT JOIN ai_projects AS project
         ON project.id = chat.project_id
        AND project.workspace_id = chat.workspace_id
       WHERE share.token_hash=$1
         AND coalesce(project.is_shared, false) = false`,
      [hashToken(params.token)],
    )
    if (!result.rowCount) return fail(reply, 404, 'SHARE_NOT_FOUND', 'Share link is invalid or revoked.')
    const snapshot = parse(publicSnapshotSchema, result.rows[0]!.snapshot)
    if (!snapshot) return fail(reply, 404, 'SHARE_NOT_FOUND', 'Share link is invalid or revoked.')

    return {
      chat: {
        title: snapshot.title,
        messages: snapshot.messages,
        createdAt: result.rows[0]!.createdAt,
      },
    }
  })

  /**
   * A public image is served only when the immutable snapshot names its asset
   * and that asset belongs to the snapshot's workspace and user. Bytes are
   * re-sniffed as a raster; no SVG and no server-side fetch of a remote URL.
   * Like the token itself, the asset link stops resolving as soon as the
   * current chat belongs to a shared project.
   */
  app.get(
    '/api/v1/shared/ai/:token/assets/:assetId',
    { preHandler: [deps.rateLimit(600, 60_000)] },
    async (request, reply) => {
      publicHeaders(reply)
      const params = parse(publicAssetParams, request.params)
      if (!params) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')

      const result = await pool.query<{ mimeType: string | null; data: BufferType | null; url: string | null }>(
        `SELECT a.mime_type AS "mimeType", a.data, a.url
         FROM ai_chat_shares s
         JOIN ai_chats AS chat
           ON chat.id = s.chat_id
          AND chat.workspace_id = s.workspace_id
         LEFT JOIN ai_projects AS project
           ON project.id = chat.project_id
          AND project.workspace_id = chat.workspace_id
         JOIN ai_chat_assets a
           ON a.id=$2::uuid AND a.workspace_id=s.workspace_id AND a.user_id=s.user_id
         WHERE s.token_hash=$1
           AND coalesce(project.is_shared, false) = false
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(s.snapshot->'messages') AS message
             WHERE lower(message #>> '{image,assetId}') = a.id::text
           )`,
        [hashToken(params.token), params.assetId],
      )
      if (!result.rowCount) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')
      const asset = result.rows[0]!

      if (asset.url) {
        const safe = safeImageUrl(asset.url)
        if (!safe) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')
        return reply.redirect(safe, 302)
      }
      if (!asset.data) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')

      const kind = rasterKind(asset.data)
      if (!kind) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')

      reply.header('Content-Type', kind.mimeType)
      reply.header('Content-Length', String(asset.data.length))
      reply.header('Content-Disposition', 'inline')
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox")
      return reply.send(asset.data)
    },
  )
}
