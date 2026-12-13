/** Chat history helpers. Pure functions and one transport queue; no React. */

import type {
  AiChat, AiChatSavePayload, AiChatSummary, AiChatVersion, AiImage, AiImageContext, AiMessage, AiMode,
  AiTemporaryImageUpload,
} from './types'
import { normalizeAiReplyQuote } from './limits'
import { normalizeImageEditReplay } from './image-edit-replay'

export const MAX_CHAT_VERSIONS = 10
export const MAX_CHAT_TITLE = 80
/** Aggregate decoded picture bytes one explicit temporary-chat conversion may carry. */
export const MAX_TEMPORARY_IMAGE_BYTES = 32 * 1024 * 1024

const LAST_CHAT_KEY = 'mdocs-ai-last-chat'
const MODES: readonly AiMode[] = ['auto', 'chat', 'image']

/** Only the raster formats the image endpoint emits may travel inline. */
const INLINE_IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|jpg|webp|gif|avif));base64,([A-Za-z0-9+/]+={0,2})$/i

export function newAiId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  return 'ai-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9)
}

/**
 * A real RFC 4122 v4 UUID for the temporary-import idempotency key.
 *
 * `crypto.randomUUID` is preferred, then `crypto.getRandomValues`; only an
 * ancient or insecure context falls back to `Math.random`. Every branch keeps
 * the UUID shape the server contract requires, with no remote dependency.
 */
export function newSafeUuid(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  const bytes = new Uint8Array(16)
  if (cryptoApi?.getRandomValues) cryptoApi.getRandomValues(bytes)
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  let hex = ''
  for (let index = 0; index < bytes.length; index += 1) hex += (bytes[index] ?? 0).toString(16).padStart(2, '0')
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-'
    + hex.slice(16, 20) + '-' + hex.slice(20)
}

export function clipTitle(value: string): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean.slice(0, MAX_CHAT_TITLE) || '新对话'
}

export function titleFromMessages(messages: AiMessage[]): string {
  const first = messages.find((message) => message.role === 'user' && message.content.trim())
  return first ? clipTitle(first.content) : '新对话'
}

export function branchTitle(title: string): string {
  const suffix = '（分支）'
  return clipTitle(title).slice(0, MAX_CHAT_TITLE - suffix.length) + suffix
}

/** Persisted messages keep only the durable image identity, never image bytes. */
function storedImage(image: AiImage): AiImage {
  const copy: AiImage = {}
  if (image.assetId) copy.assetId = image.assetId
  if (image.url) copy.url = image.url
  if (image.mimeType) copy.mimeType = image.mimeType
  return copy
}

/**
 * A temporary snapshot may keep a generated image that has no durable identity
 * yet, so the draft can still be viewed and restored. The transcript JSON
 * never receives it: this snapshot only lives in component state until an
 * explicit conversion carries the bytes out.
 */
function temporaryStoredImage(image: AiImage): AiImage {
  if (image.assetId || image.url) return storedImage(image)
  const copy: AiImage = {}
  if (image.dataUrl) copy.dataUrl = image.dataUrl
  if (image.mimeType) copy.mimeType = image.mimeType
  return copy
}

function finishedImageEditReplay(message: AiMessage) {
  return message.role === 'assistant' && message.kind === 'image' && message.imageAction === 'edit'
    && message.image && message.status === 'complete'
    ? normalizeImageEditReplay(message.imageEditReplay)
    : undefined
}

function storedMessage(message: AiMessage, keepInlineImages: boolean): AiMessage {
  const { documentSources: _documentSources, imageEditReplay: _imageEditReplay, ...durable } = message
  if (durable.presentation !== 'writing' || durable.role !== 'assistant'
    || durable.status !== 'complete' || !durable.content.trim()) delete durable.presentation
  if (!durable.image) return durable
  const replay = finishedImageEditReplay(message)
  return {
    ...durable,
    image: keepInlineImages ? temporaryStoredImage(durable.image) : storedImage(durable.image),
    ...(replay ? { imageEditReplay: replay } : {}),
  }
}

/**
 * Serialises a live conversation for the API. Empty streaming placeholders are
 * omitted, and an inline data URL is never sent: the persisted contract is
 * `{ assetId?, url?, mimeType? }` only.
 *
 * `keepInlineImages` is the opt-in used by temporary in-memory version
 * snapshots: it retains a generated image that has no durable identity yet so
 * the draft can still be viewed and restored. It never unlocks attachments and
 * is never passed by an ordinary history write.
 */
