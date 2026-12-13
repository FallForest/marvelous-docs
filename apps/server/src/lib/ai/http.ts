import { AiFailure, aiFailure } from './errors.js'

/**
 * Read a response body with a hard ceiling before it becomes an unbounded JS
 * string. Reads happen chunk-by-chunk, so a malicious or broken provider cannot
 * allocate the whole body first and then fail the length check.
 */
export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const parts: string[] = []
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw aiFailure('AI_OUTPUT_TOO_LARGE')
      }
      parts.push(decoder.decode(value, { stream: true }))
    }
    parts.push(decoder.decode())
    return parts.join('')
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

/**
 * Parse the SSE framing used by OpenAI-compatible providers.
 *
 * Only `data:` fields matter to us. Comments (`:` lines, including our own
 * keepalive and provider heartbeats) and `event:` names are ignored. Multiple
 * data lines in one event are joined with newlines as the SSE specification
 * requires, then the caller decides whether the payload is JSON.
 *
 * Returning `false` from the callback stops reading and cancels the body. This
 * lets `[DONE]` end the stream even when the gateway keeps the socket open.
 */
export async function readSseData(response: Response, maxBytes: number, onData: (data: string) => boolean | void): Promise<void> {
  const body = response.body
  if (!body) throw aiFailure('AI_INVALID_RESPONSE')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let bytes = 0
  let dataLines: string[] = []
  let stopped = false

  const dispatch = () => {
    if (!dataLines.length) return
    const payload = dataLines.join('\n')
    dataLines = []
    if (onData(payload) === false) stopped = true
  }

  const consumeLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') { dispatch(); return }
    if (line.startsWith(':')) return
    if (!line.startsWith('data:')) return
    dataLines.push(line.slice(5).replace(/^ /, ''))
  }

  try {
    while (!stopped) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw aiFailure('AI_OUTPUT_TOO_LARGE')
      }
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        consumeLine(line)
        if (stopped) break
      }
    }
    if (!stopped) {
      buffer += decoder.decode()
      if (buffer) consumeLine(buffer)
      dispatch()
    }
  } catch (error) {
    // A parser or size failure must also stop the provider stream; otherwise
    // the dropped reader keeps the upstream response alive in the background.
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    // `[DONE]` is terminal even when the gateway keeps the connection open, so
    // stop reading instead of waiting for a timeout after a completed send.
    if (stopped) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/** Turn an upstream HTTP status into a safe failure; never read or forward its body. */
export async function assertUpstreamOk(response: Response): Promise<void> {
  if (response.ok) return
  await response.body?.cancel().catch(() => undefined)
  if (response.status === 429) throw aiFailure('AI_RATE_LIMITED', 429)
  if (response.status === 401 || response.status === 403) throw aiFailure('AI_UPSTREAM_AUTH', 502)
  throw aiFailure('AI_UPSTREAM_ERROR', 502)
}

/** True for provider responses that are JSON despite a streaming request. */
export function isJsonResponse(response: Response): boolean {
  const type = (response.headers.get('content-type') || '').toLowerCase()
  return type.includes('application/json') || type.includes('+json')
}

/** Re-throw a classified failure and wrap anything unexpected. */
export function asAiFailure(error: unknown): AiFailure {
  if (error instanceof AiFailure) return error
  return aiFailure('AI_UPSTREAM_ERROR')
}
