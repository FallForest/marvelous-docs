import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { config } from '../core/config.js'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import { requireProject } from '../domain/ai-project-guards.js'
import { loadAiProjectMemoryCandidates } from '../domain/ai-project-memory.js'
import { loadLatestProjectMemorySummaryNotes } from '../domain/ai-project-memory-summary.js'
import {
  applyAiAutoSyncProjectMemories,
  createAiProjectSavedMemory,
  deleteAiProjectSavedMemory,
  listAiProjectSavedMemories,
  updateAiProjectSavedMemory,
  type AiProjectSavedMemory,
} from '../domain/ai-project-saved-memories.js'
import { AI_LIMITS, extractProjectBackfillOps, resolveAiSettings, type AiSettings } from '../lib/ai/index.js'
import type { RouteDeps } from './deps.js'

/**
 * Project-scoped saved memories.
 *
 * Read access (`chat`+) comes from `requireProject`; writes require `edit` or
 * `owner`. A nonmember receives the same generic 404 as a missing project.
 */

const MEMORY_BODY_LIMIT = 16 * 1024

const projectParamsSchema = z.object({ projectId: z.string().uuid() }).strict()
const memoryParamsSchema = z.object({
  projectId: z.string().uuid(),
  memoryId: z.string().uuid(),
}).strict()

const createBodySchema = z.object({
  text: z.string().trim().min(1).max(AI_LIMITS.memoryChars),
  pinned: z.boolean().optional(),
}).strict()

const updateBodySchema = z.object({
  text: z.string().trim().min(1).max(AI_LIMITS.memoryChars).optional(),
  pinned: z.boolean().optional(),
}).strict().refine(
  input => input.text !== undefined || input.pinned !== undefined,
  'Provide text or pinned to update.',
)

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store, max-age=0')
  reply.header('Pragma', 'no-cache')
  reply.header('Expires', '0')
  reply.header('X-Content-Type-Options', 'nosniff')
}

function projectMemoryJson(memory: AiProjectSavedMemory) {
  return {
    id: memory.id,
    text: memory.text,
    pinned: Boolean(memory.pinned),
    source: memory.source,
    createdAt: memory.createdAt.toISOString(),
    updatedAt: memory.updatedAt.toISOString(),
  }
}