export function messagesForPersistence(messages: AiMessage[], keepInlineImages = false): AiMessage[] {
  const stored = (message: AiMessage) => storedMessage(message, keepInlineImages)
  return messages
    .filter((message) => message.role === 'user'
      || !!message.content.trim()
      || !!message.image?.assetId
      || (keepInlineImages && !!message.image?.dataUrl)
      || !!message.image?.url
      || !!message.error)
    .map(stored)
}

export function normalizeMessages(messages: AiMessage[]): AiMessage[] {
  return messages
    .filter((message) => message && (message.role === 'user' || message.role === 'assistant'))
    .filter((message) => message.role === 'user'
      || !!message.content.trim()
      || !!message.image
      || !!message.error)
    .map((message): AiMessage => {
      const normalized: AiMessage = message.status === 'streaming'
        ? { ...message, status: message.content.trim() || message.image ? 'complete' : 'stopped' }
        : { ...message }
      if (normalized.searchKind !== 'automatic' && normalized.searchKind !== 'manual') delete normalized.searchKind
      if (normalized.presentation !== 'writing' || normalized.role !== 'assistant'
        || message.status !== 'complete' || !normalized.content.trim()) delete normalized.presentation
      delete normalized.documentSources
      const replay = finishedImageEditReplay(normalized)
      if (replay) normalized.imageEditReplay = replay
      else delete normalized.imageEditReplay
      if (message.role === 'user') {
        const replyQuote = normalizeAiReplyQuote(message.replyQuote)
        if (replyQuote) normalized.replyQuote = replyQuote
        else delete normalized.replyQuote
      } else {
        delete normalized.replyQuote
      }
      return normalized
    })
}

export function normalizeVersions(versions: AiChatVersion[] | undefined): AiChatVersion[] {
  if (!Array.isArray(versions)) return []
  return versions
    .filter((version) => version && Array.isArray(version.messages))
    .map((version) => ({
      id: typeof version.id === 'string' && version.id ? version.id : newAiId(),
      messages: normalizeMessages(version.messages),
    }))
    .filter((version) => version.messages.length > 0)
    .slice(-MAX_CHAT_VERSIONS)
}

export function versionsForPersistence(versions: AiChatVersion[]): AiChatVersion[] {
  return versions
    .map((version) => ({ id: version.id, messages: messagesForPersistence(version.messages) }))
    .filter((version) => version.messages.length > 0)
    .slice(-MAX_CHAT_VERSIONS)
}

/** One inline image located in the draft, with its detached base64 body. */
type InlineImageSplit = { mimeType: string; base64: string }

/**
 * Splits an inline generated image into its detached base64 body.
 *
 * The `data:` prefix is stripped and the shape validated, so only a real
 * base64 raster body is ever accepted. Anything malformed is rejected rather
 * than silently dropped: the caller turns rejection into a visible error and
 * keeps the whole temporary draft intact.
 */
function splitInlineImage(dataUrl: string): InlineImageSplit | null {
  const match = INLINE_IMAGE_DATA_URL.exec(dataUrl)
  if (!match) return null
  const base64 = match[2] ?? ''
  // A remainder of 1 can never be a decodable base64 body; unpadded 2/3 is fine.
  if (!base64 || base64.length % 4 === 1) return null
  const mimeType = (match[1] ?? '').toLowerCase() === 'image/jpg' ? 'image/jpeg' : (match[1] ?? '').toLowerCase()
  return { mimeType, base64 }
}

/** One inline body a follow-up may resend must stay under this bare base64 length. */
const MAX_IMAGE_CONTEXT_BASE64_CHARS = 20 * 1024 * 1024

/**
 * Resolves the one prior picture a follow-up turn may offer as an edit source.
 *
 * Deliberately narrow: only the immediately preceding message counts, so an
 * older picture never resurrects itself, and that message must be a finished
 * assistant image (`status` absent is the legacy spelling of `complete`). A
 * `streaming`, `stopped`, or `error` turn has no trustworthy result to edit.
 *
 * A regular chat can only name the durable asset, because its inline bytes are
 * not kept. A temporary draft has no saved asset at all, so it sends the bare
 * base64 body it still holds in memory: the `data:` prefix is stripped by
 * `splitInlineImage`, a malformed body is refused, and an oversized body is
 * skipped rather than silently truncated. There is no URL fallback: a remote
 * URL was never fetched by the server and is not an editable input.
 *
 * The answer is a request option only; nothing here is written to a message or
 * to transcript JSON.
 */
