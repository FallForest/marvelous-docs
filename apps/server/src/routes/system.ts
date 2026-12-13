import { compareVersions } from '../lib/version.js'
import { pool } from '../core/db.js'
import { roomMetrics } from '../collaboration/rooms.js'
import { fail } from '../core/http.js'
import { config } from '../core/config.js'
import { requireWorkspaceAdmin } from '../domain/guards.js'
import {
  AI_LIMITS, AiFailure, aiFailure, chatUpstreamFor, configuredChatModels,
  resolveAiSettings, streamChat, type AiSettings,
} from '../lib/ai/index.js'
import { assertUpstreamOk, readBoundedText } from '../lib/ai/http.js'
import { fetchAiUpstream } from '../lib/ai/provider-fetch.js'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import type { AuthRequest, UpdateManifest } from '../core/types.js'
import type { RouteDeps } from './deps.js'

/** Health, version, and the admin-only self-update surface. */
export function registerSystemRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
  // One loader for this request's workspace settings. The default keeps the
  // fixture unit tests, which have no provider tables, on the deployment config.
  loadAiSettings: (workspaceId: string) => Promise<AiSettings> = async () => config.ai,
) {
  app.get('/healthz', async (_request, reply) => {
    try { await pool.query('SELECT 1'); return { status: 'ok' } }
    catch { return fail(reply, 503, 'DATABASE_UNAVAILABLE', 'Database is unavailable.') }
  })

  app.get('/api/v1/system/version', async () => ({ version: config.appVersion }))

  /*
   * Operational metrics, admin-only.
   *
   * JSON rather than a Prometheus exposition because there is no Prometheus here:
   * the documented deployment is one compose stack, and the operator reads this
   * with curl during an incident. A scraper can be pointed at it later without
   * changing the shape of the numbers.
   *
   * Deliberately not under `/healthz`: that answer has to be cheap and constant, and
   * this one runs aggregate queries.
   */
  app.get('/api/v1/system/metrics', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    if (!await requireWorkspaceAdmin(auth, reply)) return
    const [counts, migrations] = await Promise.all([
      pool.query<{ documents: string; versions: string; trashed: string; members: string }>(`
        SELECT (SELECT count(*) FROM documents WHERE workspace_id=$1 AND deleted_at IS NULL) AS documents,
               (SELECT count(*) FROM document_versions v JOIN documents d ON d.id=v.document_id WHERE d.workspace_id=$1) AS versions,
               (SELECT count(*) FROM documents WHERE workspace_id=$1 AND deleted_at IS NOT NULL) AS trashed,
               (SELECT count(*) FROM memberships WHERE workspace_id=$1) AS members`, [auth.user.workspaceId]),
      pool.query<{ filename: string; applied_at: string }>('SELECT filename, applied_at FROM schema_migrations ORDER BY filename')
        .catch(() => ({ rows: [] as Array<{ filename: string; applied_at: string }> })),
    ])
    const row = counts.rows[0]
    return {
      version: config.appVersion,
      uptimeSeconds: Math.round(process.uptime()),
      workspace: {
        documents: Number(row?.documents ?? 0),
        versions: Number(row?.versions ?? 0),
        trashed: Number(row?.trashed ?? 0),
        members: Number(row?.members ?? 0),
      },
      collaboration: roomMetrics(),
      database: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      migrations: migrations.rows,
    }
  })

  /*
   * Admin-only AI connectivity diagnostic.
   *
   * Chat runs exactly one tiny fixed probe through the configured chat
   * environment and requires a clean completion. Image only reads the
   * configured image upstream's authenticated `/models` list and checks that
   * the configured image model id is offered there; it never generates an
   * image. The browser may choose a target and an already-enabled chat model,
   * nothing else: never a URL, key, prompt, or transport override. Provider
   * bodies, output text, URLs, and credentials never reach the response or the
   * log, and nothing is persisted.
   */
  const aiCheckSchema = z.object({
    target: z.enum(['chat', 'image']).optional(),
    model: z.string().trim().min(1).max(AI_LIMITS.modelChars).optional(),
  }).strict()

  app.post(
    '/api/v1/system/ai-check',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(8, 60_000)] },
    async (request, reply) => {
      const auth = request as AuthRequest
      if (!await requireWorkspaceAdmin(auth, reply)) return
      // Diagnostics are per-call; a cached answer would report a stale state.
      reply.header('Cache-Control', 'no-store')

      const validation = aiCheckSchema.safeParse(request.body ?? {})
      if (!validation.success) {
        return fail(reply, 400, 'INVALID_INPUT', 'A valid target and an optional enabled model are required.')
      }
      const input = validation.data
      const target = input.target ?? 'chat'
      const started = Date.now()
      /*
       * One settings snapshot for this diagnostic: the chat probe, the image
       * model list, and the allowlist below all read the same values, and the
       * deadline follows the same workspace-configured timeout. A database
       * failure reaches the normal error handler instead of falling back to the
       * deployment config.
       */
      const settings = await loadAiSettings(auth.user.workspaceId)

      /*
       * The deadline is 20 seconds, or the workspace-configured AI timeout when
       * it asks for something shorter. `AbortSignal.any` lets the
       * upstream work observe both the deadline and a vanished browser.
       */
      const controller = new AbortController()
      let clientGone = false
      const onClose = () => {
        clientGone = true
        controller.abort()
      }
      reply.raw.on('close', onClose)
      const timeoutSignal = AbortSignal.timeout(Math.min(20_000, settings.timeoutMs))
      const signal = AbortSignal.any([controller.signal, timeoutSignal])

      try {
        if (target === 'image') {
          const image = resolveAiSettings(settings).image
          if (!image) return fail(reply, 503, 'AI_IMAGE_UNAVAILABLE', '当前部署没有启用插图生成，请改用对话模式。')
          if (input.model && input.model !== image.model) {
            return fail(reply, 400, 'AI_MODEL_NOT_ALLOWED', '所选模型未在本部署中启用。')
          }
          // Only a model listing: an authenticated GET through the shared
          // upstream transport, which applies the same connection guard as every
          // other provider request. Errors are mapped without reading the
          // provider body, and the JSON read below stays bounded.
          const listResponse = await fetchAiUpstream(image, 'models', {
            method: 'GET',
            headers: { accept: 'application/json', authorization: `Bearer ${image.apiKey}` },
            redirect: 'error',
            signal,
          })
          await assertUpstreamOk(listResponse)
          const body = await readBoundedText(listResponse, AI_LIMITS.chatResponseBytes)
          let payload: unknown
          try { payload = JSON.parse(body) as unknown } catch { throw aiFailure('AI_INVALID_RESPONSE') }
          const data = payload && typeof payload === 'object' ? (payload as { data?: unknown }).data : undefined
          if (!Array.isArray(data)) throw aiFailure('AI_INVALID_RESPONSE')
          const listed = data.some((entry) => Boolean(entry)
            && typeof entry === 'object'
            && (entry as { id?: unknown }).id === image.model)
          if (!listed) {
            return fail(reply, 502, 'AI_MODEL_NOT_LISTED', '配置的图像模型未在服务商的模型列表中提供，请联系管理员。')
          }
          return { ok: true, target, model: image.model, latencyMs: Date.now() - started }
        }

        const upstream = chatUpstreamFor(settings, input.model)
        if (!upstream) return fail(reply, 503, 'AI_UNAVAILABLE', 'AI 助手尚未配置，请联系管理员。')
        if (input.model && !configuredChatModels(settings).includes(input.model)) {
          return fail(reply, 400, 'AI_MODEL_NOT_ALLOWED', '所选模型未在本部署中启用。')
        }
        // One fixed visible-text probe. `streamChat` already rejects empty,
        // oversized, and truncated answers, so a returned reason proves the
        // transport completed cleanly.
        const { finishReason } = await streamChat({
          upstream,
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          signal,
          maxOutputChars: 128,
        })
        if (finishReason !== 'stop' && finishReason !== 'end_turn') throw aiFailure('AI_TRUNCATED')
        return { ok: true, target, model: upstream.model, latencyMs: Date.now() - started }
      } catch (error) {
        // If the browser is gone there is nobody to answer, and the socket is
        // already closed.
        if (clientGone || reply.raw.destroyed) return
        const failure = error instanceof AiFailure
          ? error
          : timeoutSignal.aborted
            ? aiFailure('AI_TIMEOUT', 504)
            : aiFailure('AI_UPSTREAM_ERROR')
        app.log.warn({ code: failure.code, route: 'system.ai-check' }, 'AI diagnostic failed')
        return fail(reply, failure.httpStatus, failure.code, failure.clientMessage)
      } finally {
        reply.raw.off('close', onClose)
      }
    },
  )

  app.get('/api/v1/system/update-check', deps.authenticate, async () => {
    const latest = await readUpdateManifest()
    return {
      currentVersion: config.appVersion,
      latestVersion: latest?.version || null,
      updateAvailable: Boolean(latest && compareVersions(latest.version, config.appVersion) > 0),
      manifest: latest,
    }
  })

  app.post('/api/v1/system/update', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    if (!await requireWorkspaceAdmin(auth, reply)) return
    if (!config.updateAgentUrl || !config.updateAgentToken) {
      return fail(reply, 503, 'UPDATER_UNAVAILABLE', 'The update agent is not configured.')
    }
    try {
      const response = await fetch(`${config.updateAgentUrl}/update`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.updateAgentToken}` },
        signal: AbortSignal.timeout(5000),
      })
      const body = await response.json() as unknown
      if (!response.ok) {
        return fail(reply, response.status === 409 ? 409 : 502, 'UPDATE_START_FAILED', (body as { error?: string }).error || 'Unable to start the update.')
      }
      return reply.code(202).send({ update: body })
    } catch {
      return fail(reply, 502, 'UPDATER_UNAVAILABLE', 'The update agent could not be reached.')
    }
  })

  app.get('/api/v1/system/update-status', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    if (!await requireWorkspaceAdmin(auth, reply)) return
    if (!config.updateAgentUrl || !config.updateAgentToken) {
      return fail(reply, 503, 'UPDATER_UNAVAILABLE', 'The update agent is not configured.')
    }
    try {
      const response = await fetch(`${config.updateAgentUrl}/status`, {
        headers: { authorization: `Bearer ${config.updateAgentToken}` },
        signal: AbortSignal.timeout(3000),
      })
      const body = await response.json() as unknown
      if (!response.ok) return fail(reply, 502, 'UPDATER_UNAVAILABLE', 'The update agent returned an error.')
      return { update: body }
    } catch {
      return fail(reply, 502, 'UPDATER_UNAVAILABLE', 'The update agent could not be reached.')
    }
  })
}

/** Reads the optional release manifest used by the update checker. */
async function readUpdateManifest(): Promise<UpdateManifest | null> {
  if (!config.updateManifestUrl) return null
  try {
    const response = await fetch(config.updateManifestUrl, { signal: AbortSignal.timeout(3000), headers: { accept: 'application/json' } })
    if (!response.ok) return null
    const value = await response.json() as unknown
    const parsed = z.object({
      version: z.string().min(1),
      releaseUrl: z.string().url().optional(),
      notesUrl: z.string().url().optional(),
      apiImage: z.string().optional(),
      webImage: z.string().optional(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
    }).safeParse(value)
    return parsed.success ? parsed.data : null
  } catch { return null }
}
