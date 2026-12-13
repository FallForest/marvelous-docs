import { AI_LIMITS } from './messages.js'
import { AiFailure, aiFailure, isAbortError } from './errors.js'
import { assertUpstreamOk, isJsonResponse, readBoundedText, readSseData } from './http.js'
import { fetchAiUpstream } from './provider-fetch.js'
import type { AiProviderMessage, AiUpstream } from './types.js'

type ChatRequest = {
  upstream: AiUpstream
  messages: AiProviderMessage[]
  signal: AbortSignal
  onDelta?: (text: string) => void
  maxOutputChars?: number
}

type ChatConsumeResult = { content: string; finishReason: string }

/**
 * Extract visible text from the several content shapes an OpenAI-compatible
 * provider may use. Arrays are used by multimodal chat APIs; we only render the
 * text segments and ignore binary parts.
 */
function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const parts: string[] = []
  for (const part of value) {
    if (!part || typeof part !== 'object') continue
    const item = part as { type?: unknown; text?: unknown }
    if ((item.type === 'text' || item.type === 'output_text') && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join('')
}

function choiceFrom(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null
  const object = payload as { choices?: unknown; error?: unknown }
  if (object.error) throw aiFailure('AI_UPSTREAM_ERROR')
  if (!Array.isArray(object.choices) || !object.choices.length) return null
  const first = object.choices[0]
  return first && typeof first === 'object' ? first as Record<string, unknown> : null
}

function finishReasonOf(choice: Record<string, unknown> | null): string {
  const value = choice?.finish_reason
  return typeof value === 'string' ? value : ''
}

function deltaText(choice: Record<string, unknown> | null): string {
  if (!choice) return ''
  const delta = choice.delta as { content?: unknown } | undefined
  if (delta && 'content' in delta) return textFromContent(delta.content)
  const message = choice.message as { content?: unknown } | undefined
  return message ? textFromContent(message.content) : ''
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw aiFailure('AI_INVALID_RESPONSE')
  }
}

async function consumeChat(
  response: Response,
  onDelta: ((text: string) => void) | undefined,
  maxOutputChars: number,
): Promise<ChatConsumeResult> {
  if (isJsonResponse(response)) {
    // Some compatible gateways ignore `stream:true` and answer with one JSON
    // completion. Treating that as a protocol error would make a perfectly good
    // provider unusable, so the same parser handles both shapes.
    const body = await readBoundedText(response, AI_LIMITS.chatResponseBytes)
    const choice = choiceFrom(parsedJson(body))
    const content = deltaText(choice)
    if (!content.trim()) throw aiFailure('AI_INVALID_RESPONSE')
    if (content.length > maxOutputChars) throw aiFailure('AI_OUTPUT_TOO_LARGE')
    const finishReason = finishReasonOf(choice) || 'stop'
    if (finishReason === 'length') throw aiFailure('AI_TRUNCATED')
    onDelta?.(content)
    return { content, finishReason }
  }

  let content = ''
  let finishReason = ''
  let sawDone = false
  await readSseData(response, AI_LIMITS.chatResponseBytes, (data) => {
    const payload = data.trim()
    if (!payload) return
    if (payload === '[DONE]') {
      sawDone = true
      return false
    }
    const parsed = parsedJson(payload)
    const choice = choiceFrom(parsed)
    const reason = finishReasonOf(choice)
    if (reason) finishReason = reason
    const text = deltaText(choice)
    if (!text) return
    content += text
    if (content.length > maxOutputChars) throw aiFailure('AI_OUTPUT_TOO_LARGE')
    onDelta?.(text)
  })

  if (finishReason === 'length') throw aiFailure('AI_TRUNCATED')
  if (!sawDone && !finishReason) throw aiFailure('AI_TRUNCATED')
  if (!content.trim()) throw aiFailure('AI_INVALID_RESPONSE')
  return { content, finishReason: finishReason || 'stop' }
}

async function postChat(request: ChatRequest, stream: boolean): Promise<Response> {
  // Reasoning models reject optional sampling fields, and a legacy max_tokens
  // can truncate the answer before any visible text. Keep the request minimal.
  const body = {
    model: request.upstream.model,
    messages: request.messages,
    stream,
  }
  let response: Response
  try {
    response = await fetchAiUpstream(request.upstream, 'chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + request.upstream.apiKey,
        Accept: stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify(body),
      signal: request.signal,
      redirect: 'error',
    })
  } catch (error) {
    if (isAbortError(error)) throw error
    throw aiFailure('AI_UPSTREAM_ERROR')
  }
  await assertUpstreamOk(response)
  return response
}

/**
 * Stream a chat completion. The caller receives deltas as soon as the provider
 * emits them, and the final result once the stream has a proper terminator.
 *
 * A missing `[DONE]` and a missing `finish_reason` together mean the connection
 * died mid-answer. That is surfaced as `AI_TRUNCATED` instead of being presented
 * as a complete answer; the UI keeps the partial text and offers retry.
 */
export async function streamChat(request: ChatRequest): Promise<ChatConsumeResult> {
  const response = await postChat(request, true)
  return consumeChat(response, request.onDelta, request.maxOutputChars ?? AI_LIMITS.outputChars)
}

/**
 * Non-streaming completion used by the auto-mode classifier.
 *
 * Classifier output is tiny and must be cheap. The 32-character ceiling makes
 * "write an essay about why this is CHAT" fail closed, and the route treats any
 * failure or unknown token as chat.
 */
export async function completeChat(request: ChatRequest): Promise<string> {
  const response = await postChat(request, false)
  const result = await consumeChat(response, undefined, request.maxOutputChars ?? AI_LIMITS.classifierOutputChars)
  return result.content
}

/** Re-exported so tests can construct an empty completion failure directly. */
export type { ChatConsumeResult }
export { AiFailure }
