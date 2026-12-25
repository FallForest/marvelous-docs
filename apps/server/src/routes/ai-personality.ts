import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { config } from '../core/config.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import { resolveAiConversationContext } from '../domain/ai-conversation-context.js'
import {
  applyAiMemoryConsolidation,
  clearAiMemories,
  createAiMemory,
  deleteAiMemory,
  forgetAiMemory,
  loadAiPersonalization,
  rememberAiMemory,
  saveAiPersonalization,
  updateAiMemory,
  type AiMemory,
  type AiPersonalizationState,
} from '../domain/ai-personalization.js'
import { AI_LIMITS, extractConsolidationOps, resolveAiSettings, type AiSettings } from '../lib/ai/index.js'
import type { RouteDeps } from './deps.js'

/**
 * Private AI personalization routes.
 *
 * Every route authenticates and scopes reads/writes to the caller's workspace +
 * user. There is no administrator override, and an untouched account starts
 * with empty instructions, saved memory/history disabled, and no memories.
 */

const settingsSchema = z.object({
  instructions: z.string().trim().max(AI_LIMITS.personalizationInstructionsChars),
  memoryEnabled: z.boolean(),
  historyEnabled: z.boolean().optional(),
  autoMemoryEnabled: z.boolean().optional(),
}).strict()

const memorySchema = z.object({
  text: z.string().trim().min(1).max(AI_LIMITS.memoryChars),
}).strict()

const memoryUpdateSchema = z.object({
  text: z.string().trim().min(1).max(AI_LIMITS.memoryChars).optional(),
  pinned: z.boolean().optional(),
}).strict().refine(
  input => input.text !== undefined || input.pinned !== undefined,
  'Provide text or pinned to update.',
)

const clearMemoriesQuerySchema = z.object({
  scope: z.enum(['all', 'automatic']).optional().default('all'),
}).strict()

const memoryCommandSchema = memorySchema.extend({
  kind: z.enum(['remember', 'forget']),
  temporary: z.boolean().optional(),
  chatId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
}).refine(
  input => !(input.chatId && input.projectId) && (!input.temporary || (!input.chatId && !input.projectId)),
  'Choose one saved conversation scope, or a temporary chat.',
)

const idParamsSchema = z.object({ id: z.string().uuid() }).strict()

// Enough for 4000 four-byte characters plus JSON wrapping.
const PERSONALITY_BODY_LIMIT = 32 * 1024

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store, max-age=0')
  reply.header('Pragma', 'no-cache')
  reply.header('Expires', '0')
  reply.header('X-Content-Type-Options', 'nosniff')
}

function memoryJson(memory: AiMemory) {
  return {
    id: memory.id,
    text: memory.text,
    pinned: Boolean(memory.pinned),
    createdAt: memory.createdAt.toISOString(),
    ...(memory.automaticSlot ? {
      kind: 'automatic' as const,
      slot: memory.automaticSlot,
      updatedAt: (memory.automaticObservedAt ?? memory.createdAt).toISOString(),
    } : {}),
  }
}

function stateJson(state: AiPersonalizationState) {
  return {
    instructions: state.instructions,
    memoryEnabled: state.memoryEnabled,
    historyEnabled: state.historyEnabled,
    autoMemoryEnabled: state.autoMemoryEnabled,
    memories: state.memories.map(memoryJson),
  }
}

