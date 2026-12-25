import { API } from '../api'
import { aiFilePath } from '../endpoints'
import { loadAiImageBlob, sanitizeHttpsImageUrl } from './assets'
import { newSafeUuid } from './history'
import { MAX_AI_DOCUMENT_CITATIONS_PER_SOURCE, MAX_AI_DOCUMENT_REFS, MAX_ATTACHMENT_BYTES } from './limits'
import type {
  AiDocumentSource, AiFileMetadata, AiImage, AiMode, AiRequestMessage, AiRequestOptions, AiStreamEvent, AiTemporaryFileUpload,
} from './types'

export class AiClientError extends Error {
  readonly code: string
  readonly status: number
  readonly retryAfter: number | null

  constructor(code: string, message: string, status = 0, retryAfter: number | null = null) {
    super(message)
    this.name = 'AiClientError'
    this.code = code
    this.status = status
    this.retryAfter = retryAfter
  }
}

type StreamBody = AiRequestOptions & {
  mode: AiMode
  messages: AiRequestMessage[]
}

const DOCUMENT_SOURCE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function errorFromBody(body: unknown, status: number, retryAfter: number | null): AiClientError {
  const envelope: { error?: { code?: unknown; message?: unknown }; message?: unknown } = body && typeof body === 'object'
    ? body as { error?: { code?: unknown; message?: unknown }; message?: unknown }
    : {}
  const code = typeof envelope.error?.code === 'string' ? envelope.error.code : 'AI_REQUEST_FAILED'
  const message = typeof envelope.error?.message === 'string'
    ? envelope.error.message
    : typeof envelope.message === 'string' ? envelope.message : 'AI 请求失败，请稍后重试。'
  return new AiClientError(code, message, status, retryAfter)
}

/** Raster types a preview may carry; anything else is not a picture this UI can show. */
const PREVIEW_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'])
/** Decoded ceiling for one preview body. A larger frame is ignored, never buffered. */
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024
/** Canonical bare base64: the alphabet plus at most two trailing pad characters. */
const PREVIEW_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Validate one streamed preview frame and normalize it into the event shape.
 *
 * A preview is presentation-only, so a frame the browser cannot safely render is
 * dropped instead of failing the turn: `index` must be one of the two slots, the
 * mime must be a displayable raster, and the body must be canonical bare base64
 * within the decoded ceiling. Nothing is repaired or truncated here.
 */
function wellFormedPreview(
  payload: Record<string, unknown>,
): Extract<AiStreamEvent, { type: 'image-preview' }> | null {
  const slot = payload.index
  if (slot !== 0 && slot !== 1) return null
  const image = payload.image
  if (!image || typeof image !== 'object') return null
  const { base64, mimeType } = image as { base64?: unknown; mimeType?: unknown }
  if (typeof mimeType !== 'string' || !PREVIEW_MIME_TYPES.has(mimeType)) return null
  // A padded body is four characters per quantum; a remainder or bad padding is
  // malformed, and the alphabet test rejects a `data:` prefix or stray newline.
  if (typeof base64 !== 'string' || base64.length % 4 !== 0 || !PREVIEW_BASE64.test(base64)) return null
  if (base64Bytes(base64) > MAX_PREVIEW_BYTES) return null
  return { type: 'image-preview', image: { base64, mimeType }, index: slot }
}

/**
 * POST the conversation and consume the same-origin SSE event protocol.
 *
 * This deliberately does not use `lib/api.ts#request`: that helper buffers a
 * JSON response, while this endpoint streams deltas. The path and auth header
 * are otherwise identical, so the browser still only talks to its own origin.
 *
 * A turn carrying browser-staged attachments goes to `/ai/respond/temporary`:
 * that route accepts inline file bodies the durable route can only resolve from
 * an uploaded id. A turn carrying an inline image context does the same, because
 * a temporary draft's follow-up picture only exists as base64 in memory. Every
 * other request keeps the established endpoint, so no route changes shape for a
 * request that has no inline body.
 */
