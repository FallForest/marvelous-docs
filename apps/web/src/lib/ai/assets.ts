/** Protected image assets and safe remote image URLs for the AI surface. */

import { API } from '../api'
import { aiChatAssetPath } from '../endpoints'
import { MAX_ATTACHMENT_BYTES, MAX_DOCUMENT_IMAGE_BYTES } from './limits'
import type { AiImage } from './types'

/**
 * Only normalized HTTPS URLs are allowed to reach an <img> element or a direct
 * download. Anything else (javascript:, data: in a persisted field, credentials,
 * a protocol-relative location) is dropped.
 */
export function sanitizeHttpsImageUrl(value?: string): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null
    return url.href
  } catch {
    return null
  }
}

/**
 * Read a response body into a Blob.
 *
 * Without `maxBytes` this is exactly `response.blob()`, so every existing
 * gallery/download read keeps its old behaviour. With a limit the body is
 * streamed instead of buffered in one call: an advertised Content-Length over
 * the ceiling rejects before any of the body is read, and an endless or lying
 * stream is cancelled as soon as the bytes actually received exceed it. That
 * keeps an oversized document-insertion download from allocating unbounded
 * memory while it waits for a body that may never end.
 */
const DOCUMENT_IMAGE_TOO_LARGE = '图片超过 20 MB，无法插入文档。'

async function responseBlob(
  response: Response,
  maxBytes?: number,
  tooLargeMessage = DOCUMENT_IMAGE_TOO_LARGE,
): Promise<Blob> {
  if (maxBytes === undefined) return response.blob()

  const rawLength = response.headers.get('content-length')
  const advertised = rawLength === null ? Number.NaN : Number(rawLength)
  if (Number.isFinite(advertised) && advertised > maxBytes) {
    if (response.body) await response.body.cancel().catch(() => {})
    throw new Error(tooLargeMessage)
  }

  const body = response.body
  if (!body) {
    const blob = await response.blob()
    if (blob.size > maxBytes) throw new Error(tooLargeMessage)
    return blob
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      total += value.byteLength
      if (total > maxBytes) {
        // Stop the transfer explicitly; a rejected oversized body must not keep
        // the connection draining in the background.
        await reader.cancel().catch(() => {})
        throw new Error(tooLargeMessage)
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The stream is already errored or cancelled; nothing left to release.
    }
  }
  return new Blob(chunks, { type: response.headers.get('content-type') ?? '' })
}

export async function fetchAiChatAsset(
  token: string,
  assetId: string,
  signal?: AbortSignal,
  thumbnail = false,
  maxBytes?: number,
): Promise<Blob> {
  const path = aiChatAssetPath(assetId) + (thumbnail ? '?thumbnail=1' : '')
  const response = await fetch(API + '/api/v1' + path, {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + token, Accept: 'image/*' },
    credentials: 'same-origin',
    signal,
  })
  if (!response.ok) throw new Error(response.status === 404 ? '插图已不可用。' : '插图载入失败，请稍后重试。')
  const blob = await responseBlob(response, maxBytes)
  if (!blob.size) throw new Error('插图内容为空。')
  return blob
}

/** Optional messages for a bounded remote read; omitted fields keep the gallery wording. */
type RemoteImageReadOptions = {
  maxBytes?: number
  tooLargeMessage?: string
  emptyMessage?: string
  statusMessage?: (status: number) => string
}

export async function fetchRemoteImage(
  url: string,
  signal?: AbortSignal,
  options?: number | RemoteImageReadOptions,
): Promise<Blob> {
  const read: RemoteImageReadOptions = typeof options === 'number' ? { maxBytes: options } : options ?? {}
  const response = await fetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal,
  })
  if (!response.ok) {
    throw new Error(read.statusMessage ? read.statusMessage(response.status) : '远程插图载入失败。')
  }
  const blob = await responseBlob(response, read.maxBytes, read.tooLargeMessage)
  if (!blob.size) throw new Error(read.emptyMessage ?? '远程插图内容为空。')
  return blob
}

/**
 * Download source. A persisted asset is preferred so the result still works
 * after a refresh, even when the provider URL expires. A live remote URL is the
 * fallback, and the caller can still open it in a tab when both fail.
 */