export function imageContextFrom(
  messages: readonly AiMessage[],
  temporary: boolean,
): AiImageContext | undefined {
  const previous = messages[messages.length - 1]
  if (!previous || previous.role !== 'assistant') return undefined
  if (previous.status !== undefined && previous.status !== 'complete') return undefined
  const image = previous.image
  if (!image) return undefined
  if (temporary) {
    // A temporary turn never persists an asset, so only the bytes qualify.
    if (!image.dataUrl) return undefined
    const inline = splitInlineImage(image.dataUrl)
    if (!inline || inline.base64.length > MAX_IMAGE_CONTEXT_BASE64_CHARS) return undefined
    return { base64: inline.base64 }
  }
  return image.assetId ? { assetId: image.assetId } : undefined
}

/** Message ids are unique per draft; version snapshots are keyed separately. */
function inlineKeyOwner(message: AiMessage): string {
  return 'message:' + message.id
}

function versionKeyOwner(versionId: string, index: number, messageId: string): string {
  return 'version:' + versionId + ':' + index + ':' + messageId
}

/**
 * Builds the explicit temporary-chat conversion payload.
 *
 * Runs against the live messages and versions *before* anything is normalised
 * into a stored shape, because that is the only point where the inline bytes
 * still exist. Each inline generated image becomes an opaque UUID placeholder
 * in `image.assetId`; the server rewrites each placeholder transactionally from
 * `images`. A byte-identical image seen again in any snapshot reuses the same
 * key, so a draft carrying the same picture twice only uploads it once.
 *
 * A malformed inline body is left untouched and counted as infinite size by
 * `temporaryInlineImageBytes`, so the caller refuses the save with a visible
 * error instead of losing that image.
 */
export function buildTemporaryChatSavePayload(
  messages: AiMessage[],
  versions: AiChatVersion[],
  meta: { title: string; mode: AiMode; studyMode: boolean },
): Omit<AiChatSavePayload, 'projectId'> & { images: AiTemporaryImageUpload[] } {
  const images: AiTemporaryImageUpload[] = []
  const keysByMime = new Map<string, string>()
  const keysByOwner = new Map<string, string>()

  const keyFor = (owner: string, inline: InlineImageSplit): string => {
    const existingOwner = keysByOwner.get(owner)
    if (existingOwner) return existingOwner
    // Reuse an identical body across snapshots instead of duplicating the
    // base64 string in the request.
    const identity = inline.mimeType + '\u0000' + inline.base64
    const reused = keysByMime.get(identity)
    if (reused) {
      keysByOwner.set(owner, reused)
      return reused
    }
    const key = newSafeUuid()
    keysByMime.set(identity, key)
    images.push({ key, base64: inline.base64 })
    keysByOwner.set(owner, key)
    return key
  }

  const convert = (message: AiMessage, owner: string): AiMessage => {
    const image = message.image
    if (!image?.dataUrl || image.assetId || image.url) return message
    const inline = splitInlineImage(image.dataUrl)
    if (!inline) return message
    return {
      ...message,
      image: {
        assetId: keyFor(owner, inline),
        mimeType: image.mimeType || inline.mimeType,
      },
    }
  }

  const convertedMessages = messages.map((message) => convert(message, inlineKeyOwner(message)))
  const convertedVersions = versions.map((version) => ({
    id: version.id,
    messages: version.messages.map((message, index) => convert(
      message,
      versionKeyOwner(version.id, index, message.id),
    )),
  }))

  return {
    title: meta.title,
    mode: meta.mode,
    studyMode: meta.studyMode,
    messages: messagesForPersistence(convertedMessages),
    versions: versionsForPersistence(convertedVersions),
    images,
  }
}

/** Decoded byte length of one already-validated base64 body. */
function decodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((base64.length * 3) / 4) - padding
}

/**
 * Aggregate decoded size of every distinct inline image a conversion would
 * carry, so the 32 MiB ceiling is checked against real picture bytes rather
 * than the ~4/3 base64 transport overhead.
 *
 * Counts each distinct body once, reusing the exact identity the payload
 * builder dedupes on, and scans both the live transcript and every version
 * snapshot. A body the splitter rejects is not skippable: it would be silently
 * sanitised away by the save, so it is reported as `Infinity` and the caller
 * refuses the write instead of dropping that image.
 */