export async function streamAiResponse(
  token: string,
  body: StreamBody,
  onEvent: (event: AiStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const inline = Array.isArray(body.temporaryFiles) ? body.temporaryFiles.filter((file) => !!file?.id) : []
  const inlineContext = !!body.imageContext && 'base64' in body.imageContext
  const path = inline.length || inlineContext ? '/api/v1/ai/respond/temporary' : '/api/v1/ai/respond'
  let response: Response
  try {
    response = await fetch(API + path, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ ...body, persistImage: !body.temporary }),
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw error
    throw new AiClientError('AI_NETWORK', '无法连接 AI 服务，请检查网络后重试。')
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const retryAfter = Number(response.headers.get('Retry-After'))
    throw errorFromBody(payload, response.status, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)
  }
  if (!response.body) throw new AiClientError('AI_INVALID_RESPONSE', 'AI 服务没有返回内容，请重试。')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = 'message'
  let dataLines: string[] = []
  let settled = false

  const dispatch = () => {
    if (!dataLines.length) { eventName = 'message'; return }
    const data = dataLines.join('\n')
    const name = eventName
    eventName = 'message'
    dataLines = []
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(data) as Record<string, unknown>
    } catch {
      throw new AiClientError('AI_INVALID_RESPONSE', 'AI 服务响应无法识别，请重试。')
    }
    const type = typeof payload.type === 'string' ? payload.type : name
    if (type === 'error') {
      settled = true
      throw new AiClientError(
        typeof payload.code === 'string' ? payload.code : 'AI_UPSTREAM_ERROR',
        typeof payload.message === 'string' ? payload.message : 'AI 服务暂时不可用，请稍后重试。',
      )
    }
    if (type === 'done') settled = true
    if (type === 'image-preview') {
      // A malformed frame is dropped silently: it must never fail a turn whose
      // text, sources, image, and done events are still perfectly good.
      const preview = wellFormedPreview(payload)
      if (preview) onEvent(preview)
      return
    }
    if (type === 'document-sources') {
      if (!Array.isArray(payload.documents)) return
      const documents: AiDocumentSource[] = []
      const seen = new Set<string>()
      for (const value of payload.documents) {
        if (!value || typeof value !== 'object') continue
        const item = value as Record<string, unknown>
        if (typeof item.documentId !== 'string' || !DOCUMENT_SOURCE_UUID.test(item.documentId)) continue
        const title = typeof item.title === 'string' ? item.title.trim().slice(0, 500) : ''
        if (!title || seen.has(item.documentId)) continue
        seen.add(item.documentId)
        const citationOffsets = Array.isArray(item.citationOffsets)
          ? [...new Set(item.citationOffsets.slice(0, MAX_AI_DOCUMENT_CITATIONS_PER_SOURCE)
            .filter((offset): offset is number => Number.isSafeInteger(offset) && offset >= 0))]
          : []
        documents.push({
          documentId: item.documentId, title, truncated: item.truncated === true,
          ...(citationOffsets.length ? { citationOffsets } : {}),
        })
        if (documents.length >= MAX_AI_DOCUMENT_REFS) break
      }
      if (documents.length) onEvent({ type: 'document-sources', documents })
      return
    }
    if (type === 'memory-update') {
      const count = Number(payload.count)
      if (Number.isSafeInteger(count) && count > 0) {
        const scope = payload.scope === 'project' || payload.scope === 'account' ? payload.scope : undefined
        const projectId = typeof payload.projectId === 'string' && DOCUMENT_SOURCE_UUID.test(payload.projectId)
          ? payload.projectId
          : undefined
        const items = Array.isArray(payload.items)
          ? payload.items
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
            .map((entry) => {
              const op: 'added' | 'updated' | 'deleted' | undefined =
                entry.op === 'added' || entry.op === 'updated' || entry.op === 'deleted' ? entry.op : undefined
              return {
                ...(op ? { op } : {}),
                ...(typeof entry.slot === 'string' && entry.slot.trim() ? { slot: entry.slot.trim().slice(0, 64) } : {}),
                text: typeof entry.text === 'string' ? entry.text.trim().slice(0, 300) : '',
              }
            })
            .filter((entry) => entry.text.length > 0)
            .slice(0, 3)
          : undefined
        onEvent({
          type: 'memory-update',
          count,
          ...(scope ? { scope } : {}),
          ...(projectId ? { projectId } : {}),
          ...(items?.length ? { items } : {}),
        })
      }
      return
    }
    if (type === 'writing-draft') {
      onEvent({ type: 'writing-draft' })
      return
    }
    if (type === 'status' || type === 'delta' || type === 'sources' || type === 'image' || type === 'done') {
      onEvent(payload as unknown as AiStreamEvent)
    }
  }

  const consumeLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') { dispatch(); return }
    if (line.startsWith(':')) return
    if (line.startsWith('event:')) { eventName = line.slice(6).trim() || 'message'; return }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline < 0) break
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        consumeLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer) consumeLine(buffer)
    dispatch()
  } finally {
    reader.releaseLock()
  }

  if (!settled) throw new AiClientError('AI_TRUNCATED', 'AI 输出不完整，请重试。')
}