export async function loadAiImageBlob(token: string, image: AiImage, signal?: AbortSignal): Promise<Blob> {
  if (token && image.assetId) {
    try {
      return await fetchAiChatAsset(token, image.assetId, signal)
    } catch (error) {
      if (!image.url) throw error
    }
  }
  const url = sanitizeHttpsImageUrl(image.url)
  if (url) return fetchRemoteImage(url, signal)
  throw new Error('图片地址不可用，请重新生成。')
}

/* ---- durable document insertion ---- */

/** Encoded size above which a data URL cannot decode to an allowed image. */
const MAX_DOCUMENT_IMAGE_BASE64_CHARS = Math.ceil(MAX_DOCUMENT_IMAGE_BYTES / 3) * 4
/** Longest accepted data URL, checked before the base64 regular expression runs. */
const MAX_INLINE_DOCUMENT_URL_CHARS = 'data:image/jpeg;base64,'.length + MAX_DOCUMENT_IMAGE_BASE64_CHARS

/**
 * Inline data is a temporary provider result, so only the three rasters image
 * generation actually returns are accepted. `image/svg+xml` is never eligible:
 * an SVG can execute script when a document renders it.
 */
const INLINE_DOCUMENT_MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** `/uploads` stores these five rasters; the extension is chosen from the bytes. */
const DOCUMENT_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
}

const REMOTE_CORS_MESSAGE = '无法读取远程图片，可能被跨域（CORS）策略拦截。请在新标签页打开原图后另存，或重新生成后再插入。'

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason === undefined ? new DOMException('操作已取消。', 'AbortError') : signal.reason
}

function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError'
}

/** Abort always wins over a source's own failure, so a cancelled turn stays cancelled. */
function rethrowIfAborted(error: unknown, signal: AbortSignal): void {
  if (signal.aborted) throwIfAborted(signal)
  if (isAbortError(error)) throw error
}

function isNetworkReadFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true
  const message = error instanceof Error ? error.message : ''
  return /Failed to fetch|NetworkError|Load failed|CORS/i.test(message)
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let value = ''
  for (let index = start; index < end; index += 1) value += String.fromCharCode(bytes[index] as number)
  return value
}

/**
 * Identify a raster from its leading bytes only, mirroring the server. The MIME
 * label supplied by a provider or an upload is never trusted; a type outside
 * this list (notably SVG) is rejected no matter what it claims to be.
 */
function documentImageMime(header: Uint8Array): string | null {
  if (header.length >= 8
    && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
    && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return 'image/png'
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return 'image/jpeg'
  if (header.length >= 6) {
    const signature = ascii(header, 0, 6)
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif'
  }
  if (header.length >= 12 && ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 12) === 'WEBP') return 'image/webp'
  if (header.length >= 12 && ascii(header, 4, 8) === 'ftyp') {
    const brand = ascii(header, 8, 12)
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
  }
  return null
}

/**
 * Turn fetched or decoded bytes into a File that `/uploads` will accept: the
 * body must be non-empty, under the shared limit, a known raster by signature,
 * and (for inline data) match the data URL it came from. The filename is
 * generated here so neither a provider name nor a prompt can choose an
 * extension; `declaredMime` is only ever one of the three inline types.
 */
async function documentImageFile(blob: Blob, signal: AbortSignal, declaredMime?: string): Promise<File> {
  throwIfAborted(signal)
  if (!blob.size) throw new Error('图片内容为空，无法插入文档。')
  if (blob.size > MAX_DOCUMENT_IMAGE_BYTES) throw new Error('图片超过 20 MB，无法插入文档。')

  // A raster signature lives in the first bytes; never buffer the whole image again.
  const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer())
  throwIfAborted(signal)

  const mimeType = documentImageMime(header)
  const extension = mimeType ? DOCUMENT_IMAGE_EXTENSIONS[mimeType] : undefined
  if (!mimeType || !extension) {
    throw new Error('图片格式不受支持，仅支持 PNG、JPEG、GIF、WebP 或 AVIF。')
  }
  if (declaredMime && declaredMime !== mimeType) {
    throw new Error('内联图片与声明格式不一致，请重新生成。')
  }

  return new File([blob], `ai-image-${Date.now().toString(36)}.${extension}`, {
    type: mimeType,
    lastModified: Date.now(),
  })
}

