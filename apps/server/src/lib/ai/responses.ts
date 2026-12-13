import { AI_LIMITS } from './messages.js'
import { aiFailure, isAbortError } from './errors.js'
import { assertUpstreamOk, isJsonResponse, readBoundedText, readSseData } from './http.js'
import { AI_SYSTEM_PROMPT } from './prompt.js'
import { fetchAiUpstream } from './provider-fetch.js'
import type { AiChatMessage, AiCitation, AiUpstream } from './types.js'

/**
 * The optional Responses API transport.
 *
 * Chat Completions remains the default path. This module exists for deployments
 * that explicitly opt into a Responses-capable model, hosted web search, and
 * request-scoped file/image input. It shares the same bounded readers, error
 * vocabulary and redirect policy as the chat transport so an operator does not
 * have to trade safety for the extra capabilities.
 */

/** An upload that has already passed route-level size/MIME/raster validation. */
export type AiToolAttachment =
  | { kind: 'image' | 'file'; name: string; mimeType: string; base64: string }
  | { kind: 'text'; name: string; text: string }
  /** A provider-hosted image URL the route already verified as owned and safe. */
  | { kind: 'image-url'; url: string }

/** A citation whose offsets are character indices into the rendered completion. */
export type AiSource = AiCitation

type ToolResponseOptions = {
  upstream: AiUpstream
  messages: readonly AiChatMessage[]
  signal: AbortSignal
  webSearch: boolean
  attachments?: readonly AiToolAttachment[]
  /** Defaults to AI_SYSTEM_PROMPT; the route passes opted-in personalization. */
  instructions?: string
  onDelta: (text: string) => void
  onSearching?: () => void
}

type InputTextPart = { type: 'input_text'; text: string }
type InputImagePart = { type: 'input_image'; image_url: string; detail: 'auto' }
type InputFilePart = { type: 'input_file'; filename: string; file_data: string }
type InputPart = InputTextPart | InputImagePart | InputFilePart

type ResponsesInput = {
  role: 'user' | 'assistant'
  content: string | InputPart[]
}

type ResponseObject = Record<string, unknown>

type TextSegment = {
  text: string
  annotations: unknown[]
}

const MAX_CITATIONS = 30
const MAX_CITATION_URL_CHARS = 4_096

function isRecord(value: unknown): value is ResponseObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseObject(text: string): ResponseObject {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw aiFailure('AI_INVALID_RESPONSE')
  }
  if (!isRecord(parsed)) throw aiFailure('AI_INVALID_RESPONSE')
  return parsed
}

/**
 * Accept raw base64, but strip a data-URL wrapper or transport whitespace if a
 * caller supplied one. The route has already checked the decoded bytes; this is
 * only about producing one canonical `data:` URL. It never accepts a remote URL.
 */
function normaliseBase64(value: string): string {
  const trimmed = value.trim()
  const comma = trimmed.indexOf(',')
  const payload = trimmed.startsWith('data:') && comma >= 0 ? trimmed.slice(comma + 1) : trimmed
  return payload.replace(/\s+/g, '')
}

function dataUrl(mimeType: string, base64: string): string {
  return 'data:' + mimeType.trim() + ';base64,' + normaliseBase64(base64)
}

function attachmentPart(attachment: AiToolAttachment): InputPart {
  if (attachment.kind === 'text') {
    return { type: 'input_text', text: attachment.text }
  }
  if (attachment.kind === 'image-url') {
    // The route already validated this as a safe, owner-scoped provider image
    // URL. This module never fetches it and accepts no URL from a caller.
    return { type: 'input_image', image_url: attachment.url, detail: 'auto' }
  }
  if (attachment.kind === 'image') {
    return { type: 'input_image', image_url: dataUrl(attachment.mimeType, attachment.base64), detail: 'auto' }
  }
  return { type: 'input_file', filename: attachment.name, file_data: dataUrl(attachment.mimeType, attachment.base64) }
}

/**
 * Build the Responses `input` array.
 *
 * Ordinary turns stay plain strings. Only the latest user turn is expanded into
 * a content array, and only when attachments were supplied: the API requires
 * file/image parts to live on the user message they describe, and older turns
 * must not silently receive the current upload.
 */