function imageExtension(mimeType?: string): string {
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
  }
  return map[mimeType || ''] || 'png'
}

function safeFilename(prompt: string, mimeType?: string): string {
  const stem = prompt.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'ai-illustration'
  return stem + '-ai.' + imageExtension(mimeType)
}

function clickDownload(href: string, filename: string, newTab = false) {
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  if (newTab) {
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
  }
  document.body.appendChild(link)
  link.click()
  link.remove()
}

/**
 * Save a generated image.
 *
 * A data URL downloads directly. A persisted result is fetched as a protected
 * asset with the bearer token, so download still works after a refresh. A
 * remote URL is the fallback, fetched by the browser with `credentials: 'omit'`
 * and no referrer. When both fail, a safe HTTPS URL is opened in a new tab and
 * the user can save it there. The API server is never asked to fetch a URL.
 */
export async function downloadAiImage(
  image: AiImage,
  prompt: string,
  token = '',
): Promise<'downloaded' | 'opened'> {
  const filename = safeFilename(prompt, image.mimeType)
  if (image.dataUrl) {
    clickDownload(image.dataUrl, filename)
    return 'downloaded'
  }

  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), image.assetId ? 30_000 : 20_000)
  try {
    const blob = await loadAiImageBlob(token, image, controller.signal)
    const objectUrl = URL.createObjectURL(blob)
    try {
      clickDownload(objectUrl, filename)
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000)
    }
    return 'downloaded'
  } catch {
    const safeUrl = sanitizeHttpsImageUrl(image.url)
    if (!safeUrl) throw new AiClientError('AI_IMAGE_MISSING', '图片地址不可用，请重新生成。')
    clickDownload(safeUrl, filename, true)
    return 'opened'
  } finally {
    window.clearTimeout(timer)
  }
}

function downloadFilename(name: string): string {
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '-').replace(/^[.\s-]+|[.\s-]+$/g, '').slice(0, 160)
  return clean || 'attachment'
}

/* ---- browser-memory staging for temporary drafts ---- */

/** The shared per-attachment ceiling; the durable upload route enforces it too. */
export const MAX_TEMPORARY_FILE_BYTES = MAX_ATTACHMENT_BYTES
/** Aggregate decoded ceiling for everything a temporary draft holds in RAM. */
export const MAX_TEMPORARY_FILE_TOTAL_BYTES = 32 * 1024 * 1024
/** Mirrors the 64 staging ids one durable import may carry. */
const MAX_TEMPORARY_FILE_COUNT = 64

/** Extension-driven MIME map, so a re-upload keeps the original type. */
const TEMPORARY_FILE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

/** Anything else is refused rather than guessed into a wrong category. */
const SUPPORTED_TEMPORARY_MIME = new Set(Object.values(TEMPORARY_FILE_MIME))

const BASE64_BODY = /^[A-Za-z0-9+/]+={0,2}$/

function temporaryFileExtension(name: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(name.trim())
  return match?.[1]?.toLowerCase() ?? ''
}

/** Decoded byte length of a canonical base64 body, without decoding it. */
function base64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((base64.length * 3) / 4) - padding
}