type InlineImageBudget = {
  maxBytes: number
  maxBase64Chars: number
  maxUrlChars: number
  tooLargeMessage: string
  encodedProblem: string
  emptyMessage: string
}

const DOCUMENT_INLINE_BUDGET: InlineImageBudget = {
  maxBytes: MAX_DOCUMENT_IMAGE_BYTES,
  maxBase64Chars: MAX_DOCUMENT_IMAGE_BASE64_CHARS,
  maxUrlChars: MAX_INLINE_DOCUMENT_URL_CHARS,
  tooLargeMessage: '图片超过 20 MB，无法插入文档。',
  encodedProblem: '内联图片超过 20 MB 或编码无效，无法插入文档。',
  emptyMessage: '图片内容为空，无法插入文档。',
}

/**
 * Strictly decode one inline provider result before it is uploaded.
 *
 * The header must name exactly PNG, JPEG or WebP and the body must be canonical
 * base64, so neither a `data:image/svg+xml` nor a URL-safe/whitespace variant can
 * slip through. The encoded length is bounded before `atob`, which also bounds
 * the decoded allocation, and the caller re-checks the result signature.
 */
function decodeInlineImage(
  dataUrl: string,
  signal: AbortSignal,
  budget: InlineImageBudget,
): { blob: Blob; mimeType: string } {
  throwIfAborted(signal)
  if (dataUrl.length > budget.maxUrlChars) throw new Error(budget.tooLargeMessage)

  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl)
  if (!match) throw new Error('内联图片格式无效，仅支持 PNG、JPEG 或 WebP 的 base64 数据。')
  const mimeType = (match[1] as string).toLowerCase()
  const encoded = match[2] as string
  if (!INLINE_DOCUMENT_MIME.has(mimeType) || encoded.length % 4 !== 0
    || encoded.length > budget.maxBase64Chars) {
    throw new Error(budget.encodedProblem)
  }

  let binary: string
  try {
    binary = atob(encoded)
  } catch {
    throw new Error('内联图片 base64 解码失败，请重新生成。')
  }
  if (!binary.length) throw new Error(budget.emptyMessage)
  if (binary.length > budget.maxBytes) throw new Error(budget.tooLargeMessage)

  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  throwIfAborted(signal)

  return { blob: new Blob([bytes], { type: mimeType }), mimeType }
}

function inlineDocumentImage(dataUrl: string, signal: AbortSignal): { blob: Blob; mimeType: string } {
  return decodeInlineImage(dataUrl, signal, DOCUMENT_INLINE_BUDGET)
}

/**
 * Produce a File for durable insertion into a document.
 *
 * Sources are tried in durability order: the owner-stored asset first (it keeps
 * working after a refresh and needs no provider CORS), then an inline temporary
 * data URL (decoded locally, no network), then the existing sanitized HTTPS
 * remote fallback. Remote reads reuse `fetchRemoteImage`'s `credentials: 'omit'`
 * and no-referrer policy; the API server is never asked to fetch the URL, so
 * there is no implicit proxy and no SSRF surface. A remote failure the browser
 * can only explain as CORS becomes an actionable Chinese message instead of a
 * download or a second, unsafe request.
 *
 * Every path validates the actual raster signature, enforces the 20 MiB limit,
 * rejects empty bodies, and stops as soon as `signal` aborts. Asset and remote
 * downloads pass the limit into the response read, so an oversized body is cut
 * off while streaming rather than after it has been fully buffered.
 */