export function temporaryInlineImageBytes(
  messages: readonly AiMessage[],
  versions: readonly AiChatVersion[],
): number {
  const seen = new Set<string>()
  let total = 0
  const lists: (readonly AiMessage[])[] = [messages]
  for (const version of versions) lists.push(version.messages)
  for (const list of lists) {
    for (const message of list) {
      const image = message.image
      if (!image?.dataUrl || image.assetId || image.url) continue
      const inline = splitInlineImage(image.dataUrl)
      if (!inline) return Number.POSITIVE_INFINITY
      const identity = inline.mimeType + '\u0000' + inline.base64
      if (seen.has(identity)) continue
      seen.add(identity)
      total += decodedBase64Bytes(inline.base64)
    }
  }
  return total
}

/**
 * Snapshot the current talk before an edit, regenerate, or version restore.
 *
 * `keepInlineImages` defaults to false so every regular history caller keeps
 * its existing bytes-free shape. A temporary draft opts in: without it an
 * image-only turn would be sanitised away and its dataUrl lost, and the version
 * could never reach an explicit conversion. It never enables attachments.
 */
export function pushVersion(
  versions: AiChatVersion[],
  messages: AiMessage[],
  keepInlineImages = false,
): AiChatVersion[] {
  const saved = messagesForPersistence(messages, keepInlineImages)
  if (!saved.length) return versions.slice(-MAX_CHAT_VERSIONS)
  return [...versions, { id: newAiId(), messages: saved }].slice(-MAX_CHAT_VERSIONS)
}

/** Preserve the live transcript before continuing from an inline branch. */
export function versionsForBranchContinuation(
  versions: AiChatVersion[],
  currentMessages: AiMessage[],
  targetId: string,
  keepInlineImages = false,
): AiChatVersion[] {
  const target = versions.find((version) => version.id === targetId)
  if (!target) return versions
  const fingerprint = JSON.stringify(messagesForPersistence(currentMessages, keepInlineImages))
  const alreadySaved = versions.some((version) => JSON.stringify(version.messages) === fingerprint)
  let next = alreadySaved || !currentMessages.length
    ? versions.slice(-MAX_CHAT_VERSIONS)
    : pushVersion(versions, currentMessages, keepInlineImages)
  if (!next.some((version) => version.id === targetId)) {
    next = [target, ...next.slice(-(MAX_CHAT_VERSIONS - 1))]
  }
  return next
}

/**
 * A pin timestamp, or null.
 *
 * Older servers omit the field entirely, so absent and malformed both mean
 * "not pinned"; an empty string is never a real timestamp and is dropped too.
 */
function pinnedAtOf(value: string | null | undefined): string | null {
  return typeof value === 'string' && value ? value : null
}

/**
 * A project id, or null.
 *
 * Same tolerance as `pinnedAtOf`: older servers omit the field, so absent and
 * malformed both read as "no project" and an empty string is dropped. A chat
 * belongs to at most one project, never to an unset one.
 */
function projectIdOf(value: string | null | undefined): string | null {
  return typeof value === 'string' && value ? value : null
}

/**
 * Whether the caller owns a chat.
 *
 * Same tolerance as the fields above, in the other direction: older servers
 * omit `owned`, and every chat they returned belonged to its caller, so absent
 * and malformed both read as `true`. Only an explicit `false` marks a chat
 * that somebody else shared with the caller.
 */
function ownedOf(value: boolean | undefined): boolean {
  return value !== false
}

/** An owner's display name, or undefined when the server did not name one. */
function ownerNameOf(value: string | undefined): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export function normalizeChat(chat: AiChat): AiChat {
  return {
    ...chat,
    title: clipTitle(chat.title || ''),
    mode: MODES.includes(chat.mode) ? chat.mode : 'auto',
    // Only an explicit `true` enables it: an older server that omits the field
    // (or a fixture that only carries the older shape) reads as off.
    studyMode: chat.studyMode === true,
    messages: normalizeMessages(chat.messages || []),
    versions: normalizeVersions(chat.versions),
    pinnedAt: pinnedAtOf(chat.pinnedAt),
    projectId: projectIdOf(chat.projectId),
    owned: ownedOf(chat.owned),
    ownerName: ownerNameOf(chat.ownerName),
  }
}