export function registerAiPersonalityRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
  loadAiSettings: (workspaceId: string) => Promise<AiSettings> = async () => config.ai,
) {
  app.get(
    '/api/v1/ai/personality',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(120, 60_000)] },
    async (request, reply) => {
      noStore(reply)
      const auth = request as AuthRequest
      const state = await loadAiPersonalization({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
      })
      return stateJson(state)
    },
  )

  app.put(
    '/api/v1/ai/personality',
    {
      bodyLimit: PERSONALITY_BODY_LIMIT,
      preHandler: [deps.authenticate.preHandler, deps.rateLimit(60, 60_000)],
    },
    async (request, reply) => {
      noStore(reply)
      const input = parse(settingsSchema, request.body)
      if (!input) {
        return fail(
          reply,
          400,
          'INVALID_INPUT',
          'instructions must be at most 4000 characters; memoryEnabled, historyEnabled, and autoMemoryEnabled must be booleans when supplied.',
        )
      }
      const auth = request as AuthRequest
      const state = await saveAiPersonalization({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        instructions: input.instructions,
        memoryEnabled: input.memoryEnabled,
        historyEnabled: input.historyEnabled,
        autoMemoryEnabled: input.autoMemoryEnabled,
      })
      return stateJson(state)
    },
  )

  app.post(
    '/api/v1/ai/personality/memories',
    {
      bodyLimit: PERSONALITY_BODY_LIMIT,
      preHandler: [deps.authenticate.preHandler, deps.rateLimit(30, 60_000)],
    },
    async (request, reply) => {
      noStore(reply)
      const input = parse(memorySchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'text must be between 1 and 300 characters.')
      const auth = request as AuthRequest
      const memory = await createAiMemory({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        text: input.text,
      })
      if (!memory) return fail(reply, 400, 'MEMORY_LIMIT_REACHED', 'A user can save at most 50 memories.')
      return reply.code(201).send({ memory: memoryJson(memory) })
    },
  )

  app.post(
    '/api/v1/ai/personality/memory-command',
    {
      bodyLimit: PERSONALITY_BODY_LIMIT,
      preHandler: [deps.authenticate.preHandler, deps.rateLimit(30, 60_000)],
    },
    async (request, reply) => {
      noStore(reply)
      const input = parse(memoryCommandSchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'Enter a valid memory command and conversation scope.')
      if (input.temporary) return { outcome: 'scope-unavailable' }

      const auth = request as AuthRequest
      const owner = { workspaceId: auth.user.workspaceId, userId: auth.user.sub }
      const context = await resolveAiConversationContext({
        ...owner,
        projectId: input.projectId,
        chatId: input.chatId,
      })
      if ('error' in context) {
        return fail(reply, 404, context.error, context.error === 'PROJECT_NOT_FOUND' ? '项目不存在。' : '对话不存在。')
      }
      if (context.archived || (context.project && context.project.memoryMode !== 'default')) {
        return { outcome: 'scope-unavailable' }
      }

      const memory = { ...owner, text: input.text }
      if (input.kind === 'remember') return { outcome: await rememberAiMemory(memory) }
      return { outcome: await forgetAiMemory(memory) ? 'forgotten' : 'not-found' }
    },
  )

  app.patch(
    '/api/v1/ai/personality/memories/:id',
    {
      bodyLimit: PERSONALITY_BODY_LIMIT,
      preHandler: [deps.authenticate.preHandler, deps.rateLimit(60, 60_000)],
    },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Memory id must be a UUID.')
      const input = parse(memoryUpdateSchema, request.body)
      if (!input) {
        return fail(reply, 400, 'INVALID_INPUT', 'Provide a valid text (1-300 chars) and/or pinned boolean.')
      }
      const auth = request as AuthRequest
      const updated = await updateAiMemory({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        memoryId: params.id,
        text: input.text,
        pinned: input.pinned,
      })
      if (!updated) return fail(reply, 404, 'MEMORY_NOT_FOUND', 'Memory was not found.')
      return { memory: memoryJson(updated) }
    },
  )

  app.delete(
    '/api/v1/ai/personality/memories',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(30, 60_000)] },
    async (request, reply) => {
      noStore(reply)
      const query = parse(clearMemoriesQuerySchema, request.query)
      if (!query) return fail(reply, 400, 'INVALID_INPUT', 'scope must be all or automatic.')
      const auth = request as AuthRequest
      const deleted = await clearAiMemories({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        scope: query.scope ?? 'all',
      })
      return { deleted }
    },
  )

  app.post(
    '/api/v1/ai/personality/memories/consolidate',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(12, 60_000)] },
    async (request, reply) => {
      noStore(reply)
      const auth = request as AuthRequest
      const settings = await loadAiSettings(auth.user.workspaceId)
      const upstream = resolveAiSettings(settings).chat
      if (!upstream) return fail(reply, 503, 'AI_UNAVAILABLE', 'AI 助手尚未配置，请联系管理员。')

      const owner = { workspaceId: auth.user.workspaceId, userId: auth.user.sub }
      const state = await loadAiPersonalization(owner)
      if (state.memories.length < 2 || !state.memoryRevision) {
        return { applied: [], memories: state.memories.map(memoryJson) }
      }

      const ops = await extractConsolidationOps({
        upstream,
        existing: state.memories.map((memory) => ({
          id: memory.id,
          text: memory.text,
          pinned: memory.pinned,
          automatic: Boolean(memory.automaticSlot),
          slot: memory.automaticSlot ?? null,
        })),
        signal: AbortSignal.timeout(Math.min(settings.classifierTimeoutMs, 15_000)),
      })
      const applied = ops.length
        ? await applyAiMemoryConsolidation({ ...owner, memoryRevision: state.memoryRevision, ops })
        : []
      const refreshed = applied.length ? await loadAiPersonalization(owner) : state
      return { applied, memories: refreshed.memories.map(memoryJson) }
    },
  )

  app.delete(
    '/api/v1/ai/personality/memories/:id',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(60, 60_000)] },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Memory id must be a UUID.')
      const auth = request as AuthRequest
      const deleted = await deleteAiMemory({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        memoryId: params.id,
      })
      if (!deleted) return fail(reply, 404, 'MEMORY_NOT_FOUND', 'Memory was not found.')
      return reply.code(204).send()
    },
  )
}