/** Strips a `data:` prefix so a FileReader result is accepted as-is. */
function base64Body(raw: string): string {
  const comma = raw.indexOf(',')
  return comma >= 0 ? raw.slice(comma + 1) : raw
}

/** One staged attachment. Held only in this module's Map, never persisted. */
type StagedFile = {
  meta: AiFileMetadata
  base64: string
  /** True once a request or import referenced it; such entries are retained. */
  used: boolean
}

/**
 * Constructor-injected staging store.
 *
 * The hook creates exactly one instance and clears it on mode exit, reset, and
 * account change. It is a plain Map, so nothing here touches localStorage,
 * IndexedDB, or the network: a temporary attachment exists only as long as the
 * page session does.
 */
export class TemporaryFileStore {
  private readonly files = new Map<string, StagedFile>()

  metadata(id: string): AiFileMetadata | null {
    return this.files.get(id)?.meta ?? null
  }

  /** The inline payload shape the temporary endpoint consumes. */
  upload(id: string): AiTemporaryFileUpload | null {
    const entry = this.files.get(id)
    if (!entry) return null
    return { id: entry.meta.id, name: entry.meta.name, base64: entry.base64 }
  }

  /** Canonical base64 body, for a Blob download without a server round trip. */
  base64(id: string): string | null {
    return this.files.get(id)?.base64 ?? null
  }

  /**
   * Stage one attachment and return its metadata.
   *
   * Validation is total and happens before anything is inserted, so a rejected
   * upload leaves the map exactly as it was. Size is derived from the base64
   * length rather than kept from the caller, so a lying client cannot smuggle an
   * oversized body past the ceiling.
   */
  add(name: string, rawBase64: string, mimeType?: string): AiFileMetadata {
    const cleanName = name.trim().replace(/[\\/\u0000-\u001f\u007f]/g, '-').slice(0, 200) || 'attachment'
    const extension = temporaryFileExtension(cleanName)
    const extensionMime = TEMPORARY_FILE_MIME[extension]
    if (!extensionMime) {
      throw new AiClientError('AI_TEMPORARY_FILE_TYPE', '临时对话仅支持 PNG、JPG、WEBP、PDF、TXT、MD、CSV、JSON、DOCX、PPTX、XLSX 附件。')
    }
    // An explicit mime may refine the type but never contradicts the extension.
    const declared = mimeType?.trim().toLowerCase()
    if (declared && SUPPORTED_TEMPORARY_MIME.has(declared) && !(extension === 'jpg' && declared === 'image/jpeg')
      && declared !== extensionMime) {
      throw new AiClientError('AI_TEMPORARY_FILE_TYPE', '附件的类型与扩展名不一致，请重新选择文件。')
    }
    const base64 = base64Body(rawBase64)
    if (!base64 || !BASE64_BODY.test(base64)) {
      throw new AiClientError('AI_TEMPORARY_FILE_INVALID', '无法读取文件内容，请重新选择。')
    }
    // A remainder of 1 can never be a decodable base64 body.
    if (base64.length % 4 === 1) {
      throw new AiClientError('AI_TEMPORARY_FILE_INVALID', '无法读取文件内容，请重新选择。')
    }
    const size = base64Bytes(base64)
    if (size < 1) throw new AiClientError('AI_TEMPORARY_FILE_INVALID', '文件内容为空，请重新选择。')
    if (size > MAX_TEMPORARY_FILE_BYTES) {
      throw new AiClientError('AI_TEMPORARY_FILE_TOO_LARGE', '单个附件超过 8 MiB 上限。')
    }
    // Every staged entry keeps its own id and is imported separately, so equal
    // bytes are still two attachments: both guards count each entry once.
    if (this.files.size >= MAX_TEMPORARY_FILE_COUNT) {
      throw new AiClientError('AI_TEMPORARY_FILE_COUNT_LIMIT', '临时对话最多保留 64 个附件，请先移除部分附件。')
    }
    if (this.totalBytes() + size > MAX_TEMPORARY_FILE_TOTAL_BYTES) {
      throw new AiClientError('AI_TEMPORARY_FILE_TOTAL_LIMIT', '临时对话的附件总量超过 32 MiB 上限，请先移除部分附件或改为保存草稿。')
    }
    const metadata: AiFileMetadata = { id: newSafeUuid(), name: cleanName, mimeType: extensionMime, size }
    this.files.set(metadata.id, { meta: metadata, base64, used: false })
    return metadata
  }

