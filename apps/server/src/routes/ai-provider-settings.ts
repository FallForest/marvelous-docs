import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { fail } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import { aiProviderKeyForDiscovery, canStoreAiProviderKeys, isEnvironmentAiBaseUrl, listAiProviderSettings, resetAiProviderSettings, saveAiProviderSettings } from '../domain/ai-provider-settings.js'
import { requireWorkspaceAdmin } from '../domain/guards.js'
import { AI_LIMITS } from '../lib/ai/messages.js'
import { normalizeManagedAiBaseUrl } from '../lib/ai/provider-fetch.js'
import { fetchAiUpstream } from '../lib/ai/provider-fetch.js'
import { assertUpstreamOk, readBoundedText } from '../lib/ai/http.js'
import type { AiProviderKind } from '../domain/ai-provider-settings.js'
import type { RouteDeps } from './deps.js'

const kindSchema = z.object({ kind: z.enum(['chat', 'image']) })
const apiKeySchema = z.string().max(4096).refine(value => !/[^\x20-\x7e]/.test(value)).transform(value => value.trim()).pipe(z.string().min(1))
const inputSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2000),
  model: z.string().trim().min(1).max(AI_LIMITS.modelChars),
  apiKey: apiKeySchema.optional(),
  responsesModel: z.string().trim().max(AI_LIMITS.modelChars).optional(),
  imageEditEnabled: z.boolean().optional(),
}).strict()
const discoverySchema = z.object({
  baseUrl: z.string().trim().min(1).max(2000),
  apiKey: apiKeySchema.optional(),
}).strict()

export function registerAiProviderSettingsRoutes(app: FastifyInstance, deps: RouteDeps) {
  const url = '/api/v1/system/ai-providers'
  const onRequest = async (_request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store')
  }
  const reads = { onRequest, preHandler: [deps.authenticate.preHandler, deps.rateLimit(60, 60_000)] }
  const writes = { onRequest, preHandler: [deps.authenticate.preHandler, deps.rateLimit(12, 60_000)] }

  app.post(url + '/:kind/models', { bodyLimit: 8192, ...writes, preHandler: [deps.authenticate.preHandler, deps.rateLimit(6, 60_000)] }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const auth = request as AuthRequest
    if (!await requireWorkspaceAdmin(auth, reply)) return
    const params = kindSchema.safeParse(request.params)
    const body = discoverySchema.safeParse(request.body)
    if (!params.success || !body.success) return fail(reply, 400, 'INVALID_INPUT', '请输入有效的服务商地址和 API Key。')
    const baseUrl = normalizeManagedAiBaseUrl(body.data.baseUrl)
    if (!baseUrl) return fail(reply, 400, 'INVALID_INPUT', '请填写可公开访问的 HTTPS 服务商地址。')
    const apiKey = body.data.apiKey || await aiProviderKeyForDiscovery(auth.user.workspaceId, params.data.kind, baseUrl)
    if (!apiKey) return fail(reply, 400, 'AI_PROVIDER_KEY_REQUIRED', '请填写与当前服务商地址对应的 API Key。')
    const upstream = { baseUrl, apiKey, model: '', workspaceManaged: !isEnvironmentAiBaseUrl(params.data.kind, baseUrl) }
    const pathOnly = new URL(baseUrl).pathname
    const candidates = body.data.apiKey && (!pathOnly || pathOnly === '/')
      ? ['v1/models', 'models']
      : ['models']
    const signal = AbortSignal.timeout(15_000)
    let payload: unknown
    let successBase = baseUrl
    let lastStatus = 0
    for (let i = 0; i < candidates.length; i++) {
      try {
        const response = await fetchAiUpstream(upstream, candidates[i]!, {
          method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` }, redirect: 'error', signal,
        })
        lastStatus = response.status
        await assertUpstreamOk(response)
        const text = await readBoundedText(response, 512 * 1024)
        payload = JSON.parse(text) as unknown
        if (payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)) {
          successBase = i === 0 && candidates.length > 1 ? baseUrl + '/v1' : baseUrl
          break
        }
        throw new Error('invalid model list')
      } catch {
        if (lastStatus === 401 || lastStatus === 403) return fail(reply, 502, 'AI_UPSTREAM_AUTH', '服务商拒绝了 API Key。')
        if (i === candidates.length - 1 || signal.aborted) return fail(reply, signal.aborted ? 504 : 502, signal.aborted ? 'AI_TIMEOUT' : 'AI_UPSTREAM_ERROR', '无法读取服务商模型列表。')
      }
    }
    const data = (payload as { data: unknown[] }).data
    const models: string[] = []
    const seen = new Set<string>()
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue
      const id = (entry as { id?: unknown }).id
      if (typeof id !== 'string' || id.length < 1 || id.length > AI_LIMITS.modelChars || id.includes(apiKey) || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/.test(id) || seen.has(id)) continue
      seen.add(id); models.push(id)
      if (models.length === 100) break
    }
    return { baseUrl: successBase, models }
  })

  app.get(url, reads, async (request, reply) => {
    const auth = request as AuthRequest
    if (!await requireWorkspaceAdmin(auth, reply)) return
    return listAiProviderSettings(auth.user.workspaceId)
  })

  app.put(url + '/:kind', writes, async (request, reply) => {
    const auth = request as AuthRequest
    if (!await requireWorkspaceAdmin(auth, reply)) return
    const params = kindSchema.safeParse(request.params)
    const body = inputSchema.safeParse(request.body)
    if (!params.success || !body.success) return fail(reply, 400, 'INVALID_INPUT', '请输入有效的服务商配置。')
    const { kind } = params.data
    const input = body.data
    if (kind === 'chat' ? input.imageEditEnabled !== undefined : input.responsesModel !== undefined) {
      return fail(reply, 400, 'INVALID_INPUT', '当前服务商类型不支持这一项配置。')
    }
    if (!normalizeManagedAiBaseUrl(input.baseUrl)) {
      return fail(reply, 400, 'INVALID_INPUT', '请填写可公开访问的 HTTPS 服务商地址。')
    }
    if (!canStoreAiProviderKeys()) {
      return fail(reply, 503, 'AI_PROVIDER_STORAGE_UNAVAILABLE', '请先为服务端配置加密密钥。')
    }
    if (!await saveAiProviderSettings(auth.user.workspaceId, kind, input)) {
      return fail(reply, 400, 'AI_PROVIDER_KEY_REQUIRED', '请填写与当前服务商地址对应的 API Key。')
    }
    return listAiProviderSettings(auth.user.workspaceId)
  })

  app.delete(url + '/:kind', writes, async (request, reply) => {
    const auth = request as AuthRequest
    if (!await requireWorkspaceAdmin(auth, reply)) return
    const params = kindSchema.safeParse(request.params)
    if (!params.success) return fail(reply, 400, 'INVALID_INPUT', '请选择对话或生图服务商。')
    if (!canStoreAiProviderKeys()) {
      return fail(reply, 503, 'AI_PROVIDER_STORAGE_UNAVAILABLE', '请先为服务端配置加密密钥。')
    }
    await resetAiProviderSettings(auth.user.workspaceId, params.data.kind)
    return listAiProviderSettings(auth.user.workspaceId)
  })
}