function inputFor(messages: readonly AiChatMessage[], attachments: readonly AiToolAttachment[]): ResponsesInput[] {
  let latestUser = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      latestUser = index
      break
    }
  }

  return messages.map((message, index) => {
    if (index !== latestUser || !attachments.length) {
      return { role: message.role, content: message.content }
    }
    const parts: InputPart[] = [{ type: 'input_text', text: message.content }]
    for (const attachment of attachments) parts.push(attachmentPart(attachment))
    return { role: message.role, content: parts }
  })
}

function requestBody(
  upstream: AiUpstream,
  messages: readonly AiChatMessage[],
  webSearch: boolean,
  attachments: readonly AiToolAttachment[],
  instructions: string,
): ResponseObject {
  const body: ResponseObject = {
    model: upstream.model,
    instructions,
    input: inputFor(messages, attachments),
    stream: true,
    store: false,
  }
  if (webSearch) {
    // Exactly one hosted tool. No function tools, MCP servers or executable
    // tools are ever accepted from a caller.
    body.tools = [{ type: 'web_search' }]
    body.tool_choice = 'required'
  }
  return body
}

function responseFrom(event: ResponseObject): ResponseObject {
  return isRecord(event.response) ? event.response : event
}

/** Every visible output_text segment, in stream order. Reasoning is skipped. */
function textSegments(response: ResponseObject): TextSegment[] {
  const output = response.output
  if (!Array.isArray(output)) return []
  const segments: TextSegment[] = []
  for (const item of output) {
    if (!isRecord(item) || item.type === 'reasoning') continue
    const content = item.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!isRecord(part)) continue
      if (part.type !== 'output_text' && part.type !== 'text') continue
      if (typeof part.text !== 'string') continue
      segments.push({
        text: part.text,
        annotations: Array.isArray(part.annotations) ? part.annotations : [],
      })
    }
  }
  return segments
}

function textFromResponse(response: ResponseObject): string {
  const segments = textSegments(response)
  const joined = segments.map((segment) => segment.text).join('')
  if (joined) return joined
  return typeof response.output_text === 'string' ? response.output_text : ''
}

/** A terminal object may still describe a failed or incomplete generation. */
function assertTerminalStatus(response: ResponseObject): void {
  const status = typeof response.status === 'string' ? response.status : ''
  if (status === 'failed') throw aiFailure('AI_UPSTREAM_ERROR')
  if (status === 'incomplete' || status === 'cancelled') throw aiFailure('AI_TRUNCATED')
}

export function safeCitationUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > MAX_CITATION_URL_CHARS) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    if (!url.hostname) return null
    return url.toString()
  } catch {
    return null
  }
}

/**
 * Extract inline URL citations from the terminal response.
 *
 * Annotation offsets are relative to the output_text segment that owns them,
 * while the browser needs offsets into the completion it rendered. Walk the
 * segments in order, remember how many characters preceded each one, and add
 * that segment start to every annotation. Anything that cannot be validated
 * against the rendered length is dropped rather than emitted with a bad span.
 */
function collectCitations(response: ResponseObject, renderedLength: number): AiSource[] {
  const sources: AiSource[] = []
  const seen = new Set<string>()
  let segmentStart = 0

  for (const segment of textSegments(response)) {
    for (const annotation of segment.annotations) {
      if (!isRecord(annotation) || annotation.type !== 'url_citation') continue
      const url = safeCitationUrl(annotation.url)
      const title = typeof annotation.title === 'string' ? annotation.title.trim() : ''
      if (!url || !title) continue
      const start = annotation.start_index
      const end = annotation.end_index
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue
      const relativeStart = start as number
      const relativeEnd = end as number
      if (relativeStart < 0 || relativeEnd <= relativeStart) continue
      if (relativeEnd > segment.text.length) continue
      const startIndex = segmentStart + relativeStart
      const endIndex = segmentStart + relativeEnd
      if (endIndex > renderedLength) continue
      const key = url + '\u0000' + startIndex + '\u0000' + endIndex
      if (seen.has(key)) continue
      seen.add(key)
      sources.push({ url, title, startIndex, endIndex })
      if (sources.length >= MAX_CITATIONS) return sources
    }
    segmentStart += segment.text.length
  }

  return sources
}

function appendDelta(text: string, delta: string, onDelta: (text: string) => void): string {
  if (!delta) return text
  const next = text + delta
  if (next.length > AI_LIMITS.outputChars) throw aiFailure('AI_OUTPUT_TOO_LARGE')
  onDelta(delta)
  return next
}

