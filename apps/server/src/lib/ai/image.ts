import { Buffer } from 'node:buffer'
import { AI_LIMITS } from './messages.js'
import { aiFailure, isAbortError } from './errors.js'
import { assertUpstreamOk, readBoundedText, readSseData } from './http.js'
import { fetchAiUpstream } from './provider-fetch.js'
import type { AiImageResult, AiUpstream } from './types.js'

/**
 * The output sizes this deployment offers for generation and editing. The list
 * is deliberately closed: anything else is a client bug or an attempt to reach
 * an unbounded provider parameter, and is refused before the provider is called.
 */
export const AI_IMAGE_SIZES = ['1024x1024', '1024x1536', '1536x1024'] as const

/** A partial frame is capped well below the final-image ceiling. */
const PREVIEW_BASE64_CHARS = 4 * 1024 * 1024
/** At most two partial frames are surfaced, indexed 0 then 1. */
const PREVIEW_COUNT = 2
/** Two partial frames plus the completed image fit inside this stream budget. */
const IMAGE_STREAM_BYTES = 3 * AI_LIMITS.imageResponseBytes

/** One validated raster preview; the stream never yields a remote URL. */
type ImagePreview = { base64: string; mimeType: string }

type ImageRequest = {
  upstream: AiUpstream
  prompt: string
  /** Optional output size; absent keeps the provider's own default. */
  size?: (typeof AI_IMAGE_SIZES)[number]
  signal: AbortSignal
  /**
   * Opt-in progressive previews. When present the provider is asked to stream
   * partial images, and each validated frame is forwarded with its index.
   * Absent keeps the exact non-streaming request, body, and JSON parse.
   */
  onPreview?: (image: ImagePreview, index: number) => void
}

type ImageEditSource =
  | { base64: string; mimeType: string }
  | { url: string }

type ImageEditRequest = ImageRequest & { source: ImageEditSource; maskUrl?: string }

type RasterKind = { mimeType: string }

/**
 * Identify a raster by its bytes, never by a client- or provider-supplied MIME
 * label. SVG and HTML are deliberately absent: both can execute when rendered.
 */
export function rasterKind(data: Buffer): RasterKind | null {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return { mimeType: 'image/png' }
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { mimeType: 'image/jpeg' }
  if (data.length >= 6) {
    const header = data.subarray(0, 6).toString('ascii')
    if (header === 'GIF87a' || header === 'GIF89a') return { mimeType: 'image/gif' }
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mimeType: 'image/webp' }
  }
  if (data.length >= 12 && data.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = data.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return { mimeType: 'image/avif' }
  }
  return null
}

/** HTTPS only, no embedded credentials. The server never fetches this URL. */
export function safeImageUrl(value: string): string | null {
  if (!value || value.length > 4_096) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') return null
    if (url.username || url.password) return null
    if (!url.hostname) return null
    return url.toString()
  } catch {
    return null
  }
}

function normaliseBase64(value: string): string {
  const trimmed = value.trim()
  const comma = trimmed.indexOf(',')
  const payload = trimmed.startsWith('data:') && comma >= 0 ? trimmed.slice(comma + 1) : trimmed
  return payload.replace(/\s+/g, '')
}

function dataUrl(mimeType: string, base64: string): string {
  return 'data:' + mimeType + ';base64,' + base64
}

/**
 * Build an edit reference only from owned raster bytes or an already validated
 * provider URL. A client-supplied arbitrary URL never reaches this function.
 */
function editSourceUrl(source: ImageEditSource): string | null {
  if ('url' in source) return safeImageUrl(source.url)

  const mimeType = source.mimeType
  if (!mimeType.startsWith('image/')) return null
  const base64 = normaliseBase64(source.base64)
  if (!base64 || base64.length > AI_LIMITS.imageBase64Chars) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null
  const bytes = Buffer.from(base64, 'base64')
  if (!bytes.length || bytes.length > 15 * 1024 * 1024) return null
  const kind = rasterKind(bytes)
  if (!kind || kind.mimeType !== mimeType) return null
  return dataUrl(mimeType, base64)
}