export async function loadAiDocumentImageFile(token: string, image: AiImage, signal: AbortSignal): Promise<File> {
  throwIfAborted(signal)
  let failure: unknown = null

  if (token && image.assetId) {
    try {
      return await documentImageFile(await fetchAiChatAsset(token, image.assetId, signal, false, MAX_DOCUMENT_IMAGE_BYTES), signal)
    } catch (error) {
      rethrowIfAborted(error, signal)
      failure = error
      if (!image.dataUrl && !image.url) throw error
    }
  }

  if (image.dataUrl) {
    try {
      const { blob, mimeType } = inlineDocumentImage(image.dataUrl, signal)
      return await documentImageFile(blob, signal, mimeType)
    } catch (error) {
      rethrowIfAborted(error, signal)
      failure = error
      if (!image.url) throw error
    }
  }

  const url = sanitizeHttpsImageUrl(image.url)
  if (url) {
    try {
      return await documentImageFile(await fetchRemoteImage(url, signal, MAX_DOCUMENT_IMAGE_BYTES), signal)
    } catch (error) {
      rethrowIfAborted(error, signal)
      if (isNetworkReadFailure(error)) throw new Error(REMOTE_CORS_MESSAGE)
      throw error
    }
  }

  if (!image.dataUrl && !image.url && failure instanceof Error) throw failure
  throw new Error('图片地址不可用，请重新生成。')
}

/* ---- document picture -> assistant attachment ---- */

/**
 * A picture referenced from a document is an ordinary composer attachment, so
 * it keeps the shared per-attachment ceiling instead of the 20 MiB insertion one.
 */
const MAX_REFERENCE_IMAGE_BYTES = MAX_ATTACHMENT_BYTES
const MAX_REFERENCE_IMAGE_BASE64_CHARS = Math.ceil(MAX_REFERENCE_IMAGE_BYTES / 3) * 4
const MAX_REFERENCE_DATA_URL_CHARS = 'data:image/jpeg;base64,'.length + MAX_REFERENCE_IMAGE_BASE64_CHARS
const REFERENCE_TOO_LARGE = '文档图片超过 8 MiB，无法发送给 AI。'
const REFERENCE_CORS_MESSAGE = '无法读取文档图片，可能被跨域（CORS）策略拦截。请在新标签页打开原图后另存，再作为附件上传。'

const REFERENCE_INLINE_BUDGET: InlineImageBudget = {
  maxBytes: MAX_REFERENCE_IMAGE_BYTES,
  maxBase64Chars: MAX_REFERENCE_IMAGE_BASE64_CHARS,
  maxUrlChars: MAX_REFERENCE_DATA_URL_CHARS,
  tooLargeMessage: REFERENCE_TOO_LARGE,
  encodedProblem: '内联图片超过 8 MiB 或编码无效，无法发送给 AI。',
  emptyMessage: '文档图片内容为空，无法发送给 AI。',
}

/** Only the three rasters the existing vision routes accept. */
const REFERENCE_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

export function isAiRasterMime(mimeType: string): boolean {
  return Object.prototype.hasOwnProperty.call(REFERENCE_IMAGE_EXTENSIONS, mimeType)
}

/** Browser file pickers may leave the MIME type empty. */
export function isAiRasterName(name: string): boolean {
  return /\.(?:png|jpe?g|webp)$/i.test(name)
}

function referenceStatusMessage(status: number): string {
  if (status === 404) return '文档图片已不可用，请重新插入后再试。'
  if (status === 401 || status === 403) return '没有权限读取这张文档图片。'
  return '文档图片载入失败（HTTP ' + status + '），请稍后重试。'
}

/**
 * Resolve a document image source against the browser's own base URL. A
 * same-origin `/api/v1/uploads/...` attachment and a plain relative path are
 * both ordinary public reads; only credential-free http(s) is eligible.
 */
function resolveReferenceImageUrl(value: string): URL | null {
  const base = typeof window !== 'undefined'
    ? window.location.href
    : typeof document !== 'undefined' ? document.baseURI : 'http://localhost/'
  let url: URL
  try {
    url = new URL(value, base)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname || url.username || url.password) return null
  return url
}

/**
 * Build the composer File for a picture that was picked in the document rather
 * than from the desktop picker. The name comes from the validated signature, so
 * the upload never inherits a document-provided extension.
 */