  /** Marks the ids a request actually referenced, so a discard keeps them. */
  markUsed(ids: readonly string[]): void {
    for (const id of ids) {
      const entry = this.files.get(id)
      if (entry) entry.used = true
    }
  }

  /**
   * Drops one staged attachment.
   *
   * Only an entry no request has referenced may be deleted: a payload already
   * sent stays resolvable for the current turn, a retry, and every version
   * snapshot that still names it. Returns false when nothing was removed, so
   * the caller can keep the attachment visible instead of pretending.
   */
  discard(id: string): boolean {
    const entry = this.files.get(id)
    if (!entry) return false
    if (entry.used) return false
    this.files.delete(id)
    return true
  }

  /** Drops every attachment, referenced or not: mode exit, reset, account change. */
  clear(): void {
    this.files.clear()
  }

  /** Staged bytes still resolvable, for the composer's remaining budget. */
  totalBytes(): number {
    let total = 0
    for (const entry of this.files.values()) total += base64Bytes(entry.base64)
    return total
  }
}

/**
 * Decodes canonical base64 into bytes for a local download.
 *
 * `atob` is the only decoder available in a browser here; an oversized body is
 * bounded by the staging ceiling, so the byte array stays within memory.
 */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/**
 * Save one blob through a short-lived object URL.
 *
 * The revoke is deferred so a slow browser cannot race the click. One adapter
 * keeps every private download on the same URL lifetime and safe filename.
 */
function downloadBlob(blob: Blob, name: string): void {
  const objectUrl = URL.createObjectURL(blob)
  try {
    clickDownload(objectUrl, downloadFilename(name))
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000)
  }
}

/**
 * Decode one staged temporary attachment straight from RAM.
 *
 * Nothing is fetched: the bytes never left the browser, so a staged file can
 * still be read after its draft was discarded from the transcript.
 */
export function stagedFileBlob(store: TemporaryFileStore, file: AiFileMetadata): Blob {
  const base64 = store.base64(file.id)
  if (!base64) throw new AiClientError('AI_FILE_MISSING', '附件已从临时对话中移除，请重新上传。')
  return new Blob([base64ToBytes(base64)], { type: file.mimeType || 'application/octet-stream' })
}

/** Download one staged temporary attachment straight from RAM. */
export function downloadStagedFile(store: TemporaryFileStore, file: AiFileMetadata): void {
  downloadBlob(stagedFileBlob(store, file), file.name)
}

/**
 * Fetch one private uploaded input with the bearer token.
 *
 * The route answers with an attachment body, so the browser never needs a
 * public file URL. The caller's signal is relayed and a 30s ceiling aborts the
 * request; an abort keeps the platform's rejection unchanged.
 */
export async function fetchAiFileBlob(
  token: string,
  file: AiFileMetadata,
  signal?: AbortSignal,
): Promise<Blob> {
  const controller = new AbortController()
  const relay = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', relay, { once: true })
  const timer = window.setTimeout(() => controller.abort(), 30_000)
  try {
    const response = await fetch(API + '/api/v1' + aiFilePath(file.id), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'same-origin',
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new AiClientError(
        'AI_FILE_DOWNLOAD_FAILED',
        response.status === 404 ? '附件已不可用。' : '附件下载失败，请稍后重试。',
        response.status,
      )
    }
    const blob = await response.blob()
    if (!blob.size) throw new AiClientError('AI_FILE_DOWNLOAD_FAILED', '附件内容为空。')
    return blob
  } finally {
    window.clearTimeout(timer)
    signal?.removeEventListener('abort', relay)
  }
}

/** Download one private uploaded input with the bearer token. */
export async function downloadAiFile(
  token: string,
  file: AiFileMetadata,
  signal?: AbortSignal,
): Promise<void> {
  downloadBlob(await fetchAiFileBlob(token, file, signal), file.name)
}