async function requestImage(
  upstream: AiUpstream,
  path: 'images/generations' | 'images/edits',
  body: Record<string, unknown>,
  signal: AbortSignal,
  stream: boolean,
): Promise<Response> {
  let response: Response
  try {
    response = await fetchAiUpstream(upstream, path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + upstream.apiKey,
        Accept: stream ? 'text/event-stream, application/json' : 'application/json',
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
  return response
}

/**
 * Validate one base64 raster field: canonical base64, bounded size, and a
 * sniffed raster MIME type. Returns null when the field is not a non-empty
 * string, so a JSON result can still fall through to its URL shape.
 */
function parseRasterBase64(value: unknown): ImagePreview | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const normalised = normaliseBase64(value)
  if (!normalised || normalised.length > AI_LIMITS.imageBase64Chars) throw aiFailure('AI_OUTPUT_TOO_LARGE')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalised)) throw aiFailure('AI_INVALID_RESPONSE')
  const buffer = Buffer.from(normalised, 'base64')
  if (!buffer.length || buffer.length > 15 * 1024 * 1024) throw aiFailure('AI_OUTPUT_TOO_LARGE')
  const kind = rasterKind(buffer)
  if (!kind) throw aiFailure('AI_INVALID_RESPONSE')
  return { base64: normalised, mimeType: kind.mimeType }
}

/**
 * Validate the image payload without ever following the returned URL.
 *
 * A provider URL is passed to the authenticated browser only after checking its
 * scheme; the API process never issues a request to it. This is intentional: an
 * arbitrary result URL could target a private network address, and following it
 * would turn an upstream response into an SSRF primitive.
 */
async function parseImageResult(response: Response): Promise<AiImageResult> {
  const text = await readBoundedText(response, AI_LIMITS.imageResponseBytes)
  let payload: unknown
  try {
    payload = JSON.parse(text) as unknown
  } catch {
    throw aiFailure('AI_INVALID_RESPONSE')
  }
  if (!payload || typeof payload !== 'object') throw aiFailure('AI_INVALID_RESPONSE')
  const data = (payload as { data?: unknown }).data
  if (!Array.isArray(data) || !data.length) throw aiFailure('AI_INVALID_RESPONSE')
  const first = data[0]
  if (!first || typeof first !== 'object') throw aiFailure('AI_INVALID_RESPONSE')

  const raster = parseRasterBase64((first as { b64_json?: unknown }).b64_json)
  if (raster) return raster

  const url = (first as { url?: unknown }).url
  if (typeof url === 'string') {
    const safe = safeImageUrl(url)
    if (!safe) throw aiFailure('AI_INVALID_RESPONSE')
    return { url: safe }
  }

  throw aiFailure('AI_INVALID_RESPONSE')
}

/** True when the provider answered a streaming request with SSE, not JSON. */
function isEventStream(response: Response): boolean {
  return (response.headers.get('content-type') || '').toLowerCase().includes('text/event-stream')
}

/**
 * Validate a partial frame from the event stream. Partials are advisory, so a
 * malformed or oversized frame is ignored rather than failing the request.
 */
function parsePreview(value: unknown): ImagePreview | null {
  // Bound the raw field first: an oversized frame is never decoded, and the
  // shared final-image limits still apply to everything that fits.
  if (typeof value !== 'string' || value.length > PREVIEW_BASE64_CHARS) return null
  try {
    return parseRasterBase64(value)
  } catch {
    return null
  }
}

/**
 * Read a streamed image response. Only the completed event produces the final
 * image; validated partial events are forwarded to the caller. Unknown events
 * are ignored, and the reader is stopped as soon as completion is accepted.
 */
