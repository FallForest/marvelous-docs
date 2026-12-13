import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { fail } from '../core/http.js'
import type { RouteDeps } from './deps.js'

/** Enough for a normal browser SDP offer; the route body cap is 64 KiB. */
const MAX_OFFER_BYTES = 48 * 1024
/** An SDP answer is normally a few KiB. Never buffer an unbounded upstream body. */
const MAX_ANSWER_BYTES = 96 * 1024
const CONNECT_TIMEOUT_MS = 20_000
const BODY_LIMIT_BYTES = 64 * 1024

const VOICE_INSTRUCTIONS = [
  'You are the voice assistant for Marvelous Docs.',
  'Answer naturally and concisely in the language the user speaks.',
  'Use the text already present in the current conversation as context for your replies.',
  'Do not claim to have used tools or opened files; say when something is not in the conversation.',
].join(' ')

type VoiceUpstream = {
  endpoint: string
  apiKey: string
  model: string
  voice: string
  transcriptionModel?: string
}

type VoiceSettings = {
  baseUrl: string
  apiKey: string
  model: string
  voice: string
  transcriptionModel?: string
}

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/**
 * The endpoint is fixed from server configuration. No URL from the request is
 * ever parsed or forwarded, so an SDP cannot redirect this proxy.
 */
function resolveUpstream(settings: VoiceSettings): VoiceUpstream | null {
  const baseUrl = nonEmpty(settings.baseUrl)
  const apiKey = nonEmpty(settings.apiKey)
  const model = nonEmpty(settings.model)
  const voice = nonEmpty(settings.voice)
  if (!baseUrl || !apiKey || !model || !voice) return null

  let parsed: URL
  try {
    parsed = new URL(baseUrl.replace(/\/+$/, ''))
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null

  const transcriptionModel = nonEmpty(settings.transcriptionModel)
  return {
    endpoint: parsed.toString().replace(/\/+$/, '') + '/realtime/calls',
    apiKey,
    model,
    voice,
    ...(transcriptionModel ? { transcriptionModel } : {}),
  }
}

function isBoundedSdp(value: string, maxBytes: number): boolean {
  return /^v=0(?:\r\n|\n)/.test(value) && Buffer.byteLength(value, 'utf8') <= maxBytes
}

/**
 * Strict JSON only: no extra field can smuggle a URL, model, or key into the
 * provider request. The offer is bounded before it is used.
 */
const offerSchema = z.object({
  sdp: z.string().max(MAX_OFFER_BYTES).refine((value) => isBoundedSdp(value, MAX_OFFER_BYTES)),
}).strict()

class VoiceUpstreamError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'VoiceUpstreamError'
    this.code = code
  }
}

async function readBoundedSdp(response: Response): Promise<string> {
  const declared = response.headers.get('content-length')
  if (declared) {
    const size = Number(declared)
    if (Number.isFinite(size) && (size < 0 || size > MAX_ANSWER_BYTES)) {
      throw new VoiceUpstreamError('VOICE_RESPONSE_TOO_LARGE')
    }
  }
  if (!response.body) throw new VoiceUpstreamError('VOICE_EMPTY_RESPONSE')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > MAX_ANSWER_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new VoiceUpstreamError('VOICE_RESPONSE_TOO_LARGE')
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    try { reader.releaseLock() } catch { /* already cancelled */ }
  }
}

function voiceSession(upstream: VoiceUpstream) {
  const transcription = upstream.transcriptionModel
  return {
    type: 'realtime',
    model: upstream.model,
    instructions: VOICE_INSTRUCTIONS,
    audio: {
      output: { voice: upstream.voice },
      input: {
        turn_detection: {
          type: 'server_vad',
          create_response: true,
          interrupt_response: true,
        },
        ...(transcription ? { transcription: { model: transcription } } : {}),
      },
    },
  }
}

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store')
  reply.header('Pragma', 'no-cache')
  reply.header('X-Content-Type-Options', 'nosniff')
}

/**
 * Standalone, opt-in Realtime voice routes for the unified WebRTC REST API.
 *
 * The browser sends only its SDP offer. The provider key remains server-side,
 * the upstream URL is fixed by configuration, and upstream headers and error
 * bodies are never copied into the response.
 */
export function registerAiVoiceRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
  settings: {
    baseUrl: string
    apiKey: string
    model: string
    voice: string
    transcriptionModel?: string
  },
) {
  const upstream = resolveUpstream(settings)

  app.get(
    '/api/v1/ai/voice/status',
    { preHandler: [deps.authenticate.preHandler] },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      noStore(reply)
      return {
        available: upstream !== null,
        model: upstream?.model ?? null,
      }
    },
  )

  app.post(
    '/api/v1/ai/voice/connect',
    {
      bodyLimit: BODY_LIMIT_BYTES,
      preHandler: [deps.authenticate.preHandler, deps.rateLimit(5, 10 * 60 * 1000)],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      noStore(reply)
      if (!upstream) {
        return fail(reply, 503, 'AI_VOICE_UNAVAILABLE', '语音对话尚未配置，请联系管理员。')
      }

      const parsed = offerSchema.safeParse(request.body)
      if (!parsed.success) {
        return fail(reply, 400, 'INVALID_VOICE_OFFER', '需要有效的 WebRTC SDP offer。')
      }
      const offer = parsed.data.sdp
      if (!isBoundedSdp(offer, MAX_OFFER_BYTES)) {
        return fail(reply, 400, 'INVALID_VOICE_OFFER', '需要有效的 WebRTC SDP offer。')
      }

      const controller = new AbortController()
      let timedOut = false
      let clientGone = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, CONNECT_TIMEOUT_MS)
      timer.unref?.()

      const onClientGone = () => {
        clientGone = true
        controller.abort()
      }
      request.raw.once('aborted', onClientGone)
      reply.raw.once('close', onClientGone)
      reply.raw.once('error', onClientGone)

      try {
        if (request.raw.aborted || reply.raw.destroyed) return

        const form = new FormData()
        form.set('sdp', offer)
        form.set('session', JSON.stringify(voiceSession(upstream)))

        const response = await fetch(upstream.endpoint, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + upstream.apiKey,
            Accept: 'application/sdp',
          },
          body: form,
          redirect: 'error',
          signal: controller.signal,
        })
        if (!response.ok) throw new VoiceUpstreamError('VOICE_UPSTREAM_REJECTED')

        const answer = await readBoundedSdp(response)
        if (!isBoundedSdp(answer, MAX_ANSWER_BYTES)) {
          throw new VoiceUpstreamError('VOICE_INVALID_RESPONSE')
        }
        if (clientGone || reply.raw.destroyed) return
        return reply.send({ sdp: answer })
      } catch {
        if (clientGone || reply.raw.destroyed) return
        if (timedOut) {
          app.log.warn({ code: 'AI_VOICE_TIMEOUT' }, 'AI voice connection timed out')
          return fail(reply, 504, 'AI_VOICE_TIMEOUT', '语音连接超时，请稍后重试。')
        }
        // Upstream headers and bodies can contain provider details, so only a
        // stable, generic failure reaches the client and the log.
        app.log.warn({ code: 'AI_VOICE_UPSTREAM_FAILED' }, 'AI voice connection failed')
        return fail(reply, 502, 'AI_VOICE_UPSTREAM_FAILED', '语音服务暂时不可用，请稍后重试。')
      } finally {
        clearTimeout(timer)
        controller.abort()
        request.raw.off('aborted', onClientGone)
        reply.raw.off('close', onClientGone)
        reply.raw.off('error', onClientGone)
      }
    },
  )
}