export function chatSummary(chat: AiChat): AiChatSummary {
  return {
    id: chat.id,
    title: clipTitle(chat.title || ''),
    archived: !!chat.archived,
    updatedAt: chat.updatedAt,
    version: chat.version,
    // Kept, not dropped: a save or rename echo must carry the pin it saw, and
    // an absent field from a legacy server reads as "not pinned".
    pinnedAt: pinnedAtOf(chat.pinnedAt),
    // Normalised to null for the same reason, so a summary never loses a
    // project by echoing an older server's silence.
    projectId: projectIdOf(chat.projectId),
    // Carried through every echo: a rename or save reply that dropped `owned`
    // would make the list treat a shared chat as the caller's own. Older
    // servers omit it, which reads as ownership.
    owned: ownedOf(chat.owned),
    ownerName: ownerNameOf(chat.ownerName),
  }
}

/**
 * The one displayed order of the history list.
 *
 * A pinned chat leads while it is not archived; archiving removes a chat from
 * that group, so archived rows keep one plain newest-first order. Inside the
 * pinned group the most recently pinned chat leads, then the newest update, then
 * the id — descending in every case, so the order is total and never depends on
 * the array position a response happened to use.
 */
export function compareChatSummaries(a: AiChatSummary, b: AiChatSummary): number {
  const aPinned = a.archived ? null : pinnedAtOf(a.pinnedAt)
  const bPinned = b.archived ? null : pinnedAtOf(b.pinnedAt)
  if (aPinned !== bPinned) {
    // Pinned before unpinned; two pinned rows compare by their pin time.
    if (aPinned === null) return 1
    if (bPinned === null) return -1
    return bPinned.localeCompare(aPinned)
  }
  const byUpdate = (b.updatedAt || '').localeCompare(a.updatedAt || '')
  if (byUpdate) return byUpdate
  return (b.id || '').localeCompare(a.id || '')
}

export function sortChatSummaries(chats: readonly AiChatSummary[]): AiChatSummary[] {
  return [...chats].sort(compareChatSummaries)
}

export function isConflictError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { status?: number }).status === 409
}

/* ---- "last open" pointer: an id, never content, token, or image bytes ---- */

export function readLastChatId(userId: string): string | null {
  try {
    const raw = localStorage.getItem(LAST_CHAT_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as { userId?: unknown; chatId?: unknown }
    if (value.userId !== userId || typeof value.chatId !== 'string') return null
    return value.chatId
  } catch {
    return null
  }
}

export function rememberLastChatId(userId: string | null, chatId: string | null): void {
  if (!userId) return
  try {
    if (!chatId) localStorage.removeItem(LAST_CHAT_KEY)
    else localStorage.setItem(LAST_CHAT_KEY, JSON.stringify({ userId, chatId }))
  } catch {
    // Storage can be unavailable in private mode; the conversation still lives
    // in the hook for this page session.
  }
}

/**
 * One serial save lane for the assistant.
 *
 * A queued save always runs the latest task, so bursts collapse into one write
 * per round. A failed write stops the lane and leaves the content in component
 * state for an explicit retry. `reset` invalidates in-flight callbacks when the
 * signed-in user changes.
 */
export class AiSaveQueue {
  private generation = 0
  private running = false
  private dirty = false
  private task: (() => Promise<boolean>) | null = null
  private promise: Promise<boolean> = Promise.resolve(true)

  schedule(task: () => Promise<boolean>): Promise<boolean> {
    this.task = task
    this.dirty = true
    return this.start()
  }

  flush(): Promise<boolean> {
    if (this.running) return this.promise
    if (!this.dirty || !this.task) return Promise.resolve(true)
    return this.start()
  }

  reset(): void {
    this.generation += 1
    this.running = false
    this.dirty = false
    this.task = null
    this.promise = Promise.resolve(true)
  }

  private start(): Promise<boolean> {
    if (this.running) return this.promise
    this.running = true
    this.promise = this.drain(this.generation)
    return this.promise
  }

  private async drain(generation: number): Promise<boolean> {
    let ok = true
    while (this.dirty && generation === this.generation) {
      this.dirty = false
      const task = this.task
      if (!task) break
      try {
        ok = await task()
      } catch {
        ok = false
      }
      if (!ok) {
        this.dirty = false
        break
      }
    }
    if (generation !== this.generation) return false
    this.running = false
    if (this.dirty) return this.start()
    return ok
  }
}