async function parseImageStream(
  response: Response,
  path: 'images/generations' | 'images/edits',
  onPreview: (image: ImagePreview, index: number) => void,
): Promise<AiImageResult> {
  const prefix = path === 'images/generations' ? 'image_generation' : 'image_edit'
  const partialType = prefix + '.partial_image'
  const completedType = prefix + '.completed'
  let lastIndex = -1
  let previews = 0
  let completed: ImagePreview | null = null

  await readSseData(response, IMAGE_STREAM_BYTES, (data) => {
    const line = data.trim()
    if (line === '[DONE]') throw aiFailure('AI_TRUNCATED')
    let event: unknown
    try {
      event = JSON.parse(line) as unknown
    } catch {
      return
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) return

    const record = event as {
      type?: unknown
      b64_json?: unknown
      error?: unknown
      index?: unknown
      partial_image_index?: unknown
    }
    // Provider errors carry no safe detail; they share the generic upstream code.
    if (record.type === 'error' || record.error) throw aiFailure('AI_UPSTREAM_ERROR')

    if (record.type === partialType) {
      if (previews >= PREVIEW_COUNT) return
      // OpenAI names the ordinal `partial_image_index`; a plain `index` is also
      // accepted. The ordinal must be 0 or 1 and strictly increase.
      const index = record.partial_image_index ?? record.index
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 1) return
      if (index <= lastIndex) return
      const preview = parsePreview(record.b64_json)
      if (!preview) return
      lastIndex = index
      previews += 1
      onPreview(preview, index)
      return
    }

    if (record.type !== completedType) return
    completed = parseRasterBase64(record.b64_json)
    if (!completed) throw aiFailure('AI_INVALID_RESPONSE')
    return false
  })

  // `[DONE]` and EOF both end the stream without a completion event.
  if (!completed) throw aiFailure('AI_TRUNCATED')
  return completed
}

/**
 * Route a response to the SSE or JSON parser. A provider may answer a streaming
 * request with JSON; that uses the existing parser and is never retried.
 */
async function parseImageResponse(
  response: Response,
  path: 'images/generations' | 'images/edits',
  onPreview?: (image: ImagePreview, index: number) => void,
): Promise<AiImageResult> {
  if (onPreview && isEventStream(response)) return parseImageStream(response, path, onPreview)
  return parseImageResult(response)
}

export async function generateImage({ upstream, prompt, size, signal, onPreview }: ImageRequest): Promise<AiImageResult> {
  // GPT Image rejects `response_format`. Both b64_json and HTTPS URL result
  // shapes are already accepted by the shared parser. `size` is only sent when
  // the caller asked for one, so the absent case stays byte-identical; the
  // streaming keys are likewise only added for an opted-in preview consumer.
  const response = await requestImage(
    upstream,
    'images/generations',
    {
      model: upstream.model,
      prompt,
      ...(size ? { size } : {}),
      ...(onPreview ? { stream: true, partial_images: 2 } : {}),
    },
    signal,
    Boolean(onPreview),
  )
  return parseImageResponse(response, 'images/generations', onPreview)
}

/**
 * Official JSON image edit: `/images/edits` with an `images` array.
 *
 * Raster bytes become a data URL; a provider URL is forwarded as-is and is never
 * fetched by this process. The response parser, bounds, and error vocabulary are
 * identical to generation.
 */
export async function editImage({ upstream, prompt, size, source, maskUrl, signal, onPreview }: ImageEditRequest): Promise<AiImageResult> {
  const imageUrl = editSourceUrl(source)
  if (!imageUrl) throw aiFailure('AI_INVALID_RESPONSE', 400)
  const response = await requestImage(
    upstream,
    'images/edits',
    {
      model: upstream.model,
      prompt,
      images: [{ image_url: imageUrl }],
      ...(size ? { size } : {}),
      ...(maskUrl ? { mask: { image_url: maskUrl } } : {}),
      ...(onPreview ? { stream: true, partial_images: 2 } : {}),
    },
    signal,
    Boolean(onPreview),
  )
  return parseImageResponse(response, 'images/edits', onPreview)
}
