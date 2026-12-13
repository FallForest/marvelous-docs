import type { FastifyInstance, FastifyReply } from 'fastify'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import { createAiChatFile, listAiChatFiles, loadAiChatFile } from '../domain/ai-files.js'
import { loadSharedChatFile } from '../domain/ai-shared-chat-assets.js'
import {
  AI_FILE_LIMITS,
  decodeAiFileBase64,
  detectAiFileType,
  safeAiFileName,
} from '../lib/ai/index.js'
import type { RouteDeps } from './deps.js'

const uploadSchema = z.object({
  name: z.string().trim().min(1).max(AI_FILE_LIMITS.maxNameChars),
  // The request body limit is the outer 11 MiB cap; whitespace or a short data
  // URL prefix is stripped before the decoded 8 MiB check.
  base64: z.string().min(1).max(AI_FILE_LIMITS.uploadBodyLimit),
}).strict()

const idParamsSchema = z.object({ id: z.string().uuid() }).strict()
const listQuerySchema = z.object({
  query: z.string().max(255).optional(),
  cursor: z.string().max(1024).optional(),
}).strict()
const listCursorSchema = z.object({
  at: z.string().datetime({ precision: 6 }),
  id: z.string().uuid(),
}).strict()

function decodeListCursor(value: string) {
  try {
    const decoded = Buffer.from(value, 'base64url')
    if (decoded.toString('base64url') !== value) return null
    const parsed: unknown = JSON.parse(decoded.toString('utf8'))
    const result = listCursorSchema.safeParse(parsed)
    return result.success ? result.data : null
  } catch {
    return null
  }
}

function privateNoStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store, max-age=0')
  reply.header('Pragma', 'no-cache')
  reply.header('Expires', '0')
  reply.header('X-Content-Type-Options', 'nosniff')
}

/** RFC 6266/5987 header built from an already sanitised stored name. */
export function attachmentDisposition(value: string): string {
  const name = safeAiFileName(value) ?? 'file'
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) =>
    '%' + character.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/**
 * Private AI input files.
 *
 * Both routes authenticate and scope every statement to the caller's
 * workspace + user. There is no administrator override, so an id from another
 * account is indistinguishable from a missing one.
 */
export function registerAiFileRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.get(
    '/api/v1/ai/files',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(300, 60 * 1000)] },
    async (request, reply) => {
      privateNoStore(reply)
      const query = parse(listQuerySchema, request.query)
      if (!query) return fail(reply, 400, 'INVALID_INPUT', '文件列表查询参数无效。')
      const cursor = query.cursor === undefined ? null : decodeListCursor(query.cursor)
      if (query.cursor !== undefined && !cursor) return fail(reply, 400, 'INVALID_CURSOR', '文件列表游标无效。')

      const auth = request as AuthRequest
      const rows = await listAiChatFiles({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        query: query.query ?? null,
        cursor,
        limit: 21,
      })
      const page = rows.slice(0, 20)
      const last = page.at(-1)
      const nextCursor = rows.length > 20 && last
        ? Buffer.from(JSON.stringify({ at: last.cursorAt, id: last.id })).toString('base64url')
        : null
      const files = page.map(({ cursorAt: _cursorAt, ...file }) => ({
        ...file,
        createdAt: file.createdAt.toISOString(),
      }))
      return { files, nextCursor }
    },
  )

  app.post(
    '/api/v1/ai/files',
    {
      bodyLimit: AI_FILE_LIMITS.uploadBodyLimit,
      preHandler: [deps.authenticate.preHandler, deps.rateLimit(20, 10 * 60 * 1000)],
    },
    async (request, reply) => {
      const input = parse(uploadSchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', '文件名或文件内容格式不正确。')
      const name = safeAiFileName(input.name)
      if (!name) return fail(reply, 400, 'INVALID_INPUT', '文件名无效。')

      const data = decodeAiFileBase64(input.base64)
      if (!data) return fail(reply, 400, 'INVALID_INPUT', '文件内容必须是有效的 Base64 数据，且不能超过 8 MB。')

      const mimeType = detectAiFileType(name, data)
      if (!mimeType) {
        return fail(
          reply,
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          '仅支持 PNG/JPEG/WebP、PDF、UTF-8 的 TXT/MD/CSV/JSON，以及 DOCX/PPTX/XLSX 文件。',
        )
      }

      const auth = request as AuthRequest
      const file = await createAiChatFile({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        name,
        mimeType,
        data,
      })
      privateNoStore(reply)
      return reply.code(201).send({ file })
    },
  )

  app.get(
    '/api/v1/ai/files/:id',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(600, 60 * 1000)] },
    async (request, reply) => {
      privateNoStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', '文件 id 必须是 UUID。')
      const auth = request as AuthRequest
      const file = await loadAiChatFile({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        fileId: params.id,
      }) ?? await loadSharedChatFile({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        id: params.id,
      })
      if (!file) return fail(reply, 404, 'FILE_NOT_FOUND', '文件不存在。')

      reply.header('Content-Type', file.mimeType)
      reply.header('Content-Length', String(file.size))
      reply.header('Content-Disposition', attachmentDisposition(file.name))
      return reply.send(file.data)
    },
  )
}