async function referenceImageFile(blob: Blob, signal: AbortSignal, declaredMime?: string): Promise<File> {
  throwIfAborted(signal)
  if (!blob.size) throw new Error('文档图片内容为空，无法发送给 AI。')
  if (blob.size > MAX_REFERENCE_IMAGE_BYTES) throw new Error(REFERENCE_TOO_LARGE)

  const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer())
  throwIfAborted(signal)

  const mimeType = documentImageMime(header)
  const extension = mimeType ? REFERENCE_IMAGE_EXTENSIONS[mimeType] : undefined
  if (!mimeType || !extension) throw new Error('文档图片格式不受支持，仅支持 PNG、JPEG 或 WebP。')
  if (declaredMime && declaredMime !== mimeType) throw new Error('内联图片与声明格式不一致，无法发送给 AI。')

  return new File([blob], '文档图片.' + extension, {
    type: mimeType,
    lastModified: Date.now(),
  })
}

/**
 * Turn one document image source into a File the composer's ordinary upload
 * path accepts, without ever asking the API server to fetch a URL.
 *
 * An inline PNG/JPEG/WebP is decoded locally (length checked before `atob`); a
 * relative or absolute http(s) URL goes through `fetchRemoteImage`, which omits
 * credentials and the referrer and sends no Authorization header. A document
 * attachment under `/api/v1/uploads/...` is public-read in exactly the same way
 * the editor renders it. Both paths re-check the real raster signature and the
 * composer's 8 MiB ceiling, and stop as soon as `signal` aborts.
 */
export async function loadDocumentImageReferenceFile(src: string, signal: AbortSignal): Promise<File> {
  throwIfAborted(signal)
  const value = typeof src === 'string' ? src.trim() : ''
  if (!value) throw new Error('文档图片地址为空，无法发送给 AI。')

  if (/^data:/i.test(value)) {
    const { blob, mimeType } = decodeInlineImage(value, signal, REFERENCE_INLINE_BUDGET)
    return referenceImageFile(blob, signal, mimeType)
  }

  const url = resolveReferenceImageUrl(value)
  if (!url) throw new Error('文档图片地址不受支持，仅支持 http(s) 或内联图片。')

  let blob: Blob
  try {
    blob = await fetchRemoteImage(url.href, signal, {
      maxBytes: MAX_REFERENCE_IMAGE_BYTES,
      tooLargeMessage: REFERENCE_TOO_LARGE,
      emptyMessage: '文档图片内容为空，无法发送给 AI。',
      statusMessage: referenceStatusMessage,
    })
  } catch (error) {
    rethrowIfAborted(error, signal)
    if (isNetworkReadFailure(error)) throw new Error(REFERENCE_CORS_MESSAGE)
    throw error
  }
  return referenceImageFile(blob, signal)
}

/** Chromium refuses oversized clipboard bitmaps; 16MP also bounds canvas memory. */
const MAX_CLIPBOARD_PNG_PIXELS = 16_000_000

/**
 * Copy the gallery original pixels as a PNG. The ClipboardItem is built with a
 * pending blob so clipboard.write runs inside the user gesture; a PNG source is
 * passed through untouched, anything else is re-encoded at its original size.
 * Signed provider URLs and text fallbacks are never used here.
 */
export async function copyAiImage(token: string, image: AiImage): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.write !== 'function') return false
  if (typeof ClipboardItem === 'undefined') return false

  const pngPromise = loadAiImageBlob(token, image).then(async (blob) => {
    if (blob.type === 'image/png') return blob
    const bitmap = await createImageBitmap(blob)
    try {
      const { width, height } = bitmap
      if (!width || !height || width * height > MAX_CLIPBOARD_PNG_PIXELS) throw new Error('图片尺寸过大，无法复制。')
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('无法复制图片。')
      context.drawImage(bitmap, 0, 0)
      const png = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/png') })
      if (!png) throw new Error('无法复制图片。')
      return png
    } finally {
      bitmap.close()
    }
  })

  // write may throw or reject without ever consuming the blob, so consume a
  // rejection here instead of letting it surface as an unhandled promise.
  pngPromise.catch(() => {})

  try {
    const item = new ClipboardItem({ 'image/png': pngPromise })
    await navigator.clipboard.write([item])
    return true
  } catch {
    return false
  }
}