export function registerAiProjectMemoryRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
  loadAiSettings: (workspaceId: string) => Promise<AiSettings> = async () => config.ai,
) {
  const readHandlers = [deps.authenticate.preHandler, deps.rateLimit(180, 60_000)]
  const writeHandlers = [deps.authenticate.preHandler, deps.rateLimit(60, 60_000)]

  app.get(
    '/api/v1/ai/projects/:projectId/memories',
    { preHandler: readHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(projectParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const auth = request as AuthRequest
      const access = await requireProject(auth, reply, params.projectId, 'chat')
      if (!access) return

      const projectRow = await pool.query<{ memoryMode: string; isShared: boolean }>(
        `SELECT memory_mode AS "memoryMode", is_shared AS "isShared"
         FROM ai_projects
         WHERE id = $1 AND workspace_id = $2`,
        [params.projectId, auth.user.workspaceId],
      )
      const row = projectRow.rows[0]
      if (!row) return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
      const memories = await listAiProjectSavedMemories({
        workspaceId: auth.user.workspaceId,
        projectId: params.projectId,
      })
      const summary = await loadLatestProjectMemorySummaryNotes({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        projectId: params.projectId,
      })
      const memoryMode = !row.isShared && (row.memoryMode === 'off' || row.memoryMode === 'default')
        ? row.memoryMode
        : 'project-only'
      return {
        memoryMode,
        writable: access.role === 'owner' || access.role === 'edit',
        memories: memories.map(projectMemoryJson),
        summary: summary
          ? { updatedAt: summary.updatedAt.toISOString(), notes: summary.notes }
          : null,
      }
    },
  )

  app.post(
    '/api/v1/ai/projects/:projectId/memories',
    { bodyLimit: MEMORY_BODY_LIMIT, preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(projectParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const input = parse(createBodySchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'text must be between 1 and 300 characters.')
      const auth = request as AuthRequest
      const access = await requireProject(auth, reply, params.projectId, 'edit')
      if (!access) return

      const result = await createAiProjectSavedMemory({
        workspaceId: auth.user.workspaceId,
        projectId: params.projectId,
        userId: auth.user.sub,
        text: input.text,
        pinned: input.pinned,
      })
      if (result.outcome !== 'saved') {
        if (result.outcome === 'not-found') return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
        if (result.outcome === 'duplicate') return fail(reply, 409, 'MEMORY_DUPLICATE', 'This project memory already exists.')
        return fail(reply, 400, 'MEMORY_LIMIT_REACHED', `A project can save at most ${AI_LIMITS.projectMemories} memories.`)
      }
      return reply.code(201).send({ memory: projectMemoryJson(result.memory) })
    },
  )

  app.patch(
    '/api/v1/ai/projects/:projectId/memories/:memoryId',
    { bodyLimit: MEMORY_BODY_LIMIT, preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(memoryParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project and memory ids must be UUIDs.')
      const input = parse(updateBodySchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'Provide a valid text (1-300 chars) and/or pinned boolean.')
      const auth = request as AuthRequest
      const access = await requireProject(auth, reply, params.projectId, 'edit')
      if (!access) return

      const updated = await updateAiProjectSavedMemory({
        workspaceId: auth.user.workspaceId,
        projectId: params.projectId,
        memoryId: params.memoryId,
        text: input.text,
        pinned: input.pinned,
      })
      if (!updated) return fail(reply, 404, 'MEMORY_NOT_FOUND', 'Project memory was not found.')
      return { memory: projectMemoryJson(updated) }
    },
  )

  app.post(
    '/api/v1/ai/projects/:projectId/memories/sync',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(12, 60_000)] },
    async (request, reply) => {
      noStore(reply)
      const params = parse(projectParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const auth = request as AuthRequest
      const access = await requireProject(auth, reply, params.projectId, 'edit')
      if (!access) return

      const projectRow = await pool.query<{ memoryMode: string; isShared: boolean }>(
        `SELECT memory_mode AS "memoryMode", is_shared AS "isShared"
         FROM ai_projects
         WHERE id = $1 AND workspace_id = $2`,
        [params.projectId, auth.user.workspaceId],
      )
      const row = projectRow.rows[0]
      if (!row) return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
      const memoryMode = !row.isShared && (row.memoryMode === 'off' || row.memoryMode === 'default')
        ? row.memoryMode
        : 'project-only'
      if (memoryMode === 'off') {
        return fail(reply, 400, 'PROJECT_MEMORY_DISABLED', '当前项目已关闭记忆，请先在项目设置中开启。')
      }

      const settings = await loadAiSettings(auth.user.workspaceId)
      const upstream = resolveAiSettings(settings).chat
      if (!upstream) return fail(reply, 503, 'AI_UNAVAILABLE', 'AI 助手尚未配置，请联系管理员。')

      const candidates = await loadAiProjectMemoryCandidates({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        projectId: params.projectId,
      })
      const existing = await listAiProjectSavedMemories({
        workspaceId: auth.user.workspaceId,
        projectId: params.projectId,
      })
      if (!candidates.length) {
        return { applied: [], memories: existing.map(projectMemoryJson) }
      }

      const ops = await extractProjectBackfillOps({
        upstream,
        candidates: candidates.map(({ title, text }) => ({ title, text })),
        existing: existing.map((memory) => ({
          id: memory.id,
          text: memory.text,
          pinned: memory.pinned,
          automatic: memory.source === 'automatic',
        })),
        signal: AbortSignal.timeout(Math.min(settings.classifierTimeoutMs, 15_000)),
      })
      const applied = ops.length
        ? await applyAiAutoSyncProjectMemories({
            workspaceId: auth.user.workspaceId,
            projectId: params.projectId,
            userId: auth.user.sub,
            ops,
          })
        : []
      const refreshed = applied.length
        ? await listAiProjectSavedMemories({ workspaceId: auth.user.workspaceId, projectId: params.projectId })
        : existing
      return { applied, memories: refreshed.map(projectMemoryJson) }
    },
  )

  app.delete(
    '/api/v1/ai/projects/:projectId/memories/:memoryId',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(memoryParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project and memory ids must be UUIDs.')
      const auth = request as AuthRequest
      const access = await requireProject(auth, reply, params.projectId, 'edit')
      if (!access) return

      const deleted = await deleteAiProjectSavedMemory({
        workspaceId: auth.user.workspaceId,
        projectId: params.projectId,
        memoryId: params.memoryId,
      })
      if (!deleted) return fail(reply, 404, 'MEMORY_NOT_FOUND', 'Project memory was not found.')
      return reply.code(204).send()
    },
  )
}