async function consumeStream(
  response: Response,
  onDelta: (text: string) => void,
  onSearching: (() => void) | undefined,
): Promise<{ citations: AiSource[] }> {
  let text = ''
  let completed: ResponseObject | null = null

  await readSseData(response, AI_LIMITS.chatResponseBytes, (data) => {
    const payloadText = data.trim()
    if (!payloadText) return
    // Chat Completions uses [DONE]; Responses still needs response.completed to
    // prove the generation finished. Treating [DONE] alone as success would
    // present a truncated answer as complete.
    if (payloadText === '[DONE]') return false

    const event = parseObject(payloadText)
    const type = typeof event.type === 'string' ? event.type : ''

    if (type === 'response.output_text.delta') {
      if (typeof event.delta === 'string') text = appendDelta(text, event.delta, onDelta)
      return
    }
    if (type === 'response.web_search_call.in_progress' || type === 'response.web_search_call.searching') {
      onSearching?.()
      return
    }
    if (type === 'response.completed') {
      completed = responseFrom(event)
      // The terminal event is authoritative; do not wait for a gateway to
      // close a keep-alive socket afterwards.
      return false
    }
    if (type === 'response.incomplete') throw aiFailure('AI_TRUNCATED')
    if (type === 'response.failed' || type === 'response.error' || type === 'error') {
      throw aiFailure('AI_UPSTREAM_ERROR')
    }
    // Reasoning deltas, item lifecycle events and any future event types are
    // deliberately ignored. Only visible output text is rendered.
  })

  if (!completed) {
    if (text.trim()) throw aiFailure('AI_TRUNCATED')
    throw aiFailure('AI_INVALID_RESPONSE')
  }

  const terminal = completed
  assertTerminalStatus(terminal)
  if (!text.trim()) {
    const fallback = textFromResponse(terminal)
    if (fallback) text = appendDelta(text, fallback, onDelta)
  }
  if (!text.trim()) throw aiFailure('AI_INVALID_RESPONSE')

  return { citations: collectCitations(terminal, text.length) }
}

async function consumeJson(
  response: Response,
  onDelta: (text: string) => void,
): Promise<{ citations: AiSource[] }> {
  const body = await readBoundedText(response, AI_LIMITS.chatResponseBytes)
  const root = parseObject(body)
  const type = typeof root.type === 'string' ? root.type : ''

  if (root.error || type === 'error' || type === 'response.error' || type === 'response.failed') {
    throw aiFailure('AI_UPSTREAM_ERROR')
  }
  if (type === 'response.incomplete') throw aiFailure('AI_TRUNCATED')

  const completed = responseFrom(root)
  assertTerminalStatus(completed)

  const text = textFromResponse(completed)
  if (!text.trim()) throw aiFailure('AI_INVALID_RESPONSE')
  if (text.length > AI_LIMITS.outputChars) throw aiFailure('AI_OUTPUT_TOO_LARGE')

  // A gateway may have turned this call into a single JSON response or shipped
  // an error envelope with HTTP 200. Both are handled before any output escapes.
  onDelta(text)
  return { citations: collectCitations(completed, text.length) }
}

/**
 * Stream one Responses API completion and return validated inline citations.
 *
 * `webSearch` is the only capability switch: when true the request gets exactly
 * one hosted `web_search` tool and requires the model to use it. Attachments are
 * data URLs built from already-validated bytes, so neither caller nor provider
 * can make this transport fetch a remote image/file URL.
 */
export async function streamToolResponse(options: ToolResponseOptions): Promise<{ citations: AiSource[] }> {
  const { upstream, messages, signal, webSearch, attachments = [], onDelta, onSearching } = options
  if (!messages.length) throw aiFailure('AI_INVALID_RESPONSE')

  const instructions = options.instructions?.trim() || AI_SYSTEM_PROMPT
  const body = requestBody(upstream, messages, webSearch, attachments, instructions)
  let response: Response
  try {
    response = await fetchAiUpstream(upstream, 'responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + upstream.apiKey,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    })
  } catch (error) {
    if (isAbortError(error)) throw error
    throw aiFailure('AI_UPSTREAM_ERROR')
  }

  await assertUpstreamOk(response)
  if (isJsonResponse(response)) return consumeJson(response, onDelta)
  return consumeStream(response, onDelta, onSearching)
}
