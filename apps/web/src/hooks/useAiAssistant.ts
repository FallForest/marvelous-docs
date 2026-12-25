import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/endpoints'
import {
  AiClientError, AiSaveQueue, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_FILES, MAX_ATTACHMENT_TOTAL_BYTES, normalizeAiDocumentIds,
  normalizeAiReplyQuote,
  MAX_CHAT_TITLE, MAX_TEMPORARY_IMAGE_BYTES,
  TemporaryFileStore, branchTitle, buildTemporaryChatSavePayload, chatSummary, clipTitle, downloadAiFile,
  downloadAiImage, downloadStagedFile, fetchAiChatAsset, fetchAiFileBlob, imageContextFrom, isConflictError, messagesForPersistence, newAiId,
  newSafeUuid, normalizeChat, normalizeSources, normalizeVersions, pushVersion, readLastChatId, rememberLastChatId,
  sortChatSummaries, sourceHostname, stagedFileBlob, streamAiResponse, temporaryInlineImageBytes, titleFromMessages,
  versionsForBranchContinuation, versionsForPersistence,
} from '../lib/ai'
import type {
  AiChat, AiChatSaveState, AiChatSummary, AiChatVersion, AiFileMetadata, AiImage, AiImageSize, AiMessage,
  AiMode, AiPhase, AiProject, AiProjectInput, AiRequestMessage, AiRequestOptions, AiServiceState, AiStreamEvent,
  AiReplyQuote, AiTemporaryFileUpload, AiTemporaryFileUploadPayload, AiWebSource,
} from '../lib/ai'
import type { AiVoiceTranscriptEntry } from '../lib/ai/voice'
import {
  MAX_WRITING_DRAFT_CHARS, writingDraftContext, type AiWritingDraft,
} from '../lib/ai/writing-draft'
import { imageEditReplayForRequest } from '../lib/ai/image-edit-replay'
import { isAiRasterMime } from '../lib/ai/assets'
import { AiComposerDraftStore, type AiComposerDraftScope } from '../lib/ai/composer-draft'
import type { AiMemoryUpdateNotice } from '../lib/ai/memory-command'
import type { DraftStorage } from '../lib/local-drafts'

const FALLBACK_LIMITS = { messages: 24, messageChars: 8_000, totalChars: 24_000 }

function safeComposerDraftStorage(): DraftStorage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null }
}
/** A draft title longer than this is rejected, never truncated. */
const MAX_WRITING_DRAFT_TITLE = 500
const MAX_VOICE_HISTORY_ENTRIES = 12
const MAX_VOICE_HISTORY_CHARS = 2_000
/** The caption the client writes on a successfully generated picture. */
const GENERATED_IMAGE_CAPTION = '插图已生成。'
/** Retain a few recent selections in RAM for exact local retries. */
const IMAGE_EDIT_MASK_CACHE_LIMIT = 4
/** Mirrors the server's `documentQuote` ceiling; a longer excerpt is clipped. */
const MAX_DOCUMENT_QUOTE_CHARS = 3600

/**
 * The one normalized document excerpt a request may carry.
 *
 * Accidental surrounding whitespace is dropped and a selection that is only
 * whitespace rides no request at all; anything longer than the server ceiling is
 * clipped so a valid turn is never refused for size. The transcript is never
 * given this value: it lives on the request options only.
 */
function documentQuoteFor(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text) return undefined
  return text.length > MAX_DOCUMENT_QUOTE_CHARS ? text.slice(0, MAX_DOCUMENT_QUOTE_CHARS) : text
}

/** Effective chat model: the explicit choice, then the configured default. */
function resolveChatModel(
  models: readonly string[],
  preferred: string | null,
  fallback: string | null,
): string | null {
  if (preferred && models.includes(preferred)) return preferred
  if (fallback && models.includes(fallback)) return fallback
  return models[0] ?? null
}

/** Older API builds omit the allowlist; absent or malformed means no choice. */
function normalizeChatModels(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const models: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const model = item.trim()
    if (!model || models.includes(model)) continue
    models.push(model)
  }
  return models
}

const EMPTY_SERVICE: AiServiceState = {
  available: false,
  imageAvailable: false,
  chatModel: null,
  chatModels: [],
  imageModel: null,
  toolsAvailable: false,
  toolModel: null,
  imageEditAvailable: false,
  limits: FALLBACK_LIMITS,
  checked: false,
  loading: false,
  error: '',
}

function trimmedHistory(messages: AiMessage[], limits = FALLBACK_LIMITS): AiRequestMessage[] {
  const selected: AiRequestMessage[] = []
  let total = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    if (selected.length >= limits.messages) break
    const remaining = limits.totalChars - total
    if (remaining <= 0) break
    const limit = Math.min(limits.messageChars, remaining)
    // An assistant turn that produced a writing draft re-enters the
    // conversation as that draft, so a follow-up turn sees the edited text
    // rather than the reply it was extracted from. The limits above are
    // unchanged, and the stored transcript keeps the original content.
    const content = ((message.role === 'assistant' && message.writingDraft)
      ? writingDraftContext(message.writingDraft, limit)
      : message.content).trim()
    if (!content) continue
    const clipped = content.length > limit ? content.slice(0, limit) : content
    if (!clipped) break
    selected.unshift({ role: message.role, content: clipped })
    total += clipped.length
  }
  return selected
}

/**
 * Follow-up context: reuse the files from the latest turn that uploaded any.
 * Only ids the server can still resolve are sent, and the aggregate ceiling is
 * checked against the stored metadata. A temporary draft passes the larger RAM
 * budget, because nothing there is charged to the durable 16 MiB upload quota.
 */
function recentFileIds(messages: readonly AiMessage[], totalBudget = MAX_ATTACHMENT_TOTAL_BYTES): string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const files = messages[index]?.files
    if (!files?.length) continue
    const ids: string[] = []
    let total = 0
    for (const file of files) {
      if (!file.id || ids.includes(file.id)) continue
      if (!Number.isFinite(file.size) || file.size < 1 || file.size > MAX_ATTACHMENT_BYTES) continue
      if (total + file.size > totalBudget) continue
      ids.push(file.id)
      total += file.size
      if (ids.length >= MAX_ATTACHMENT_FILES) break
    }
    return ids
  }
  return []
}

function fileIdsFor(files: readonly AiFileMetadata[], totalBudget = MAX_ATTACHMENT_TOTAL_BYTES): string[] {
  const ids: string[] = []
  let total = 0
  for (const file of files) {
    if (!file.id || ids.includes(file.id)) continue
    if (!Number.isFinite(file.size) || file.size < 1 || file.size > MAX_ATTACHMENT_BYTES) continue
    if (total + file.size > totalBudget) continue
    ids.push(file.id)
    total += file.size
    if (ids.length >= MAX_ATTACHMENT_FILES) break
  }
  return ids
}

function isRasterFile(file: AiFileMetadata): boolean {
  return isAiRasterMime(file.mimeType)
}

/**
 * The one fresh raster an automatic turn may nominate as an edit source.
 *
 * Eligibility is deliberately narrow: only `auto` mode, only when the
 * deployment both answers chat and edits images, only when no web search was
 * requested, and only when this turn attached exactly one ready PNG/JPEG/WebP
 * and that same file is the sole id being sent. Inherited follow-up context
 * fails the last test because its ids never come from this turn's selection, so
 * a carry-over can never turn a question into an edit.
 */
function autoEditFileIdFor(
  mode: AiMode,
  files: readonly AiFileMetadata[],
  fileIds: readonly string[] | undefined,
  webSearch: boolean,
  service: { available: boolean; imageEditAvailable: boolean },
): string | undefined {
  if (mode !== 'auto' || webSearch) return undefined
  if (!service.available || !service.imageEditAvailable) return undefined
  if (files.length !== 1 || fileIds?.length !== 1) return undefined
  const file = files[0]
  if (!file || !isRasterFile(file) || file.id !== fileIds[0]) return undefined
  return file.id
}

/**
 * Turns the ids a temporary turn selected into inline payloads from RAM.
 *
 * Resolution failure is never silent. Each id either resolves to a staged body
 * or is reported by name in the returned error, so the caller can surface a
 * visible failure instead of sending a turn whose attachments vanished. The
 * budget is checked again here: the store's 32 MiB map ceiling and this request
 * ceiling are different limits, and this is the last point before bytes leave
 * the tab. Size comes from the staged metadata, not from re-deriving it.
 */
function resolveTemporaryFiles(
  store: TemporaryFileStore,
  ids: readonly string[],
): { files: AiTemporaryFileUpload[] } | { error: string } {
  const files: AiTemporaryFileUpload[] = []
  let total = 0
  for (const id of ids) {
    const upload = store.upload(id)
    const meta = store.metadata(id)
    if (!upload || !meta || !Number.isFinite(meta.size) || meta.size < 1) {
      return { error: missingTemporaryFileMessage(store, id) }
    }
    total += meta.size
    files.push(upload)
  }
  if (!files.length) return { error: '没有可发送的临时附件，请重新上传后再试。' }
  if (total > MAX_ATTACHMENT_TOTAL_BYTES) {
    return { error: '本次请求的临时附件总量超过 16 MiB 上限，请先移除部分附件后再试。' }
  }
  return { files }
}

/** Names the attachment an id no longer resolves to, so the error is actionable. */
function missingTemporaryFileMessage(store: TemporaryFileStore, id: string): string {
  const name = store.metadata(id)?.name
  return '附件“' + (name ?? '已移除的附件') + '”已不在临时对话中，无法发送。请重新上传后再试。'
}

/**
 * Bounded text-only recap for a voice call: the last few settled turns, with
 * every attachment and image left behind. An error or streaming turn would
 * quote a half-finished answer, so only complete/stopped ones qualify.
 */
function voiceHistory(messages: readonly AiMessage[], limits = FALLBACK_LIMITS): AiVoiceTranscriptEntry[] {
  const maxChars = Math.min(MAX_VOICE_HISTORY_CHARS, limits.messageChars)
  const usable = messages.filter((message) => message.content.trim()
    && message.kind !== 'image'
    && (message.role === 'user' || message.status === 'complete' || message.status === 'stopped'))
  const selected: AiVoiceTranscriptEntry[] = []
  let total = 0
  for (let index = usable.length - 1; index >= 0; index -= 1) {
    const message = usable[index]
    if (!message) continue
    const remaining = Math.min(maxChars, limits.totalChars - total)
    if (remaining <= 0 || selected.length >= MAX_VOICE_HISTORY_ENTRIES) break
    const content = message.content.trim().slice(0, remaining)
    if (!content) continue
    selected.unshift({ role: message.role, text: content })
    total += content.length
  }
  return selected
}

/** Transcript entries become plain messages; blank or over-long ones are dropped. */
function voiceMessages(transcript: readonly AiVoiceTranscriptEntry[], maxChars: number): AiMessage[] {
  const messages: AiMessage[] = []
  for (const entry of transcript) {
    if (!entry || (entry.role !== 'user' && entry.role !== 'assistant')) continue
    const content = typeof entry.text === 'string' ? entry.text.trim().slice(0, maxChars) : ''
    if (!content) continue
    messages.push(entry.role === 'user'
      ? { id: newAiId(), role: 'user', content }
      : { id: newAiId(), role: 'assistant', content, kind: 'text', status: 'complete', resolvedMode: 'chat' })
  }
  return messages
}

/** History requires a title and a positive span; drop anything it would reject. */
function storableSources(sources: readonly AiWebSource[]): AiWebSource[] {
  return normalizeSources(sources)
    .filter((source) => source.endIndex > source.startIndex)
    .map((source) => ({
      ...source,
      title: source.title || sourceHostname(source.url) || source.url,
    }))
}

/**
 * One message a branch may carry out of a chat the caller does not own.
 *
 * A shared chat's generated images and uploaded attachments name rows its
 * author owns, and a create re-checks every one of those references against the
 * caller. Both are therefore removed here; prose, citations, and a stored
 * writing draft survive exactly as they are. A turn that carried nothing but
 * the protected reference — including the caption that stands in for a
 * generated picture — has nothing left to branch, so null is returned for it.
 */
function branchableSharedMessage(message: AiMessage): AiMessage | null {
  if (!message.files?.length && !message.image) {
    const branchable = { ...message }
    delete branchable.searchKind
    return branchable
  }
  const branchable: AiMessage = { ...message }
  delete branchable.files
  delete branchable.image
  delete branchable.imagePrompt
  delete branchable.imageSize
  // The protected picture is gone, so its generation/edit provenance must not
  // outlive it either.
  delete branchable.imageAction
  delete branchable.imageEditReplay
  delete branchable.searchKind
  // With the picture gone the turn is prose again: it must not keep a kind or a
  // resolved mode that still claims this branch answered with an image.
  if (branchable.kind === 'image') branchable.kind = 'text'
  if (branchable.resolvedMode === 'image') branchable.resolvedMode = 'chat'
  const prose = branchable.content.trim()
  const carriedOnlyCaption = !prose || (!!message.image && prose === GENERATED_IMAGE_CAPTION)
  if (carriedOnlyCaption && !branchable.sources?.length && !branchable.writingDraft) return null
  return branchable
}

/** The branchable prefix of a shared chat, in order, without protected turns. */
function sharedBranchMessages(prefix: readonly AiMessage[]): AiMessage[] {
  const kept: AiMessage[] = []
  for (const message of prefix) {
    const branchable = branchableSharedMessage(message)
    if (branchable) kept.push(branchable)
  }
  return kept
}

const FRIENDLY_ERRORS: Record<string, string> = {
  AI_UNAVAILABLE: 'AI 助手尚未配置，请联系管理员。',
  AI_IMAGE_UNAVAILABLE: '当前部署没有启用插图生成，请改用对话模式。',
  AI_IMAGE_EDIT_UNAVAILABLE: '当前部署没有启用图片编辑，请改用生成插图或对话模式。',
  AI_TOOLS_UNAVAILABLE: '当前部署没有启用联网搜索或文件分析。',
  AI_IMAGE_MISSING: '图片地址不可用，请重新生成。',
  AI_FILE_DOWNLOAD_FAILED: '附件下载失败，请稍后重试。',
  FILE_NOT_FOUND: '附件已不可用。',
  ASSET_NOT_FOUND: '这张图片已不可用。',
  AI_RATE_LIMITED: 'AI 服务请求过于频繁，请稍后再试。',
  AI_UPSTREAM_AUTH: 'AI 服务凭据无效，请联系管理员检查配置。',
  AI_TIMEOUT: 'AI 服务响应超时，请稍后重试。',
  AI_TRUNCATED: 'AI 输出不完整，请重试。',
  AI_INVALID_RESPONSE: 'AI 服务返回了无法识别的内容，请重试。',
  AI_OUTPUT_TOO_LARGE: 'AI 输出过长，已停止生成。',
  AI_NETWORK: '无法连接 AI 服务，请检查网络后重试。',
  RATE_LIMITED: '请求过于频繁，请稍后再试。',
  UNAUTHENTICATED: '登录状态已过期，请重新登录。',
}

function errorMessage(error: unknown): string {
  if (error instanceof AiClientError) {
    const friendly = FRIENDLY_ERRORS[error.code]
    const suffix = error.retryAfter ? '（约 ' + error.retryAfter + ' 秒后可重试）' : ''
    return (friendly || error.message) + suffix
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return '已停止生成。'
  return 'AI 服务暂时不可用，请稍后重试。'
}

function requestErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/**
 * The pin value one cached row should keep when a summary arrives.
 *
 * A write that was already in flight when a pin landed echoes the state it read
 * before it, so its value is not trustworthy for the pin column. The freshest
 * known value therefore wins in this order: a pin this tab already confirmed
 * (`override`, where a present null is a confirmed unpin), then a non-null value
 * the summary itself carries, then whatever the displayed row already knew.
 * A summary that merely omits the field is never read as "unpinned".
 */
function resolvePinnedAt(
  summary: AiChatSummary,
  existing: AiChatSummary | undefined,
  override: string | null | undefined,
): string | null {
  if (override !== undefined) return override
  const echoed = typeof summary.pinnedAt === 'string' && summary.pinnedAt ? summary.pinnedAt : null
  if (echoed) return echoed
  return existing?.pinnedAt ?? null
}

/** A project id, or null. Absent, malformed, and empty all mean "no project". */
function projectIdOf(value: string | null | undefined): string | null {
  return typeof value === 'string' && value ? value : null
}

/**
 * Exact scope match. The server reports an unassigned chat as null, so the
 * null scope is the unassigned list, never a wildcard over every project.
 */
function projectInScope(chatProjectId: string | null, scope: string | null): boolean {
  return chatProjectId === scope
}

/**
 * A write echo as a cached summary without losing its project.
 *
 * A create/update reply from an older server may omit `projectId`; silence is
 * never read as "detached", because the fallback is the scope the write was
 * issued from. A move this tab confirmed always wins later in `upsertSummary`.
 */
function summaryForWrite(chat: AiChat, fallbackProjectId: string | null): AiChatSummary {
  return {
    ...chatSummary(chat),
    projectId: chat.projectId === undefined ? fallbackProjectId : projectIdOf(chat.projectId),
  }
}

function imageFromEvent(event: Extract<AiStreamEvent, { type: 'image' }>): AiImage {
  const assetId = event.image.assetId || event.assetId
  if (event.image.base64) {
    return {
      dataUrl: 'data:' + (event.image.mimeType || 'image/png') + ';base64,' + event.image.base64,
      assetId,
      mimeType: event.image.mimeType || 'image/png',
    }
  }
  return { url: event.image.url, assetId, mimeType: event.image.mimeType }
}

export type AiSendOptions = {
  /** Request the writing response presentation for this explicit chat turn. */
  writingMode?: boolean
  /** Continue from the inline snapshot currently selected in this conversation. */
  fromVersionId?: string
  webSearch?: boolean
  /**
   * One bounded excerpt the user selected from a document, as evidence for this
   * fresh explicit chat turn only.
   *
   * A non-chat mode ignores it, no message stores it, and the transcript, title,
   * and saved chat never echo it. Surrounding whitespace is trimmed; a blank
   * selection simply rides no request.
   */
  documentQuote?: string
  /** Selected assistant answer excerpt; forces this turn to explicit chat. */
  replyQuote?: AiReplyQuote
  /** Workspace document references for this explicit chat turn only. */
  documentIds?: string[]
  /** Newly selected files for this turn only; never inherited silently. */
  files?: AiFileMetadata[]
  /** A previously generated image explicitly chosen for editing. */
  imageEditAssetId?: string
  /**
   * Bare PNG base64 mask painted over this turn's single edit source: the
   * chosen historical asset, or one raster file upload. It rides on the request
   * options, so it is never stored in a message and a retry reuses the same
   * options instead of keeping extra mask state.
   */
  imageEditMask?: string
  /** Pixel dimensions for an explicit image turn; ignored by every other mode. */
  imageSize?: AiImageSize
  /**
   * UI-only acknowledgement: called once after this turn's messages are queued
   * and its request has started, before the provider answers. It is read from
   * the caller's options and never copied onto the request, so it is never
   * serialized and a retry cannot replay it.
   */
  onAccepted?: () => void
  /**
   * UI-only: leave the composer's mode alone after this explicit turn. A picker
   * that sends an image edit must not flip a chat/auto composer to image mode.
   * Like `onAccepted` it never rides on the request.
   */
  keepComposerMode?: boolean
}

/**
 * The exact draft a temporary-chat import attempt was built from.
 *
 * Retrying the same failed import may reuse its idempotency id, but only while
 * nothing changed. The source arrays are compared by reference, and the title,
 * mode, study mode, session, and save epoch by value: any edit, regenerate,
 * version restore, reload, account change, or reset replaces at least one of
 * them. A same-length text edit or a repaint that keeps the ids therefore mints
 * a new id instead of colliding with the earlier request.
 */
type TemporaryImportAttempt = {
  id: string
  sessionKey: string
  saveEpoch: number
  messages: AiMessage[]
  versions: AiChatVersion[]
  title: string
  mode: AiMode
  studyMode: boolean
}

/**
 * One explicit voice call bound to the conversation it was opened from.
 * Nothing is sent upstream on open, and `commit` applies at most once.
 */
export type AiVoiceConversation = {
  /** Recent text-only turns, oldest first; no image or attachment bytes. */
  history: AiVoiceTranscriptEntry[]
  /** Append the finished call here; false when this conversation moved on. */
  commit: (transcript: readonly AiVoiceTranscriptEntry[]) => boolean
}

/**
 * The newest streamed preview frame of the picture now being generated.
 *
 * It is a data URL plus the slot it arrived in. Purely presentational: it is
 * never written into an `AiMessage`, never persisted with a chat, and never
 * carried by a retry.
 */
export type AiImagePreview = { dataUrl: string; index: number }

export type AiAssistantController = {
  messages: AiMessage[]
  /** Current messages, or the snapshot being browsed without an upstream call. */
  displayMessages: AiMessage[]
  mode: AiMode
  setMode: (mode: AiMode) => void
  /**
   * Whether this conversation answers in study mode.
   *
   * Belongs to the conversation, not to the composer: switching chat, starting
   * a fresh draft, or signing out resets it, and it never touches `mode`.
   */
  studyMode: boolean
  /** Flip study mode; refused while a turn or a load is in flight. */
  setStudyMode: (next: boolean) => void
  /** Effective chat model, always a member of the current status allowlist. */
  chatModel: string | null
  setChatModel: (model: string) => void
  service: AiServiceState
  busy: boolean
  phase: AiPhase
  imageGenerating: boolean
  /**
   * The latest in-flight preview frame, or null.
   *
   * Cleared whenever the turn starts, finishes, fails, is stopped, or the
   * conversation is reset or replaced, so it can never outlive its request.
   */
  imagePreview: AiImagePreview | null
  /** Ephemeral message ids confirmed as having updated automatic memory. */
  memoryUpdateMessageIds: string[]
  /** Ephemeral automatic-memory update details keyed by assistant message id. */
  memoryUpdates: Record<string, AiMemoryUpdateNotice>
  canRetry: boolean
  send: (text: string, mode?: AiMode, options?: AiSendOptions) => Promise<boolean>
  stop: () => void
  retry: () => Promise<void>
  refreshStatus: () => Promise<void>

  /** Open a voice call bound to this conversation; null cancels the request. */
  openVoiceConversation: () => AiVoiceConversation | null

  /* history list */
  chats: AiChatSummary[]
  chatsLoading: boolean
  chatsError: string
  historyArchived: boolean
  setHistoryArchived: (archived: boolean) => void
  refreshChats: () => Promise<void>

  /* projects */
  /** Every project the caller owns, independent of the current history scope. */
  projects: AiProject[]
  /** Pinned, accessible, nonarchived chats across every project. */
  pinnedChats: AiChatSummary[]
  /**
   * The active draft's project and the history list's scope; null is the
   * unassigned list. A temporary draft always detaches to null.
   */
  projectId: string | null
  projectsLoading: boolean
  projectsError: string
  /** Refresh the account-wide pinned chat list, for assistant reopen. */
  refreshPinnedChats: () => Promise<void>
  /**
   * Switch the draft and list to one project (or null for unassigned chats). An
   * existing draft is flushed and the conversation is replaced by `newChat`.
   */
  selectProject: (id: string | null) => Promise<boolean>
  /** Create a project, or update one when `id` is supplied. */
  saveProject: (input: AiProjectInput, id?: string) => Promise<AiProject | null>
  /** Delete a project after the caller confirmed it; active data is protected. */
  deleteProject: (id: string) => Promise<boolean>
  /** Move one chat; an active chat keeps its transcript and follows the scope. */
  moveChatToProject: (chatId: string, projectId: string | null) => Promise<boolean>
  refreshProjects: () => Promise<void>
  /** Pin or unpin one project. */
  pinProject: (id: string, pinned: boolean) => Promise<boolean>
  /** Open a saved chat; true once it is the active, loaded conversation. */
  selectChat: (id: string) => Promise<boolean>
  newChat: () => Promise<boolean>

  /* active chat */
  /** Unsent text in the composer, kept locally for owned chats and new drafts. */
  composerDraft: string
  setComposerDraft: (value: string | ((current: string) => string)) => void
  hasComposerDraft: (chatId: string) => boolean
  activeChatId: string | null
  chatTitle: string
  chatArchived: boolean
  chatVersion: number
  chatLoading: boolean
  /**
   * Whether the caller owns the active chat.
   *
   * A chat shared with the caller stays readable but is read-only: every entry
   * point that would mutate its transcript refuses it. Derived from the loaded
   * detail's `owned` flag, where an older server that omits it is read as
   * ownership; a fresh draft is always owned.
   */
  activeChatOwned: boolean
  /** The active chat's author when it is shared with the caller, otherwise undefined. */
  activeChatOwnerName?: string

  /* temporary (in-memory only) conversation */
  temporary: boolean
  temporaryPersonalized: boolean
  startTemporaryChat: () => Promise<boolean>
  setTemporaryPersonalized: (value: boolean) => void
  discardTemporaryChat: () => boolean
  saveTemporaryChat: () => Promise<boolean>

  /* versions */
  versions: AiChatVersion[]
  viewingVersionId: string | null
  viewingVersion: AiChatVersion | null
  versionIndex: number
  versionCount: number
  viewVersion: (id: string | null) => void
  stepVersion: (direction: -1 | 1) => void
  restoreViewedVersion: () => Promise<boolean>

  /* persistence */
  saveState: AiChatSaveState
  saveError: string
  retrySave: () => void
  saveAsCopy: () => Promise<void>
  reloadActiveChat: () => Promise<void>
  renameChat: (id: string, title: string) => Promise<boolean>
  archiveChat: (id: string, archived: boolean) => Promise<boolean>
  /**
   * Pin or unpin one chat; false while another pin is pending, when the write
   * fails, or when the session changed underneath it.
   */
  pinChat: (id: string, pinned: boolean) => Promise<boolean>
  /** The chat whose pin write is in flight, so its row can show a busy state. */
  pinningChatId: string | null
  deleteChat: (id: string) => Promise<boolean>

  /* message actions */
  editAndReanswer: (messageId: string, text: string) => Promise<boolean>
  regenerate: (messageId: string) => Promise<boolean>
  branchChat: (messageId: string) => Promise<boolean>
  /**
   * Replace the writing draft attached to one settled assistant turn and
   * persist it. False leaves the conversation untouched.
   */
  updateWritingDraft: (id: string, draft: AiWritingDraft) => boolean

  /* images */
  loadImageAsset: (image: AiImage, signal: AbortSignal) => Promise<Blob>
  downloadImage: (image: AiImage, prompt: string) => Promise<'downloaded' | 'opened'>

  /* private inputs */
  uploadFile: (name: string, base64: string, signal?: AbortSignal) => Promise<AiFileMetadata>
  loadFile: (file: AiFileMetadata, signal?: AbortSignal) => Promise<Blob>
  downloadFile: (file: AiFileMetadata) => Promise<void>
  /** Drop one staged temporary attachment; true when it was actually removed. */
  discardStagedFile: (id: string) => void
}

/**
 * Owns the assistant conversation and its saved history.
 *
 * The hook lives in the app shell, not in the dialog, so closing the modal only
 * unmounts the presentation: messages, streamed text, mode, and a generated
 * image survive a close/reopen. A token or user change resets everything and
 * invalidates in-flight writes. Persistence is a single serial queue; only a
 * sent user turn and a completed/stopped answer schedule a write, never a token
 * delta. The last open chat id (never content, images, or tokens) is remembered
 * so a refresh reloads the conversation from the API.
 */
export function useAiAssistant({
  token,
  userId,
  defaultMode = 'auto',
  defaultModel = '',
}: {
  token: string
  userId: string | null
  /** Mode a freshly cleared conversation starts in; never a live override. */
  defaultMode?: AiMode
  /** Model a freshly cleared conversation prefers; '' keeps the deployment's own. */
  defaultModel?: string
}): AiAssistantController {
  // The current preference pair, read by the paths that open a fresh
  // conversation and by the pristine-draft adoption below. A ref keeps a changed
  // preference out of every dependency list: it is picked up by the next clear,
  // session reset, or untouched draft, never by re-running the boot effect,
  // reloading the active chat, replacing a draft, or aborting a turn. Blank means
  // "no preference", so the deployment's model stays in play.
  const defaultsRef = useRef<{ mode: AiMode; model: string }>({
    mode: defaultMode,
    model: defaultModel.trim(),
  })

  const [messages, setMessages] = useState<AiMessage[]>([])
  // The one RAM staging area for a temporary draft's attachments. Created once
  // per mount, cleared on every reset path below, never persisted.
  const [temporaryFileStore] = useState(() => new TemporaryFileStore())
  const composerDraftStore = useMemo(
    () => new AiComposerDraftStore(safeComposerDraftStorage(), userId ?? ''),
    [token, userId],
  )
  const [, refreshComposerDraft] = useState(0)
  const composerSessionRef = useRef(token + '\u0000' + (userId ?? ''))
  const composerTemporaryEpochRef = useRef(0)
  const [temporaryComposerDraft, setTemporaryComposerDraft] = useState('')
  const editMasksRef = useRef(new Map<string, string>())
  const [mode, setModeState] = useState<AiMode>('auto')
  const [studyMode, setStudyModeState] = useState(false)
  const [chatModelChoice, setChatModelChoiceState] = useState<string | null>(null)
  const [service, setService] = useState<AiServiceState>(EMPTY_SERVICE)
  const [busy, setBusy] = useState(false)
  const [phase, setPhase] = useState<AiPhase>('idle')
  const [imageGenerating, setImageGenerating] = useState(false)
  // The newest streamed preview frame. Separate from `messages` on purpose: a
  // preview is a transient picture, not a turn, so nothing here can reach the
  // transcript, a saved chat, a version snapshot, or a retry.
  const [imagePreview, setImagePreview] = useState<AiImagePreview | null>(null)
  const [memoryUpdateMessageIds, setMemoryUpdateMessageIds] = useState<string[]>([])
  const [memoryUpdates, setMemoryUpdates] = useState<Record<string, AiMemoryUpdateNotice>>({})
  const [canRetry, setCanRetry] = useState(false)

  const [chats, setChats] = useState<AiChatSummary[]>([])
  const [chatsLoading, setChatsLoading] = useState(false)
  const [chatsError, setChatsError] = useState('')
  const [projects, setProjects] = useState<AiProject[]>([])
  const [pinnedChats, setPinnedChats] = useState<AiChatSummary[]>([])
  const [projectId, setProjectIdState] = useState<string | null>(null)
  const [projectsLoading, setProjectsLoading] = useState(false)
  const [projectsError, setProjectsError] = useState('')
  const [temporary, setTemporaryState] = useState(false)
  const [temporaryPersonalized, setTemporaryPersonalizedState] = useState(false)
  const [historyArchived, setHistoryArchivedState] = useState(false)
  const [activeChatId, setActiveChatIdState] = useState<string | null>(null)
  const [chatTitle, setChatTitleState] = useState('')
  const [chatArchived, setChatArchivedState] = useState(false)
  const [chatVersion, setChatVersionState] = useState(0)
  const [chatLoading, setChatLoading] = useState(false)
  // Ownership of the loaded detail. A shared chat is readable but read-only, so
  // the same value feeds both the rendered flag and the synchronous entry gates.
  const [activeChatOwned, setActiveChatOwnedState] = useState(true)
  const [activeChatOwnerName, setActiveChatOwnerNameState] = useState<string | undefined>(undefined)
  const [versions, setVersionsState] = useState<AiChatVersion[]>([])
  const [viewingVersionId, setViewingVersionId] = useState<string | null>(null)

  const composerProjectId = activeChatId ? null : projectId
  const composerScope: AiComposerDraftScope = { chatId: activeChatId, projectId: composerProjectId }
  const composerCanUse = Boolean(token && userId && (!activeChatId || activeChatOwned))
  const composerTemporaryEpoch = composerTemporaryEpochRef.current
  const composerSession = token + '\u0000' + (userId ?? '')
  composerSessionRef.current = composerSession
  const setComposerDraft = useCallback((value: string | ((current: string) => string)) => {
    if (composerSessionRef.current !== composerSession || sessionKeyRef.current !== composerSession || !composerCanUse) return
    if (chatIdRef.current !== activeChatId || (!activeChatId && projectIdRef.current !== composerProjectId)) return
    if (temporaryRef.current !== temporary || composerTemporaryEpochRef.current !== composerTemporaryEpoch) return
    if (temporary) {
      setTemporaryComposerDraft(value)
      return
    }
    const scope = { chatId: activeChatId, projectId: composerProjectId }
    const current = composerDraftStore.read(scope)
    const next = typeof value === 'function' ? value(current) : value
    if (next === current) return
    composerDraftStore.write(scope, next)
    refreshComposerDraft((revision) => revision + 1)
  }, [activeChatId, composerCanUse, composerDraftStore, composerProjectId, composerSession, composerTemporaryEpoch, temporary])
  const hasComposerDraft = useCallback((chatId: string) => {
    if (!chatId || !userId || composerSessionRef.current !== composerSession) return false
    return Boolean(composerDraftStore.read({ chatId, projectId: null }).trim())
  }, [composerDraftStore, composerSession, userId])
  const viewingVersionIdRef = useRef<string | null>(null)
  const [saveState, setSaveState] = useState<AiChatSaveState>('idle')
  const [saveError, setSaveError] = useState('')
  // The one chat whose pin write is in flight. A single pending pin at a time
  // keeps the list from racing itself; the ref carries the session it belongs
  // to so a reply that outlives a sign-out or account switch is dropped.
  const [pinningChatId, setPinningChatId] = useState<string | null>(null)
  const pinPendingRef = useRef<{ id: string; sessionKey: string } | null>(null)
  // The freshest pin value this tab has confirmed per chat, so a stale save or
  // rename echo cannot un-pin a row the user just pinned.
  const pinnedAtOverridesRef = useRef(new Map<string, string | null>())
  const saveStateRef = useRef<AiChatSaveState>('idle')
  const saveEpochRef = useRef(0)
  // Held only while an explicit temporary-chat save is in flight, so a second
  // save, a discard, or a chat switch cannot race the created history record.
  const savingTemporaryRef = useRef(false)
  // Idempotency key for the explicit temporary conversion. It survives a failed
  // attempt so a retry of the same unchanged draft reuses it, and is dropped as
  // soon as the draft or the session changes.
  const temporaryImportRef = useRef<TemporaryImportAttempt | null>(null)

  const messagesRef = useRef<AiMessage[]>([])
  const busyRef = useRef(false)
  const controllerRef = useRef<AbortController | null>(null)
  const requestIdRef = useRef(0)
  const retryRef = useRef<{ mode: AiMode; messages: AiRequestMessage[]; options: AiRequestOptions } | null>(null)
  // The slot the current preview belongs to. Null means no frame has been shown
  // for this request yet, so index 0 is still acceptable; afterwards only a
  // strictly larger slot advances, which drops duplicates and late frames.
  const previewIndexRef = useRef<number | null>(null)
  const stopRequestedRef = useRef(false)
  const statusRequestIdRef = useRef(0)
  const sessionKeyRef = useRef(token + '\u0000' + (userId ?? ''))
  const tokenRef = useRef(token)
  const userIdRef = useRef(userId)
  const modeRef = useRef<AiMode>('auto')
  const studyModeRef = useRef(false)
  const chatModelChoiceRef = useRef<string | null>(null)
  const chatIdRef = useRef<string | null>(null)
  const chatVersionRef = useRef(0)
  const chatTitleRef = useRef('')
  const chatArchivedRef = useRef(false)
  // Whether the open detail belongs to the caller. True until a detail says
  // otherwise: a fresh draft and every chat an older server returned are owned.
  const activeChatOwnedRef = useRef(true)
  const versionsRef = useRef<AiChatVersion[]>([])
  const historyArchivedRef = useRef(false)
  const temporaryRef = useRef(false)
  const temporaryPersonalizedRef = useRef(false)
  const chatsRequestIdRef = useRef(0)
  const projectIdRef = useRef<string | null>(null)
  const projectsRequestIdRef = useRef(0)
  const pinnedChatsRequestIdRef = useRef(0)
  // The freshest project this tab knows for a chat, so a save/rename echo that
  // was already in flight when the chat moved cannot reinsert it into the old
  // scope. A full list refresh overwrites this memory with the server's answer.
  const projectOverridesRef = useRef(new Map<string, string | null>())
  // One project mutation at a time; carries its session so a reply from a
  // previous account can never clear the next account's pending marker.
  const projectPendingRef = useRef<{ sessionKey: string } | null>(null)
  const chatLoadIdRef = useRef(0)
  const bootIdRef = useRef(0)
  const saveQueueRef = useRef<AiSaveQueue | null>(null)
  if (!saveQueueRef.current) saveQueueRef.current = new AiSaveQueue()

  const replaceMessages = useCallback((next: AiMessage[]) => {
    messagesRef.current = next
    setMessages(next)
  }, [])

  const patchMessage = useCallback((id: string, patch: (message: AiMessage) => AiMessage) => {
    const next = messagesRef.current.map((message) => message.id === id ? patch(message) : message)
    messagesRef.current = next
    setMessages(next)
  }, [])

  /**
   * Drop the streamed preview frame and its slot bookkeeping.
   *
   * Preview state only ever describes the request that is running, so every
   * terminal path and every conversation reset calls this. Clearing the slot
   * too lets the next request accept index 0 again.
   */
  const clearImagePreview = useCallback(() => {
    previewIndexRef.current = null
    setImagePreview(null)
  }, [])

  const writeMode = useCallback((next: AiMode) => {
    modeRef.current = next
    setModeState(next)
  }, [])

  // Adopt a changed preference into a pristine draft: signed in, no open chat,
  // no transcript, no request in flight, and not temporary. Only an untouched
  // selection is replaced — the active mode and model must still equal the
  // previous defaults — so a manual override and every persisted chat survive
  // untouched. Composer text and staged attachments live outside this pair.
  useEffect(() => {
    const previous = defaultsRef.current
    const next = { mode: defaultMode, model: defaultModel.trim() }
    defaultsRef.current = next
    if (!userId) return
    if (chatIdRef.current || messagesRef.current.length || busyRef.current || temporaryRef.current) return
    if (modeRef.current !== previous.mode) return
    if ((chatModelChoiceRef.current ?? '') !== previous.model) return
    writeMode(next.mode)
    const preferredModel = next.model || null
    chatModelChoiceRef.current = preferredModel
    setChatModelChoiceState(preferredModel)
  }, [defaultMode, defaultModel, userId, writeMode])

  const writeStudyMode = useCallback((next: boolean) => {
    studyModeRef.current = next
    setStudyModeState(next)
  }, [])

  const writeChatId = useCallback((next: string | null) => {
    chatIdRef.current = next
    setActiveChatIdState(next)
  }, [])

  /**
   * Move the draft and the history list to one project scope.
   *
   * A list response aimed at the previous scope is already invalid, so its
   * request id is bumped and the stale rows are dropped before any new fetch.
   * Nothing here touches the transcript: callers decide whether a transition
   * also replaces the conversation.
   */
  const writeProjectId = useCallback((next: string | null) => {
    const value = next || null
    const changed = projectIdRef.current !== value
    projectIdRef.current = value
    setProjectIdState(value)
    if (!changed) return
    chatsRequestIdRef.current += 1
    setChats([])
    setChatsLoading(false)
    setChatsError('')
  }, [])

  const writeVersion = useCallback((next: number) => {
    chatVersionRef.current = next
    setChatVersionState(next)
  }, [])

  const writeTitle = useCallback((next: string) => {
    chatTitleRef.current = next
    setChatTitleState(next)
  }, [])

  const writeArchived = useCallback((next: boolean) => {
    chatArchivedRef.current = next
    setChatArchivedState(next)
  }, [])

  /**
   * The one write for the loaded detail's ownership.
   *
   * The state carries the rendered flag while the ref makes every gate
   * synchronous, so a save queued in the same tick as a load cannot slip
   * through. A fresh draft, a cleared conversation, and a sign-out all write
   * "owned" here; only an applied detail may write anything else.
   */
  const writeOwnership = useCallback((owned: boolean, ownerName?: string) => {
    activeChatOwnedRef.current = owned
    setActiveChatOwnedState(owned)
    setActiveChatOwnerNameState(ownerName)
  }, [])

  const writeVersions = useCallback((next: AiChatVersion[]) => {
    versionsRef.current = next
    setVersionsState(next)
    if (viewingVersionIdRef.current && !next.some((version) => version.id === viewingVersionIdRef.current)) {
      viewingVersionIdRef.current = null
      setViewingVersionId(null)
    }
  }, [])

  const writeViewingVersion = useCallback((id: string | null) => {
    viewingVersionIdRef.current = id
    setViewingVersionId(id)
  }, [])

  const setTemporary = useCallback((next: boolean) => {
    if (temporaryRef.current !== next) {
      composerTemporaryEpochRef.current += 1
      setTemporaryComposerDraft('')
    }
    temporaryRef.current = next
    setTemporaryState(next)
  }, [])

  const refreshStatus = useCallback(async () => {
    if (!token || !userId) return
    const sessionKey = token + '\u0000' + userId
    if (sessionKeyRef.current !== sessionKey) return
    const requestId = statusRequestIdRef.current + 1
    statusRequestIdRef.current = requestId
    setService((current) => ({ ...current, loading: true, error: '' }))
    try {
      const status = await api.aiStatus(token)
      if (statusRequestIdRef.current !== requestId || sessionKeyRef.current !== sessionKey) return
      // Older API builds omit the Responses/image-edit flags; absent means off.
      const chatModels = normalizeChatModels(status.chatModels)
      const configuredModel = typeof status.chatModel === 'string' && status.chatModel.trim()
        ? status.chatModel.trim()
        : null
      const normalized: AiServiceState = {
        ...status,
        chatModels,
        // The default must be selectable; otherwise fall back to the first name.
        chatModel: configuredModel && chatModels.includes(configuredModel) ? configuredModel : chatModels[0] ?? null,
        toolsAvailable: status.toolsAvailable === true,
        toolModel: typeof status.toolModel === 'string' ? status.toolModel : null,
        imageEditAvailable: status.imageEditAvailable === true,
        checked: true,
        loading: false,
        error: '',
      }
      setService(normalized)
    } catch (error) {
      if (statusRequestIdRef.current !== requestId || sessionKeyRef.current !== sessionKey) return
      setService((current) => ({
        ...current,
        available: current.available,
        checked: true,
        loading: false,
        error: (error as Error).message || '无法连接 AI 服务。',
      }))
    }
  }, [token, userId])

  const applyChat = useCallback((chat: AiChat) => {
    saveEpochRef.current += 1
    // A stored chat is now the owner of the conversation: any pending temporary
    // import id belongs to a draft that no longer exists, and its staged
    // attachments are unreachable from this transcript.
    temporaryImportRef.current = null
    temporaryFileStore.clear()
    const normalized = normalizeChat(chat)
    setTemporary(false)
    setTemporaryPersonalizedState(false)
    temporaryPersonalizedRef.current = false
    // A loaded chat owns the scope: the list must follow it into its project,
    // including a boot restore or a gallery deep jump.
    const chatProjectId = normalized.projectId ?? null
    projectOverridesRef.current.set(normalized.id, chatProjectId)
    writeProjectId(chatProjectId)
    writeChatId(normalized.id)
    writeVersion(normalized.version)
    writeTitle(normalized.title)
    writeArchived(normalized.archived)
    writeOwnership(normalized.owned !== false, normalized.ownerName ?? undefined)
    writeMode(normalized.mode)
    // The loaded conversation owns its study mode: silence from an older
    // server reads as off, never as whatever the previous chat had.
    writeStudyMode(normalized.studyMode === true)
    writeVersions(normalized.versions)
    replaceMessages(normalized.messages)
    setMemoryUpdateMessageIds([])
    setMemoryUpdates({})
    writeViewingVersion(null)
    setSaveState('idle')
    setSaveError('')
    setChatsError('')
    rememberLastChatId(userIdRef.current, normalized.id)
  }, [replaceMessages, setTemporary, temporaryFileStore, writeArchived, writeChatId, writeMode, writeOwnership, writeProjectId, writeStudyMode, writeTitle, writeVersion, writeVersions, writeViewingVersion])

  const clearConversation = useCallback(() => {
    saveEpochRef.current += 1
    temporaryImportRef.current = null
    temporaryFileStore.clear()
    requestIdRef.current += 1
    chatLoadIdRef.current += 1
    stopRequestedRef.current = false
    controllerRef.current?.abort()
    controllerRef.current = null
    retryRef.current = null
    busyRef.current = false
    setBusy(false)
    setPhase('idle')
    setImageGenerating(false)
    clearImagePreview()
    setMemoryUpdateMessageIds([])
    setMemoryUpdates({})
    setCanRetry(false)
    setChatLoading(false)
    replaceMessages([])
    writeChatId(null)
    writeVersion(0)
    writeTitle('')
    writeArchived(false)
    // A fresh draft belongs to the caller, whatever the previous chat was.
    writeOwnership(true)
    writeVersions([])
    // A fresh draft starts from the caller's current preferences: the preferred
    // mode, and the preferred model or null so the deployment default applies.
    // The choice is only ever resolved against the allowlist by `chatModel`
    // below, so a preference this deployment no longer serves is never sent.
    writeMode(defaultsRef.current.mode)
    const preferredModel = defaultsRef.current.model || null
    chatModelChoiceRef.current = preferredModel
    setChatModelChoiceState(preferredModel)
    // A fresh draft starts with study mode off: nothing of the replaced
    // conversation's setting may survive a clear, a delete, or a switch.
    writeStudyMode(false)
    writeViewingVersion(null)
    setSaveState('idle')
    setSaveError('')
    setChatsError('')
    setTemporary(false)
    setTemporaryPersonalizedState(false)
    temporaryPersonalizedRef.current = false
    rememberLastChatId(userIdRef.current, null)
  }, [
    clearImagePreview, replaceMessages, setTemporary, temporaryFileStore, writeArchived, writeChatId, writeOwnership,
    writeStudyMode, writeTitle, writeVersion, writeVersions, writeViewingVersion,
  ])

  const setMode = useCallback((next: AiMode) => {
    writeMode(next)
  }, [writeMode])

  const setChatModel = useCallback((model: string) => {
    const next = model.trim()
    if (!next || !service.chatModels.includes(next)) return
    chatModelChoiceRef.current = next
    setChatModelChoiceState(next)
  }, [service.chatModels])

  const chatModel = useMemo(
    () => resolveChatModel(service.chatModels, chatModelChoice, service.chatModel),
    [chatModelChoice, service.chatModel, service.chatModels],
  )

  /**
   * Adopt one authoritative chat list.
   *
   * The response also becomes this tab's memory of each row's pin, so a later
   * write echo cannot resurrect a value the list has already superseded. A
   * legacy response omits `pinnedAt` entirely; silence keeps whatever this tab
   * last confirmed instead of un-pinning every row.
   */
  const adoptChatList = useCallback((list: readonly AiChatSummary[]) => {
    const overrides = pinnedAtOverridesRef.current
    const projectOverrides = projectOverridesRef.current
    const scope = projectIdRef.current
    const rows = list.map((chat) => {
      const pinnedAt = chat.pinnedAt === undefined
        ? overrides.get(chat.id) ?? null
        : (typeof chat.pinnedAt === 'string' && chat.pinnedAt ? chat.pinnedAt : null)
      overrides.set(chat.id, pinnedAt)
      // The list is authoritative; a row that omits the field keeps what this
      // tab last confirmed instead of silently detaching.
      const projectId = chat.projectId === undefined
        ? projectOverrides.get(chat.id) ?? null
        : projectIdOf(chat.projectId)
      projectOverrides.set(chat.id, projectId)
      return {
        ...chat,
        pinnedAt,
        projectId,
      }
    // A response that crossed a scope transition is never adopted, and even a
    // late frame from the current request may not widen the visible scope.
    }).filter((chat) => projectInScope(projectIdOf(chat.projectId), scope))
    setChats(sortChatSummaries(rows))
  }, [])

  const upsertSummary = useCallback((summary: AiChatSummary, fallbackProjectId: string | null = null) => {
    setChats((current) => {
      const existing = current.find((chat) => chat.id === summary.id)
      // A move this tab already confirmed outranks the project metadata of a
      // write that started before it, so a stale echo cannot undo the move.
      const confirmedProjectId = projectOverridesRef.current.get(summary.id)
      const projectId = confirmedProjectId !== undefined
        ? confirmedProjectId
        : summary.projectId === undefined
          ? existing?.projectId ?? fallbackProjectId ?? null
          : projectIdOf(summary.projectId)
      const merged: AiChatSummary = {
        ...summary,
        projectId,
        pinnedAt: resolvePinnedAt(summary, existing, pinnedAtOverridesRef.current.get(summary.id)),
      }
      if (historyArchivedRef.current !== merged.archived) return current.filter((chat) => chat.id !== merged.id)
      // A row written before a move must not reappear in the scope it left.
      if (!projectInScope(projectId, projectIdRef.current)) return current.filter((chat) => chat.id !== merged.id)
      return sortChatSummaries([merged, ...current.filter((chat) => chat.id !== merged.id)])
    })
  }, [])

  const buildSavePayload = useCallback((withProject = true) => {
    const projectIdNow = withProject ? projectIdRef.current : null
    return {
      title: clipTitle(chatTitleRef.current || titleFromMessages(messagesRef.current)),
      mode: modeRef.current,
      // The local value is authoritative: a save echoes it back but the hook
      // never adopts that echo, so a toggle that lands mid-write stays put.
      studyMode: studyModeRef.current,
      messages: messagesForPersistence(messagesRef.current),
      versions: versionsForPersistence(versionsRef.current),
      // Create-only: the update contract is strict and a move has its own
      // endpoint, so an autosave of an existing chat never carries this.
      ...(projectIdNow ? { projectId: projectIdNow } : {}),
    }
  }, [])

  const saveCurrent = useCallback(async (): Promise<boolean> => {
    const tokenNow = tokenRef.current
    const userNow = userIdRef.current
    const sessionKey = sessionKeyRef.current
    const saveEpoch = saveEpochRef.current
    if (!tokenNow || !userNow) return false
    // A temporary draft never writes implicitly; only saveTemporaryChat may.
    if (temporaryRef.current) return false
    // A shared chat is read-only: nothing in this tab may rewrite another
    // author's transcript.
    if (!activeChatOwnedRef.current) return false
    const chatId = chatIdRef.current
    const projectScope = projectIdRef.current
    // An initial save joins the current project; an update never carries a
    // project id because moving a stored chat is its own endpoint.
    const payload = buildSavePayload(!chatId)
    if (!payload.messages.length || !payload.messages.some((message) => message.role === 'user')) {
      setSaveState('idle')
      setSaveError('')
      return true
    }

    const titleAtRequest = payload.title
    const modeAtRequest = payload.mode
    const archivedAtRequest = chatArchivedRef.current
    const versionsAtRequest = versionsRef.current
    setSaveState('saving')
    setSaveError('')
    try {
      const { chat } = chatId
        ? await api.updateAiChat(tokenNow, chatId, {
          ...payload,
          version: chatVersionRef.current,
          archived: archivedAtRequest,
        })
        : await api.createAiChat(tokenNow, payload)

      if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return false
      if (saveEpochRef.current !== saveEpoch) return false
      if (chatId && chatIdRef.current !== chatId) return false

      if (!chatId) {
        composerDraftStore.promote(projectScope, chat.id)
        writeChatId(chat.id)
        rememberLastChatId(userNow, chat.id)
      }
      writeVersion(chat.version)
      // A rename, archive, mode switch, or new version snapshot can land while
      // this request is in flight. Never let the older server echo clobber it;
      // the queued follow-up save will persist the newer local state.
      if (chatTitleRef.current === titleAtRequest) writeTitle(chat.title || titleAtRequest)
      if (chatArchivedRef.current === archivedAtRequest) writeArchived(!!chat.archived)
      if (modeRef.current === modeAtRequest) writeMode(chat.mode)
      if (versionsRef.current === versionsAtRequest) {
        writeVersions(Array.isArray(chat.versions) ? normalizeVersions(chat.versions) : versionsRef.current)
      }
      const summary: AiChatSummary = {
        ...summaryForWrite(chat, projectScope),
        title: clipTitle(chatTitleRef.current || chat.title || titleAtRequest),
        archived: chatArchivedRef.current,
        updatedAt: chat.updatedAt,
        version: chat.version,
        // This save was already in flight when a pin may have landed, so the
        // echo is only a fallback: upsertSummary keeps the confirmed pin.
        pinnedAt: chat.pinnedAt ?? null,
      }
      upsertSummary(summary)
      setSaveState('saved')
      setSaveError('')
      return true
    } catch (error) {
      if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return false
      if (saveEpochRef.current !== saveEpoch) return false
      if (isConflictError(error)) {
        setSaveState('conflict')
        setSaveError('此对话已在其他位置更新，当前内容尚未保存。')
      } else {
        setSaveState('error')
        setSaveError(requestErrorMessage(error, '保存失败，请稍后重试。'))
      }
      return false
    }
  }, [buildSavePayload, composerDraftStore, upsertSummary, writeArchived, writeChatId, writeMode, writeTitle, writeVersion, writeVersions])

  const queueSave = useCallback(() => {
    if (temporaryRef.current) return
    // A shared chat is read-only, so an autosave is never even scheduled for it.
    if (!activeChatOwnedRef.current) return
    void saveQueueRef.current?.schedule(saveCurrent)
  }, [saveCurrent])

  /**
   * Turn this conversation's study mode on or off.
   *
   * Deliberately narrow: it never rewrites the composer's `mode`, so a chat
   * stays a chat and an auto reply still goes through the classifier; study
   * mode only rides on the request of the next ordinary turn. A turn, a load, a
   * version browse, a temporary save, or a read-only shared chat refuses the
   * change outright. Only a stored conversation is queued for a write; a
   * temporary draft stays in memory and its explicit save is the single exit,
   * and an empty draft is a no-op because the save lane skips a transcript with
   * no user turn, so no blank row is ever created.
   */
  const setStudyMode = useCallback((next: boolean) => {
    if (busyRef.current || chatLoading || viewingVersionId) return
    if (savingTemporaryRef.current || !activeChatOwnedRef.current) return
    if (studyModeRef.current === next) return
    writeStudyMode(next)
    if (!temporaryRef.current) queueSave()
  }, [chatLoading, queueSave, viewingVersionId, writeStudyMode])

  /**
   * Replace the writing draft carried by one settled assistant turn.
   *
   * The draft is size-checked before anything is touched, so an oversized or
   * malformed draft is refused without overwriting the draft already stored.
   * Only a complete assistant turn that produced text can carry a draft: a
   * streaming turn would race its own deltas, an error or image turn has no
   * writing to amend, and a browsed version is a read-only snapshot. A
   * temporary draft is patched in memory only, because queueSave is a no-op
   * there and its explicit save path stays the single durable exit.
   */
  const updateWritingDraft = useCallback((id: string, draft: AiWritingDraft): boolean => {
    if (!id || viewingVersionId || chatLoading || savingTemporaryRef.current) return false
    if (!activeChatOwnedRef.current) return false
    if (!draft || typeof draft.title !== 'string' || !draft.content) return false
    let serialized = ''
    try {
      serialized = JSON.stringify(draft.content)
    } catch {
      return false
    }
    if (!serialized || serialized.length > MAX_WRITING_DRAFT_CHARS) return false
    if (draft.title.length > MAX_WRITING_DRAFT_TITLE) return false
    const current = messagesRef.current.find((message) => message.id === id)
    if (!current || current.role !== 'assistant' || current.kind === 'image') return false
    if (current.status === 'streaming' || current.status === 'error') return false
    patchMessage(id, (message) => ({ ...message, writingDraft: draft }))
    queueSave()
    return true
  }, [chatLoading, patchMessage, queueSave, viewingVersionId])

  const flushSaves = useCallback(() => saveQueueRef.current?.flush() ?? Promise.resolve(true), [])

  const refreshChats = useCallback(async () => {
    const tokenNow = tokenRef.current
    if (!tokenNow || !userIdRef.current) return
    const sessionKey = sessionKeyRef.current
    const requestId = chatsRequestIdRef.current + 1
    chatsRequestIdRef.current = requestId
    setChatsLoading(true)
    setChatsError('')
    try {
      const result = await api.aiChats(tokenNow, '', historyArchivedRef.current, projectIdRef.current)
      if (chatsRequestIdRef.current !== requestId || sessionKeyRef.current !== sessionKey) return
      adoptChatList(Array.isArray(result.chats) ? result.chats : [])
    } catch (error) {
      if (chatsRequestIdRef.current !== requestId || sessionKeyRef.current !== sessionKey) return
      setChatsError(requestErrorMessage(error, '无法载入对话记录。'))
    } finally {
      if (chatsRequestIdRef.current === requestId) setChatsLoading(false)
    }
  }, [adoptChatList])

  /** Refresh the account-wide pin list, guarded independently of active scope. */
  const refreshPinnedChats = useCallback(async () => {
    const tokenNow = tokenRef.current
    if (!tokenNow || !userIdRef.current) return
    const sessionKey = sessionKeyRef.current
    const requestId = pinnedChatsRequestIdRef.current + 1
    pinnedChatsRequestIdRef.current = requestId
    try {
      const result = await api.aiPinnedChats(tokenNow)
      if (pinnedChatsRequestIdRef.current !== requestId || sessionKeyRef.current !== sessionKey) return
      setPinnedChats(Array.isArray(result.chats) ? sortChatSummaries(result.chats.map((chat) => ({
        ...chat,
        pinnedAt: typeof chat.pinnedAt === 'string' && chat.pinnedAt ? chat.pinnedAt : null,
        projectId: projectIdOf(chat.projectId),
      })).filter((chat) => !!chat.pinnedAt && !chat.archived)) : [])
    } catch {
      // Keep the last confirmed list when a transient refresh fails.
    }
  }, [])

  /**
   * Reload the caller's project list, never the scoped chat list.
   *
   * A reply is adopted only for the session and request that asked for it, so a
   * project list from a previous account can never overwrite the next one's.
   */
  const refreshProjects = useCallback(async () => {
    const tokenNow = tokenRef.current
    if (!tokenNow || !userIdRef.current) return
    const sessionKey = sessionKeyRef.current
    const requestId = projectsRequestIdRef.current + 1
    projectsRequestIdRef.current = requestId
    setProjectsLoading(true)
    setProjectsError('')
    try {
      const result = await api.aiProjects(tokenNow)
      if (projectsRequestIdRef.current !== requestId || sessionKeyRef.current !== sessionKey) return
      const accessibleProjectIds = new Set(Array.isArray(result.projects) ? result.projects.map((project) => project.id) : [])
      setProjects((current) => Array.isArray(result.projects) ? result.projects.map((project) => {
        const previous = current.find((entry) => entry.id === project.id)
        return project.pinnedAt === undefined ? { ...project, pinnedAt: previous?.pinnedAt ?? null } : project
      }) : [])
      setPinnedChats((current) => current.filter((chat) => !chat.projectId || accessibleProjectIds.has(chat.projectId)))
      await refreshPinnedChats()
    } catch (error) {
      if (projectsRequestIdRef.current !== requestId || sessionKeyRef.current !== sessionKey) return
      setProjectsError(requestErrorMessage(error, '无法载入项目。'))
    } finally {
      if (projectsRequestIdRef.current === requestId) setProjectsLoading(false)
    }
  }, [refreshPinnedChats])

  /**
   * Whether this tab may mutate the chat with this id.
   *
   * The open chat answers from the owner flag of its loaded detail; any other
   * row answers from its cached summary, where an older server's silence still
   * reads as ownership. An id this tab has never listed is left to the server,
   * so the open chat's state never blocks work on an unrelated row.
   */
  const canMutateChat = useCallback((id: string): boolean => {
    if (!id) return false
    if (id === chatIdRef.current) return activeChatOwnedRef.current
    const row = chats.find((chat) => chat.id === id)
    return row ? row.owned !== false : true
  }, [chats])

  // The history list always follows the active scope: boot restore, a gallery
  // jump, and a project switch all move `projectId`. `writeProjectId` already
  // invalidates a response aimed at the previous scope before this runs.
  useEffect(() => {
    if (!token || !userId) return
    void refreshChats()
  }, [projectId, refreshChats, token, userId])

  const setHistoryArchived = useCallback((archived: boolean) => {
    if (historyArchivedRef.current === archived) return
    historyArchivedRef.current = archived
    setHistoryArchivedState(archived)
    void refreshChats()
  }, [refreshChats])

  const selectChat = useCallback(async (id: string): Promise<boolean> => {
    // An already-active chat needs no load: it is exactly what the caller asked for.
    if (!id) return false
    if (id === chatIdRef.current) return true
    if (busyRef.current || chatLoading || savingTemporaryRef.current) return false
    if (saveStateRef.current === 'error' || saveStateRef.current === 'conflict') {
      setChatsError('当前对话还有未保存的内容，请先处理保存提示。')
      return false
    }
    const tokenNow = tokenRef.current
    if (!tokenNow) return false
    const saved = await flushSaves()
    if (!saved) return false
    const sessionKey = sessionKeyRef.current
    const loadId = chatLoadIdRef.current + 1
    chatLoadIdRef.current = loadId
    setChatLoading(true)
    setChatsError('')
    try {
      const { chat } = await api.aiChat(tokenNow, id)
      if (chatLoadIdRef.current !== loadId || sessionKeyRef.current !== sessionKey) return false
      applyChat(chat)
      return true
    } catch (error) {
      if (chatLoadIdRef.current !== loadId || sessionKeyRef.current !== sessionKey) return false
      setChatsError(requestErrorMessage(error, '无法载入这段对话。'))
      return false
    } finally {
      if (chatLoadIdRef.current === loadId) setChatLoading(false)
    }
  }, [applyChat, chatLoading, flushSaves])

  const newChat = useCallback(async (): Promise<boolean> => {
    if (busyRef.current || savingTemporaryRef.current) return false
    if (saveStateRef.current === 'error' || saveStateRef.current === 'conflict') return false
    const saved = await flushSaves()
    if (!saved) return false
    clearConversation()
    return true
  }, [clearConversation, flushSaves])

  /**
   * Take the one project-mutation slot, carrying its session so a reply from a
   * previous account can neither hold nor clear the next account's slot.
   */
  const acquireProjectMutation = useCallback(() => {
    const tokenNow = tokenRef.current
    const userNow = userIdRef.current
    if (!tokenNow || !userNow || projectPendingRef.current) return null
    const sessionKey = sessionKeyRef.current
    projectPendingRef.current = { sessionKey }
    return { token: tokenNow, userId: userNow, sessionKey }
  }, [])

  const releaseProjectMutation = useCallback((sessionKey: string) => {
    if (projectPendingRef.current?.sessionKey === sessionKey) projectPendingRef.current = null
  }, [])

  const projectSessionAlive = useCallback((sessionKey: string, userNow: string) => {
    return sessionKeyRef.current === sessionKey && userIdRef.current === userNow
  }, [])

  /**
   * Switch the draft and the list to one project, or to the unassigned list.
   *
   * `newChat` already flushes and clears the transcript while keeping the old
   * scope, so switching is only complete once the new scope is written. The
   * archive filter belongs to the old scope and is reset on switch.
   */
  const selectProject = useCallback(async (id: string | null): Promise<boolean> => {
    const next = id || null
    if (temporaryRef.current || projectPendingRef.current) return false
    if (projectIdRef.current === next) return true
    const sessionKey = sessionKeyRef.current
    const started = await newChat()
    if (!started || sessionKeyRef.current !== sessionKey) return false
    writeProjectId(next)
    historyArchivedRef.current = false
    setHistoryArchivedState(false)
    await refreshChats()
    return true
  }, [newChat, refreshChats, writeProjectId])

  /** Create a project, or update one when `id` is supplied. */
  const saveProject = useCallback(async (input: AiProjectInput, id?: string): Promise<AiProject | null> => {
    const mutation = acquireProjectMutation()
    if (!mutation) return null
    try {
      const { project } = id
        ? await api.updateAiProject(mutation.token, id, input)
        : await api.createAiProject(mutation.token, input)
      if (!projectSessionAlive(mutation.sessionKey, mutation.userId)) return null
      // This write is newer than any list already in flight; drop that reply so
      // it cannot replace the project this tab just confirmed.
      projectsRequestIdRef.current += 1
      setProjectsLoading(false)
      setProjects((current) => {
        const index = current.findIndex((entry) => entry.id === project.id)
        const echoed = index >= 0 && project.pinnedAt === undefined
          ? { ...project, pinnedAt: current[index]?.pinnedAt ?? null }
          : project
        if (index < 0) return [...current, echoed]
        const next = current.slice()
        next[index] = echoed
        return next
      })
      setProjectsError('')
      return project
    } catch (error) {
      if (projectSessionAlive(mutation.sessionKey, mutation.userId)) {
        setProjectsError(requestErrorMessage(error, id ? '保存项目失败。' : '创建项目失败。'))
      }
      return null
    } finally {
      releaseProjectMutation(mutation.sessionKey)
    }
  }, [acquireProjectMutation, projectSessionAlive, releaseProjectMutation])

  const pinProject = useCallback(async (id: string, pinned: boolean): Promise<boolean> => {
    if (!id) return false
    const mutation = acquireProjectMutation()
    if (!mutation) return false
    try {
      const result = await api.setAiProjectPinned(mutation.token, id, pinned)
      if (!projectSessionAlive(mutation.sessionKey, mutation.userId)) return false
      const pinnedAt = typeof result?.pinnedAt === 'string' && result.pinnedAt ? result.pinnedAt : null
      projectsRequestIdRef.current += 1
      setProjectsLoading(false)
      setProjects((current) => current.map((project) => project.id === id ? { ...project, pinnedAt } : project))
      return true
    } catch (error) {
      if (projectSessionAlive(mutation.sessionKey, mutation.userId)) setProjectsError(requestErrorMessage(error, pinned ? '项目置顶失败。' : '取消项目置顶失败。'))
      return false
    } finally {
      releaseProjectMutation(mutation.sessionKey)
    }
  }, [acquireProjectMutation, projectSessionAlive, releaseProjectMutation])

  /** Delete a project after confirmation, never discarding unsaved active work. */
  const deleteProject = useCallback(async (id: string): Promise<boolean> => {
    if (busyRef.current) return false
    const mutation = acquireProjectMutation()
    if (!mutation) return false
    try {
      if (projectIdRef.current === id) {
        const flushed = await flushSaves()
        if (!flushed) return false
        if (!projectSessionAlive(mutation.sessionKey, mutation.userId)) return false
      }
      await api.deleteAiProject(mutation.token, id)
      if (!projectSessionAlive(mutation.sessionKey, mutation.userId)) return false
      // Filter the confirmed list locally and drop any older list reply that
      // could resurrect the deleted project.
      projectsRequestIdRef.current += 1
      setProjectsLoading(false)
      setProjects((current) => current.filter((project) => project.id !== id))
      setProjectsError('')
      if (projectIdRef.current === id) {
        clearConversation()
        writeProjectId(null)
      }
      composerDraftStore.write({ chatId: null, projectId: id }, '')
      await refreshPinnedChats()
      await refreshChats()
      return true
    } catch (error) {
      if (projectSessionAlive(mutation.sessionKey, mutation.userId)) {
        setProjectsError(requestErrorMessage(error, '删除项目失败，请稍后重试。'))
      }
      return false
    } finally {
      releaseProjectMutation(mutation.sessionKey)
    }
  }, [
    acquireProjectMutation, clearConversation, composerDraftStore, flushSaves, projectSessionAlive, refreshChats, refreshPinnedChats, releaseProjectMutation,
    writeProjectId,
  ])

  /**
   * Move one chat without touching its transcript. An active chat follows the
   * new scope in place, keeping its draft and versions; a listed chat is simply
   * re-read from the current scope.
   */
  const moveChatToProject = useCallback(async (chatId: string, projectId: string | null): Promise<boolean> => {
    const next = projectId || null
    const mutation = acquireProjectMutation()
    if (!mutation) return false
    try {
      const result = await api.moveAiChatToProject(mutation.token, chatId, next)
      if (!projectSessionAlive(mutation.sessionKey, mutation.userId)) return false
      const movedProjectId = projectIdOf(result.projectId)
      // A save/rename echo already in flight must not put the row back into the
      // scope it just left.
      projectOverridesRef.current.set(chatId, movedProjectId)
      if (chatIdRef.current === chatId) writeProjectId(movedProjectId)
      await refreshPinnedChats()
      await refreshChats()
      return true
    } catch (error) {
      if (projectSessionAlive(mutation.sessionKey, mutation.userId)) {
        setChatsError(requestErrorMessage(error, '移动对话失败，请稍后重试。'))
      }
      return false
    } finally {
      releaseProjectMutation(mutation.sessionKey)
    }
  }, [acquireProjectMutation, projectSessionAlive, refreshChats, refreshPinnedChats, releaseProjectMutation, writeProjectId])

  /**
   * Enter an in-memory draft. The regular conversation is flushed and cleared
   * first, so an unsaved message never silently shares a session with it.
   */
  const startTemporaryChat = useCallback(async (): Promise<boolean> => {
    if (temporaryRef.current) return true
    if (busyRef.current) return false
    const sessionKey = sessionKeyRef.current
    const started = await newChat()
    if (!started) return false
    if (sessionKeyRef.current !== sessionKey) return false
    if (temporaryRef.current) return true
    // newChat only resolves after the regular draft is blank and detached.
    if (chatIdRef.current) return false
    // A temporary draft is unassigned: it can never inherit the project scope
    // of the regular draft it replaced.
    writeProjectId(null)
    temporaryPersonalizedRef.current = false
    setTemporaryPersonalizedState(false)
    setTemporary(true)
    return true
  }, [newChat, setTemporary, writeProjectId])

  /** The personalization choice is frozen once the draft has a user turn. */
  const setTemporaryPersonalized = useCallback((value: boolean) => {
    if (!temporaryRef.current) return
    if (messagesRef.current.some((message) => message.role === 'user')) return
    temporaryPersonalizedRef.current = value
    setTemporaryPersonalizedState(value)
  }, [])

  const discardTemporaryChat = useCallback((): boolean => {
    if (!temporaryRef.current || savingTemporaryRef.current) return false
    clearConversation()
    return true
  }, [clearConversation])

  const saveTemporaryChat = useCallback(async (): Promise<boolean> => {
    if (!temporaryRef.current || busyRef.current || chatLoading || savingTemporaryRef.current) return false
    const tokenNow = tokenRef.current
    const userNow = userIdRef.current
    if (!tokenNow || !userNow) return false
    const sessionKey = sessionKeyRef.current
    const saveEpoch = saveEpochRef.current

    // Size and shape are validated from the live draft before any payload is
    // built, so an oversized or unreadable inline body never duplicates a
    // multi-megabyte string into a request object. A rejection is never
    // tolerated silently: the draft stays in memory and its pictures stay
    // downloadable, so nothing the user can still see is ever lost.
    const inlineBytes = temporaryInlineImageBytes(messagesRef.current, versionsRef.current)
    if (!Number.isFinite(inlineBytes)) {
      setSaveState('error')
      setSaveError('这段临时对话中的内嵌图片无法识别，无法保存到记录。草稿已完整保留，图片仍可下载；请重新生成插图或放弃这段草稿。')
      return false
    }
    if (inlineBytes > MAX_TEMPORARY_IMAGE_BYTES) {
      setSaveState('error')
      setSaveError('这段临时对话的内嵌图片总量超过 32 MiB，无法一次保存到记录。草稿已完整保留，图片仍可下载；'
        + '当前界面没有逐张删除插图的入口，因此不能通过删图来减小体积。')
      return false
    }

    // With neither an inline generated image nor a staged attachment there is
    // nothing to convert: an ordinary create keeps the established path,
    // including durable asset ids and credential-free https URLs.
    const hasInline = inlineBytes > 0
    const title = clipTitle(chatTitleRef.current || titleFromMessages(messagesRef.current))
    const modeNow = modeRef.current
    const studyModeNow = studyModeRef.current
    // The snapshot this attempt is built from. The id below compares these by
    // reference, so any edit, regenerate, restore, reload, or reset shows up.
    const draftMessages = messagesRef.current
    const draftVersions = versionsRef.current
    const ordinaryPayload = hasInline
      ? null
      : buildSavePayload(false)
    const conversion = hasInline
      ? buildTemporaryChatSavePayload(draftMessages, draftVersions, { title, mode: modeNow, studyMode: studyModeNow })
      : null
    const payload = conversion ?? ordinaryPayload
    if (!payload || !payload.messages.length
      || !payload.messages.some((message) => message.role === 'user')) return false

    // Attachments are collected from the payload itself, never from the live
    // draft: only messages this write actually keeps can reference a staged
    // body, so a discarded attachment is not uploaded on a save that no longer
    // mentions it. The staged store still owns the bytes; an id without a body
    // is a hard failure, because writing the transcript without its attachment
    // would lose something the user can still download.
    const fileIds: string[] = []
    const collectFiles = (messages: readonly AiMessage[]) => {
      for (const message of messages) {
        for (const file of message.files ?? []) {
          if (file.id && !fileIds.includes(file.id)) fileIds.push(file.id)
        }
        const source = message.imageEditReplay
        if (source?.source === 'upload' && !fileIds.includes(source.id)) fileIds.push(source.id)
      }
    }
    collectFiles(payload.messages)
    for (const version of payload.versions) collectFiles(version.messages)
    const files: AiTemporaryFileUploadPayload[] = []
    for (const id of fileIds) {
      const staged = temporaryFileStore.upload(id)
      if (!staged) {
        setSaveState('error')
        setSaveError('这段临时对话中的附件已不在内存中，无法保存到记录。草稿已完整保留，附件仍可下载；'
          + '请重新添加该附件或放弃这段草稿。')
        return false
      }
      files.push(staged)
    }
    // Staged files need the same transactional conversion as inline images, so
    // a file-only draft can never fall back to an ordinary create that would
    // drop its attachment ids.
    const needsImport = conversion !== null || files.length > 0

    // The id must survive a failed attempt of this same unchanged draft so a
    // retry stays idempotent on the server. Reuse is decided from an exact
    // snapshot, never from a lossy fingerprint: any edit, regenerate, restore,
    // ownership change, or reset replaces one of these and mints a fresh id.
    let importId = ''
    if (needsImport) {
      const prior = temporaryImportRef.current
      // Reuse only the exact same attempt: the arrays are compared by
      // reference, the rest by value.
      const reusableId = prior !== null
        && prior.sessionKey === sessionKey
        && prior.saveEpoch === saveEpoch
        && prior.messages === draftMessages
        && prior.versions === draftVersions
        && prior.title === title
        && prior.mode === modeNow
        && prior.studyMode === studyModeNow
        ? prior.id
        : null
      importId = reusableId ?? newSafeUuid()
      temporaryImportRef.current = {
        id: importId,
        sessionKey,
        saveEpoch,
        messages: draftMessages,
        versions: draftVersions,
        title,
        mode: modeNow,
        studyMode: studyModeNow,
      }
    }

    // Locked only across the write itself: validation above stays infallible,
    // and every path below releases the lock.
    savingTemporaryRef.current = true
    setSaveState('saving')
    setSaveError('')
    try {
      const { chat } = needsImport
        ? await api.importTemporaryAiChat(tokenNow, {
          id: importId,
          chat: {
            title: payload.title,
            mode: payload.mode,
            // The draft's study mode travels with the transcript: the import
            // body is explicit, so the saved copy is not reset to off.
            studyMode: payload.studyMode,
            messages: payload.messages,
            versions: payload.versions,
          },
          images: conversion?.images ?? [],
          ...(files.length > 0 ? { files } : {}),
        })
        : await api.createAiChat(tokenNow, payload)
      if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return false
      if (saveEpochRef.current !== saveEpoch) return false
      if (!temporaryRef.current) return false
      temporaryImportRef.current = null
      applyChat(chat)
      upsertSummary(chatSummary(chat))
      setSaveState('saved')
      setSaveError('')
      return true
    } catch (error) {
      if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return false
      if (saveEpochRef.current !== saveEpoch) return false
      // Stay temporary, keep the whole draft and the retry id, so retry or
      // discard is still offered.
      setSaveState(isConflictError(error) ? 'conflict' : 'error')
      setSaveError('保存临时对话失败：' + requestErrorMessage(error, '请稍后重试。')
        + ' 草稿已完整保留，图片仍可下载，可直接重试。')
      return false
    } finally {
      savingTemporaryRef.current = false
    }
  }, [applyChat, buildSavePayload, chatLoading, temporaryFileStore, upsertSummary])

  const reloadActiveChat = useCallback(async () => {
    const id = chatIdRef.current
    const tokenNow = tokenRef.current
    if (!id || !tokenNow) return
    saveEpochRef.current += 1
    saveQueueRef.current?.reset()
    const sessionKey = sessionKeyRef.current
    const loadId = chatLoadIdRef.current + 1
    chatLoadIdRef.current = loadId
    setChatLoading(true)
    try {
      const { chat } = await api.aiChat(tokenNow, id)
      if (chatLoadIdRef.current !== loadId || sessionKeyRef.current !== sessionKey) return
      applyChat(chat)
    } catch (error) {
      if (chatLoadIdRef.current !== loadId || sessionKeyRef.current !== sessionKey) return
      setChatsError(requestErrorMessage(error, '无法载入最新内容。'))
    } finally {
      if (chatLoadIdRef.current === loadId) setChatLoading(false)
    }
  }, [applyChat])

  const retrySave = useCallback(() => {
    // A temporary draft retries through its explicit save path; saveCurrent is
    // intentionally inert while temporary.
    if (temporaryRef.current) {
      void saveTemporaryChat()
      return
    }
    if (!activeChatOwnedRef.current) return
    setSaveState('saving')
    setSaveError('')
    void saveQueueRef.current?.schedule(saveCurrent)
  }, [saveCurrent, saveTemporaryChat])

  const saveAsCopy = useCallback(async () => {
    const tokenNow = tokenRef.current
    const userNow = userIdRef.current
    if (!tokenNow || !userNow) return
    // Copying a shared chat would republish another author's transcript.
    if (!activeChatOwnedRef.current) return
    // An unsaved temporary draft becomes a stored chat through its only
    // explicit path; there is nothing to copy yet.
    if (temporaryRef.current) {
      await saveTemporaryChat()
      return
    }
    const sessionKey = sessionKeyRef.current
    const payload = buildSavePayload()
    if (!payload.messages.length) return
    saveEpochRef.current += 1
    saveQueueRef.current?.reset()
    setChatLoading(true)
    setSaveState('saving')
    setSaveError('')
    try {
      const suffix = '（副本）'
      const { chat } = await api.createAiChat(tokenNow, {
        ...payload,
        title: payload.title.slice(0, MAX_CHAT_TITLE - suffix.length) + suffix,
      })
      if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return
      applyChat(chat)
      upsertSummary(chatSummary(chat))
      setSaveState('saved')
    } catch (error) {
      if (sessionKeyRef.current !== sessionKey) return
      setSaveState('conflict')
      setSaveError('另存为副本失败：' + requestErrorMessage(error, '请稍后重试。') + ' 原对话内容仍未保存。')
    } finally {
      if (sessionKeyRef.current === sessionKey) setChatLoading(false)
    }
  }, [applyChat, buildSavePayload, saveTemporaryChat, upsertSummary])

  const beginRequest = useCallback(async (
    requestMessages: AiRequestMessage[],
    requestedMode: AiMode,
    assistantId: string,
    options: AiRequestOptions = {},
    /** UI-only: the turn is about to reach the provider; not part of `options`. */
    onStarted?: () => void,
  ) => {
    if (!token || busyRef.current) return
    // Every turn funnels through here, so the ownership gate is rewritten even
    // for paths whose caller forgot its own check.
    if (!activeChatOwnedRef.current) return
    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    const controller = new AbortController()
    controllerRef.current = controller
    stopRequestedRef.current = false
    retryRef.current = null
    setCanRetry(false)
    // A new turn owns the preview surface from its first byte: a frame left over
    // from the previous request must never be mistaken for this one's.
    clearImagePreview()
    busyRef.current = true
    setBusy(true)
    setPhase(requestedMode === 'image'
      ? 'image'
      : requestedMode === 'chat'
        ? 'chatting'
        : options.webSearch
          ? 'searching'
          : options.autoEditFileId
            // An automatic turn that offers one raster is still being classified:
            // it may come back as text or as an edit, so it is not "chatting".
            ? 'classifying'
            : options.fileIds?.length ? 'chatting' : 'classifying')

    // Explicit image and Responses-tool turns keep their own configured models,
    // so only an ordinary chat/auto turn carries the operator selection. A turn
    // that offers an automatic image edit is still an auto turn being classified,
    // so it keeps the allowlisted chat model the classifier runs on. A retry
    // keeps its previous model only while that name is still allowlisted.
    const streamOptions: AiRequestOptions = { ...options }
    if (requestedMode !== 'chat' || streamOptions.writingMode !== true) delete streamOptions.writingMode
    // Temporary drafts never persist their assets and may opt out of
    // personalization; ordinary turns always keep the personalized default.
    // Both are re-derived here so a retried turn cannot carry stale values.
    delete streamOptions.temporary
    delete streamOptions.personalized
    // A turn scopes itself by exactly one context: a stored chat by its id, a
    // brand-new regular draft by the project it was started in, and a temporary
    // draft by neither.
    delete streamOptions.chatId
    delete streamOptions.projectId
    if (temporaryRef.current) {
      streamOptions.temporary = true
      streamOptions.personalized = temporaryPersonalizedRef.current
    } else {
      streamOptions.personalized = true
      if (chatIdRef.current) streamOptions.chatId = chatIdRef.current
      else if (projectIdRef.current) streamOptions.projectId = projectIdRef.current
    }
    /*
     * A document excerpt is evidence for one explicit chat request only. This is
     * the single funnel every turn passes through, so an image, automatic, or
     * rewrite-shaped request drops it instead of handing it to the classifier or
     * an image provider, and the retry snapshot below keeps the same bounded
     * value and the conversation scope re-derived above.
     */
    const documentQuote = documentQuoteFor(streamOptions.documentQuote)
    if (requestedMode === 'chat' && documentQuote) streamOptions.documentQuote = documentQuote
    else delete streamOptions.documentQuote
    const replyQuote = normalizeAiReplyQuote(streamOptions.replyQuote)
    if (requestedMode === 'chat' && replyQuote) streamOptions.replyQuote = replyQuote
    else delete streamOptions.replyQuote
    const documentIds = requestedMode === 'chat' ? normalizeAiDocumentIds(streamOptions.documentIds) : []
    if (documentIds.length) streamOptions.documentIds = documentIds
    else delete streamOptions.documentIds
    if (requestedMode === 'image' || streamOptions.webSearch
      || (streamOptions.fileIds?.length && !streamOptions.autoEditFileId)) {
      delete streamOptions.model
    } else {
      const prior = streamOptions.model && service.chatModels.includes(streamOptions.model)
        ? streamOptions.model
        : chatModelChoiceRef.current
      const model = resolveChatModel(service.chatModels, prior, service.chatModel)
      if (model) streamOptions.model = model
      else delete streamOptions.model
    }

    // The retry snapshot is taken from the pre-injection options: it must keep
    // the local ids so a retry resolves the bodies again from RAM instead of
    // resending a stale base64 copy, and it must keep the model just chosen.
    const retryOptions: AiRequestOptions = { ...streamOptions }
    const previousImage = messagesRef.current[messagesRef.current.length - 3]
    const imageEditReplay = imageEditReplayForRequest(retryOptions, previousImage?.image ? previousImage.id : undefined)
    // The retry snapshot above keeps the study mode this turn started with,
    // including an explicit `false`, so a retry after the user toggled it still
    // replays the original turn. The wire copy drops `false` instead: off is
    // the server default, so an older server that never heard of the field sees
    // exactly the body it always did.
    if (streamOptions.studyMode === false) delete streamOptions.studyMode

    let resolvedImage = false
    let writingDraftConfirmed = false
    let beganDrawing = requestedMode === 'image'
    try {
      // A temporary turn carries staged bodies inline or not at all. Resolution
      // happens inside the try so a vanished attachment surfaces as a normal
      // turn failure with a visible message, not an unhandled rejection.
      if (streamOptions.temporary && streamOptions.fileIds?.length) {
        const resolved = resolveTemporaryFiles(temporaryFileStore, streamOptions.fileIds)
        if ('error' in resolved) throw new AiClientError('AI_TEMPORARY_FILE_MISSING', resolved.error)
        streamOptions.temporaryFiles = resolved.files
        // Only the durable ids are replaced by inline bodies; the automatic edit
        // nomination is by id, and every staged body keeps the same id, so the
        // flag still names the one raster once it rides on `temporaryFiles`.
        delete streamOptions.fileIds
        temporaryFileStore.markUsed(resolved.files.map((file) => file.id))
      }
      // The turn is queued and every local preflight has passed: a caller that
      // opened a transient surface may close it now, without waiting for the
      // provider. It fires once per started request.
      onStarted?.()
      await streamAiResponse(token, { mode: requestedMode, messages: requestMessages, ...streamOptions }, (event) => {
        if (requestIdRef.current !== requestId || controller.signal.aborted) return
        if (event.type === 'status') {
          if (event.stage === 'searching') {
            setPhase('searching')
            patchMessage(assistantId, (message) => ({
              ...message,
              resolvedMode: 'chat',
              ...(event.searchKind === 'automatic' || event.searchKind === 'manual' ? { searchKind: event.searchKind } : {}),
            }))
          } else if (event.stage === 'generating-image') {
            beganDrawing = true
            setPhase('image')
            setImageGenerating(true)
            patchMessage(assistantId, (message) => ({
              ...message,
              kind: 'image',
              resolvedMode: 'image',
              imagePrompt: event.prompt,
              status: 'streaming',
            }))
          } else if (event.stage === 'chatting') {
            setPhase('chatting')
            patchMessage(assistantId, (message) => ({ ...message, resolvedMode: 'chat' }))
          } else {
            setPhase('classifying')
          }
          return
        }
        if (event.type === 'delta') {
          patchMessage(assistantId, (message) => ({
            ...message,
            content: message.content + event.text,
            status: 'streaming',
          }))
          return
        }
        if (event.type === 'sources') {
          const sources = storableSources(event.sources)
          setPhase('chatting')
          if (sources.length) {
            patchMessage(assistantId, (message) => ({ ...message, sources, resolvedMode: 'chat' }))
          }
          return
        }
        if (event.type === 'document-sources') {
          patchMessage(assistantId, (message) => ({ ...message, documentSources: event.documents }))
          return
        }
        if (event.type === 'memory-update') {
          setMemoryUpdateMessageIds((current) => current.includes(assistantId) ? current : [...current, assistantId])
          setMemoryUpdates((current) => ({
            ...current,
            [assistantId]: {
              count: event.count,
              ...(event.scope ? { scope: event.scope } : {}),
              ...(event.projectId ? { projectId: event.projectId } : {}),
              items: event.items ?? [],
            },
          }))
          return
        }
        if (event.type === 'writing-draft') {
          writingDraftConfirmed = true
          return
        }
        if (event.type === 'image') {
          resolvedImage = true
          setImageGenerating(false)
          // The real picture has landed; the preview it replaces is stale.
          clearImagePreview()
          const replay = event.action === 'edit' ? imageEditReplay : undefined
          if (replay?.masked && retryOptions.imageEditMask) {
            const masks = editMasksRef.current
            masks.set(assistantId, retryOptions.imageEditMask)
            if (masks.size > IMAGE_EDIT_MASK_CACHE_LIMIT) {
              const oldest = masks.keys().next().value
              if (oldest !== undefined) masks.delete(oldest)
            }
          }
          patchMessage(assistantId, (message) => ({
            ...message,
            kind: 'image',
            resolvedMode: 'image',
            imagePrompt: event.prompt,
            image: imageFromEvent(event),
            // A successful image event keeps the size this request selected, and
            // only that: text turns and request messages never gain the field.
            ...(streamOptions.imageSize ? { imageSize: streamOptions.imageSize } : {}),
            // Provenance comes from the server, and only when it named one of the
            // two known actions: an older server's silence stays absent.
            ...(event.action === 'generate' || event.action === 'edit' ? { imageAction: event.action } : {}),
            ...(replay ? { imageEditReplay: replay } : {}),
            content: GENERATED_IMAGE_CAPTION,
            status: 'streaming',
          }))
          return
        }
        if (event.type === 'image-preview') {
          // A frame only ever fills the in-flight placeholder, so it never
          // becomes a message. Once this turn resolved its image every frame is
          // stale, and an equal or lower index is a duplicate or a late arrival
          // for a slot already shown: only a strictly larger slot advances.
          const shown = previewIndexRef.current
          if (!resolvedImage && (shown === null || event.index > shown)) {
            previewIndexRef.current = event.index
            setImagePreview({
              dataUrl: 'data:' + event.image.mimeType + ';base64,' + event.image.base64,
              index: event.index,
            })
          }
          return
        }
        if (event.type === 'done') {
          setImageGenerating(false)
          // A finished turn keeps only its final state, never a preview frame.
          clearImagePreview()
          patchMessage(assistantId, (message) => ({
            ...message,
            status: 'complete',
            resolvedMode: resolvedImage ? 'image' : (message.resolvedMode || 'chat'),
            ...(writingDraftConfirmed && !resolvedImage && message.content.trim()
              ? { presentation: 'writing' as const }
              : {}),
          }))
        }
      }, controller.signal)

      if (requestIdRef.current === requestId) {
        setImageGenerating(false)
        // The stream is over: whatever it previewed is now either a real image
        // message or nothing at all.
        clearImagePreview()
        patchMessage(assistantId, (message) => ({
          ...message,
          status: message.status === 'error' ? 'error' : 'complete',
          resolvedMode: resolvedImage ? 'image' : (message.resolvedMode || (requestedMode === 'image' ? 'image' : 'chat')),
        }))
        queueSave()
      }
    } catch (error) {
      if (requestIdRef.current !== requestId) return
      setImageGenerating(false)
      // A failure, abort, or stop leaves no preview behind to explain.
      clearImagePreview()
      if (controller.signal.aborted || stopRequestedRef.current) {
        patchMessage(assistantId, (message) => ({ ...message, status: 'stopped' }))
        if (beganDrawing && !resolvedImage) {
          retryRef.current = { mode: requestedMode, messages: requestMessages, options: retryOptions }
          setCanRetry(true)
        }
        queueSave()
      } else {
        const message = errorMessage(error)
        patchMessage(assistantId, (current) => ({ ...current, status: 'error', error: message }))
        retryRef.current = { mode: requestedMode, messages: requestMessages, options: retryOptions }
        setCanRetry(true)
      }
    } finally {
      if (requestIdRef.current === requestId) {
        busyRef.current = false
        setBusy(false)
        setPhase('idle')
        setImageGenerating(false)
        clearImagePreview()
        controllerRef.current = null
        stopRequestedRef.current = false
      }
    }
  }, [
    clearImagePreview, patchMessage, queueSave, service.chatModel, service.chatModels, temporaryFileStore, token,
  ])

  const send = useCallback(async (
    text: string,
    requestedMode: AiMode = mode,
    sendOptions: AiSendOptions = {},
  ) => {
    const content = text.trim()
    if (!content || busyRef.current || !token || chatLoading || savingTemporaryRef.current) return false
    const fromVersionId = sendOptions.fromVersionId
    if (fromVersionId === undefined && viewingVersionIdRef.current !== null) return false
    let branchMessages: AiMessage[] | null = null
    let branchVersion: AiChatVersion | null = null
    if (fromVersionId !== undefined) {
      // A branch continuation is only valid while that exact inline snapshot
      // is still selected. Re-read the refs here so a stale render cannot send
      // from a different conversation or an old selection.
      if (!fromVersionId || viewingVersionIdRef.current !== fromVersionId
        || (saveStateRef.current !== 'idle' && saveStateRef.current !== 'saved')
        || chatArchivedRef.current) return false
      branchVersion = versionsRef.current.find((version) => version.id === fromVersionId) ?? null
      if (!branchVersion) return false
      branchMessages = branchVersion.messages.map((message) => ({ ...message }))
    }
    // A shared chat is read-only; refuse synchronously so no turn is staged.
    if (!activeChatOwnedRef.current) return false
    if (content.length > service.limits.messageChars) return false

    const replyQuote = normalizeAiReplyQuote(sendOptions.replyQuote)
    // A reply quote is explicit conversational context: it must never enter
    // auto classification or the image follow-up heuristic.
    const nextMode: AiMode = replyQuote ? 'chat' : requestedMode
    const selected = sendOptions.files ?? []
    const imageAssetId = nextMode === 'image' ? sendOptions.imageEditAssetId : undefined
    // A mask only ever refines one explicit edit source, never a text turn or a
    // multi-file upload, and it is never stored: it lives on this request's
    // options, so a retry re-sends the same mask without any extra state.
    const imageEditMask = typeof sendOptions.imageEditMask === 'string' ? sendOptions.imageEditMask : ''
    const imageFile = nextMode === 'image' && !imageAssetId && selected.length === 1 && isRasterFile(selected[0]!)
      ? selected[0]!
      : null
    const wantsImageEdit = Boolean(imageAssetId || imageFile)
    // A non-empty mask without exactly that one edit source is a malformed
    // request, never silently dropped.
    if (imageEditMask.trim() && (nextMode !== 'image' || !wantsImageEdit)) return false
    if (nextMode === 'image') {
      if (!imageAssetId && selected.length && !imageFile) return false
      if (wantsImageEdit && !service.imageEditAvailable) return false
      if (!wantsImageEdit && !service.imageAvailable) return false
    } else if (selected.length && !service.toolsAvailable) {
      return false
    }

    const options: AiRequestOptions = {}
    let sentFiles: AiFileMetadata[] = []
    if (nextMode === 'image') {
      // A deliberate edit uses exactly one source: the chosen historical asset
      // or the one new raster upload. It never inherits earlier file ids.
      // The mask is forwarded once, outside that choice, only when non-empty;
      // it never touches the stored AiMessage.
      if (imageEditMask) options.imageEditMask = imageEditMask
      // A selected pixel size is forwarded only for an explicit image turn, so
      // no text, auto, or inherited request can ever carry one.
      if (sendOptions.imageSize) options.imageSize = sendOptions.imageSize
      if (imageAssetId) {
        options.imageEditAssetId = imageAssetId
      } else if (imageFile) {
        options.fileIds = [imageFile.id]
        sentFiles = [imageFile]
      }
    } else {
      // A selected document excerpt is evidence for a fresh explicit chat turn
      // only, never for an automatic or image turn, and it is never written into
      // the user message or the transcript. Edit and regenerate stay on their
      // own paths and carry no excerpt by default.
      if (nextMode === 'chat') {
        if (sendOptions.writingMode === true) options.writingMode = true
        const documentQuote = documentQuoteFor(sendOptions.documentQuote)
        if (documentQuote) options.documentQuote = documentQuote
        if (replyQuote) options.replyQuote = replyQuote
        const documentIds = normalizeAiDocumentIds(sendOptions.documentIds)
        if (documentIds.length) options.documentIds = documentIds
      }
      // An ordinary turn snapshots the conversation's study mode here, so a
      // toggle after this point never rewrites the request it already belongs
      // to. An explicit image request never carries the flag at all.
      options.studyMode = studyModeRef.current
      // Only this fresh composer submission carries the opt-in hint. Retry
      // reuses the captured request options; edit and regenerate use other paths.
      options.captureMemory = true
      const newIds = fileIdsFor(selected)
      // A question asked right after the assistant produced a picture may offer
      // that one picture as the next edit source. It is resolved only for an
      // automatic turn that attached nothing and asked for no search, so a fresh
      // upload, an explicit mode, or a web search all keep their own path. When
      // it exists it supersedes the inherited follow-up ids: the server accepts a
      // context image alone, never beside uploaded or carried-over files.
      const imageContext = !replyQuote && nextMode === 'auto' && !selected.length && sendOptions.webSearch !== true
        && service.available && (service.imageEditAvailable || service.toolsAvailable)
        ? imageContextFrom(branchMessages ?? messagesRef.current, temporaryRef.current)
        : undefined
      if (imageContext) options.imageContext = imageContext
      const contextIds = newIds.length ? newIds : imageContext ? [] : recentFileIds(branchMessages ?? messagesRef.current)
      const usingTools = service.toolsAvailable && (sendOptions.webSearch === true || contextIds.length > 0)
      if (usingTools && sendOptions.webSearch === true) options.webSearch = true
      if (usingTools && contextIds.length) options.fileIds = contextIds
      if (usingTools && newIds.length) sentFiles = selected.filter((file) => newIds.includes(file.id))
      // Only a sole fresh raster this turn attached may be offered to the image
      // classifier. The helper compares this turn's selection against the ids
      // this request actually carries, so inherited context never qualifies; an
      // explicit web search or a non-auto mode disqualifies the turn outright.
      const autoEditFileId = autoEditFileIdFor(
        nextMode,
        selected,
        options.fileIds,
        sendOptions.webSearch === true,
        service,
      )
      if (autoEditFileId) options.autoEditFileId = autoEditFileId
    }
    const usingTools = nextMode !== 'image' && Boolean(options.webSearch || options.fileIds?.length)
    if (nextMode !== 'image' && !usingTools && !service.available) return false

    // A transient caller (the annotation picker) keeps the composer's own mode:
    // this one turn is an explicit image edit, not a mode change the user asked
    // for. Every existing caller leaves the flag unset and keeps the old path.
    const userMessage: AiMessage = {
      id: newAiId(), role: 'user', content,
      ...(replyQuote ? { replyQuote } : {}),
    }
    if (sentFiles.length) userMessage.files = sentFiles
    const assistantMessage: AiMessage = {
      id: newAiId(),
      role: 'assistant',
      content: '',
      kind: nextMode === 'image' ? 'image' : 'text',
      status: 'streaming',
      resolvedMode: nextMode === 'auto'
        ? (usingTools && !options.autoEditFileId ? 'chat' : undefined)
        : nextMode,
    }
    const currentMessages = messagesRef.current
    const sourceMessages = branchMessages ?? currentMessages
    const projected = [...sourceMessages, userMessage]
    const requestMessages = trimmedHistory(projected, service.limits)
    if (!requestMessages.length) return false
    let nextVersions = versionsRef.current
    if (branchVersion) {
      nextVersions = versionsForBranchContinuation(nextVersions, currentMessages, branchVersion.id, temporaryRef.current)
    }
    const next = [...sourceMessages, userMessage, assistantMessage]
    if (sendOptions.keepComposerMode !== true) writeMode(nextMode)
    retryRef.current = null
    setCanRetry(false)
    writeViewingVersion(null)
    if (!chatIdRef.current && (!chatTitleRef.current || chatTitleRef.current === '新对话')) writeTitle(titleFromMessages(next))
    if (branchVersion) writeVersions(nextVersions)
    replaceMessages(next)
    queueSave()
    await beginRequest(requestMessages, nextMode, assistantMessage.id, options, sendOptions.onAccepted)
    return true
  }, [
    beginRequest, chatLoading, mode, queueSave, replaceMessages, service, token, writeMode, writeTitle, writeVersions,
    writeViewingVersion,
  ])

  /**
   * Bind a voice call to the conversation open right now.
   *
   * The returned history is a text-only recap and nothing is sent upstream.
   * The closure pins the session, user, save epoch, and chat id, so a call
   * that finishes after a switch or reload can never write into whatever
   * conversation is open by then. An in-flight first save may legitimately
   * assign this draft its first id, which the pinned epoch lets through.
   */
  const openVoiceConversation = useCallback((): AiVoiceConversation | null => {
    if (savingTemporaryRef.current || busyRef.current || chatLoading || viewingVersionId) return null
    // A shared chat is read-only, so a voice call may not append to it.
    if (!activeChatOwnedRef.current) return null
    if (chatArchivedRef.current) return null
    if (!tokenRef.current || !userIdRef.current) return null
    if (saveStateRef.current === 'error' || saveStateRef.current === 'conflict') return null
    const sessionKey = sessionKeyRef.current
    const userNow = userIdRef.current
    const saveEpoch = saveEpochRef.current
    const chatId = chatIdRef.current
    const history = voiceHistory(messagesRef.current, service.limits)
    let committed = false
    return {
      history,
      commit: (transcript: readonly AiVoiceTranscriptEntry[]): boolean => {
        if (committed) return false
        if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return false
        // Any load, switch, reset, or account change bumps the epoch. A first
        // save only assigns the id and version of this same conversation, so
        // that transition is allowed: only a *different* id is a switch.
        if (saveEpochRef.current !== saveEpoch) return false
        if (chatId && chatIdRef.current !== chatId) return false
        if (busyRef.current || chatLoading || savingTemporaryRef.current) return false
        if (!activeChatOwnedRef.current) return false
        const added = voiceMessages(transcript, service.limits.messageChars)
        if (!added.length) return false
        committed = true
        const next = [...messagesRef.current, ...added]
        if (!chatIdRef.current && (!chatTitleRef.current || chatTitleRef.current === '新对话')) {
          writeTitle(titleFromMessages(next))
        }
        replaceMessages(next)
        writeViewingVersion(null)
        // Only a stored conversation writes; a temporary draft stays in memory.
        // A provider caption with no user transcription appends as-is, and the
        // save lane itself skips a payload that still has no user turn.
        if (!temporaryRef.current) queueSave()
        return true
      },
    }
  }, [chatLoading, queueSave, replaceMessages, service.limits, viewingVersionId, writeTitle, writeViewingVersion])

  const retry = useCallback(async () => {
    const snapshot = retryRef.current
    if (!snapshot || busyRef.current || !activeChatOwnedRef.current) return
    const current = messagesRef.current
    const withoutFailed = current[current.length - 1]?.role === 'assistant' ? current.slice(0, -1) : current
    const usesTools = snapshot.mode !== 'image'
      && Boolean(snapshot.options.webSearch || snapshot.options.fileIds?.length)
    // A retried automatic turn that nominated one raster is classified again, so
    // it must not be pinned to the chat branch before the stream speaks.
    const assistantMessage: AiMessage = {
      id: newAiId(),
      role: 'assistant',
      content: '',
      kind: snapshot.mode === 'image' ? 'image' : 'text',
      status: 'streaming',
      resolvedMode: snapshot.mode === 'auto'
        ? (usesTools && !snapshot.options.autoEditFileId ? 'chat' : undefined)
        : snapshot.mode,
    }
    writeViewingVersion(null)
    replaceMessages([...withoutFailed, assistantMessage])
    await beginRequest(snapshot.messages, snapshot.mode, assistantMessage.id, snapshot.options)
  }, [beginRequest, replaceMessages, writeViewingVersion])

  const stop = useCallback(() => {
    if (!controllerRef.current) return
    stopRequestedRef.current = true
    controllerRef.current.abort()
    setPhase('idle')
    setImageGenerating(false)
    // A stopped turn never keeps the half-drawn frame it was showing.
    clearImagePreview()
  }, [clearImagePreview])

  const viewVersion = useCallback((id: string | null) => {
    if (id === null) {
      writeViewingVersion(null)
      return
    }
    if (versionsRef.current.some((version) => version.id === id)) writeViewingVersion(id)
  }, [])

  const stepVersion = useCallback((direction: -1 | 1) => {
    const list = versionsRef.current
    const currentId = viewingVersionId
    const index = currentId ? list.findIndex((version) => version.id === currentId) : list.length
    const next = Math.min(list.length, Math.max(0, (index < 0 ? list.length : index) + direction))
    if (next >= list.length) writeViewingVersion(null)
    else writeViewingVersion(list[next]?.id ?? null)
  }, [viewingVersionId])

  const restoreViewedVersion = useCallback(async (): Promise<boolean> => {
    if (busyRef.current || chatLoading || !viewingVersionId) return false
    if (!activeChatOwnedRef.current) return false
    const version = versionsRef.current.find((item) => item.id === viewingVersionId)
    if (!version) return false
    // A temporary draft snapshots with inline images kept, so restoring must
    // use the same shape: otherwise the snapshot it pushes would strip the
    // restored images and the explicit conversion would lose them.
    writeVersions(pushVersion(versionsRef.current, messagesRef.current, temporaryRef.current))
    replaceMessages(version.messages.map((message) => ({ ...message })))
    writeViewingVersion(null)
    // A temporary draft restores in memory only; nothing is queued.
    if (temporaryRef.current) return true
    const saved = await (saveQueueRef.current?.schedule(saveCurrent) ?? Promise.resolve(false))
    return saved
  }, [chatLoading, replaceMessages, saveCurrent, viewingVersionId, writeVersions])

  const renameChat = useCallback(async (id: string, title: string): Promise<boolean> => {
    const nextTitle = title.trim()
    if (!nextTitle || !id) return false
    if (!canMutateChat(id)) return false
    if (id === chatIdRef.current) {
      writeTitle(clipTitle(nextTitle))
      const saved = await (saveQueueRef.current?.schedule(saveCurrent) ?? Promise.resolve(false))
      if (saved) await refreshPinnedChats()
      return saved
    }
    const tokenNow = tokenRef.current
    if (!tokenNow) return false
    try {
      const { chat } = await api.aiChat(tokenNow, id)
      const normalized = normalizeChat(chat)
      const { chat: updated } = await api.updateAiChat(tokenNow, id, {
        version: normalized.version,
        title: clipTitle(nextTitle),
        archived: normalized.archived,
        mode: normalized.mode,
        // The full-body update is not a reset: the chat keeps the study mode
        // its own detail reported.
        studyMode: normalized.studyMode === true,
        messages: messagesForPersistence(normalized.messages),
        versions: versionsForPersistence(normalized.versions),
      })
      setChatsError('')
      upsertSummary(chatSummary(updated))
      await refreshPinnedChats()
      return true
    } catch (error) {
      setChatsError(isConflictError(error) ? '这段对话已在其他位置更新，请刷新后重试。' : requestErrorMessage(error, '重命名失败。'))
      return false
    }
  }, [canMutateChat, refreshPinnedChats, saveCurrent, upsertSummary, writeTitle])

  const archiveChat = useCallback(async (id: string, archived: boolean): Promise<boolean> => {
    if (busyRef.current) return false
    if (!canMutateChat(id)) return false
    if (id === chatIdRef.current) {
      const previous = chatArchivedRef.current
      writeArchived(archived)
      const saved = await (saveQueueRef.current?.schedule(saveCurrent) ?? Promise.resolve(false))
      if (!saved) writeArchived(previous)
      await refreshChats()
      if (saved) await refreshPinnedChats()
      return saved
    }
    const tokenNow = tokenRef.current
    if (!tokenNow) return false
    try {
      const { chat } = await api.aiChat(tokenNow, id)
      const normalized = normalizeChat(chat)
      const { chat: updated } = await api.updateAiChat(tokenNow, id, {
        version: normalized.version,
        title: normalized.title,
        archived,
        mode: normalized.mode,
        // Same reason as a rename: archiving must not clear the mode.
        studyMode: normalized.studyMode === true,
        messages: messagesForPersistence(normalized.messages),
        versions: versionsForPersistence(normalized.versions),
      })
      setChatsError('')
      upsertSummary(chatSummary(updated))
      await refreshPinnedChats()
      return true
    } catch (error) {
      setChatsError(isConflictError(error) ? '这段对话已在其他位置更新，请刷新后重试。' : requestErrorMessage(error, '归档操作失败。'))
      return false
    }
  }, [canMutateChat, refreshChats, refreshPinnedChats, saveCurrent, upsertSummary, writeArchived])

  /**
   * Pin or unpin one chat on its own write path.
   *
   * Deliberately outside the save lane: a pin never rewrites the transcript, so
   * it stays safe while a draft is open or an answer is streaming, and it cannot
   * disturb the pending save. Only one pin is in flight at a time. The reply is
   * merged into the cached row it names and nowhere else — a search result the
   * pin excludes is never reinserted — then the list is refreshed through the
   * existing last-request sequencing, which also fixes the row set when a newly
   * pinned chat moves across the page limit. A reply that outlives a sign-out or
   * account switch is ignored.
   */
  const pinChat = useCallback(async (id: string, pinned: boolean): Promise<boolean> => {
    const tokenNow = tokenRef.current
    const userNow = userIdRef.current
    if (!id || !tokenNow || !userNow) return false
    if (pinPendingRef.current) return false
    const sessionKey = sessionKeyRef.current
    pinPendingRef.current = { id, sessionKey }
    setPinningChatId(id)
    try {
      const result = await api.setAiChatPinned(tokenNow, id, pinned)
      if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return false
      // The reply is authoritative for this row; remember it so a slower write
      // echo from before the pin cannot clear the value again.
      const pinnedAt = typeof result?.pinnedAt === 'string' && result.pinnedAt ? result.pinnedAt : null
      pinnedAtOverridesRef.current.set(id, pinnedAt)
      const knownSummary = chats.find((chat) => chat.id === id) ?? pinnedChats.find((chat) => chat.id === id)
      setPinnedChats((current) => {
        if (!pinnedAt) return current.filter((chat) => chat.id !== id)
        if (!knownSummary || knownSummary.archived) return current
        const summary: AiChatSummary = { ...knownSummary, pinnedAt }
        return sortChatSummaries([summary, ...current.filter((chat) => chat.id !== id)])
      })
      setChats((current) => {
        if (!current.some((chat) => chat.id === id)) return current
        return sortChatSummaries(current.map((chat) => chat.id === id ? { ...chat, pinnedAt } : chat))
      })
      setChatsError('')
      await refreshChats()
      await refreshPinnedChats()
      return true
    } catch (error) {
      if (sessionKeyRef.current !== sessionKey || userIdRef.current !== userNow) return false
      setChatsError(requestErrorMessage(error, pinned ? '置顶失败，请稍后重试。' : '取消置顶失败，请稍后重试。'))
      return false
    } finally {
      const pending = pinPendingRef.current
      if (pending && pending.id === id && pending.sessionKey === sessionKey) {
        pinPendingRef.current = null
        setPinningChatId(null)
      }
    }
  }, [chats, pinnedChats, refreshChats, refreshPinnedChats])

  const deleteChat = useCallback(async (id: string): Promise<boolean> => {
    if (busyRef.current) return false
    const tokenNow = tokenRef.current
    if (!tokenNow) return false
    const active = id === chatIdRef.current
    if (active) saveQueueRef.current?.reset()
    try {
      await api.deleteAiChat(tokenNow, id)
      setChatsError('')
      composerDraftStore.write({ chatId: id, projectId: null }, '')
      pinnedAtOverridesRef.current.delete(id)
      setChats((current) => current.filter((chat) => chat.id !== id))
      if (active) clearConversation()
      await refreshPinnedChats()
      return true
    } catch (error) {
      setChatsError(requestErrorMessage(error, '删除对话失败。'))
      return false
    }
  }, [clearConversation, composerDraftStore, refreshPinnedChats])

  const editAndReanswer = useCallback(async (messageId: string, text: string): Promise<boolean> => {
    const content = text.trim()
    if (!content || busyRef.current || chatLoading) return false
    if (!activeChatOwnedRef.current) return false
    if (content.length > service.limits.messageChars) return false
    const current = messagesRef.current
    const index = current.findIndex((message) => message.id === messageId && message.role === 'user')
    if (index < 0) return false
    const replyQuote = normalizeAiReplyQuote(current[index]?.replyQuote)
    const originalAnswer = current[index + 1]
    const writingMode = originalAnswer?.role === 'assistant' && originalAnswer.presentation === 'writing'
    const editMode: AiMode = replyQuote || writingMode ? 'chat' : modeRef.current
    const editFiles = current[index]?.files ?? []
    const updated: AiMessage = { ...current[index]!, content }
    const assistantMessage: AiMessage = {
      id: newAiId(),
      role: 'assistant',
      content: '',
      kind: editMode === 'image' ? 'image' : 'text',
      status: 'streaming',
      resolvedMode: editMode === 'auto' ? undefined : editMode,
    }
    const options: AiRequestOptions = {}
    if (writingMode) options.writingMode = true
    if (replyQuote) options.replyQuote = replyQuote
    if (editMode === 'image') {
      const raster = editFiles.length === 1 && isRasterFile(editFiles[0]!) ? editFiles[0]! : null
      if (raster && service.imageEditAvailable) options.fileIds = [raster.id]
      else if (!service.imageAvailable) return false
      // The answer this user turn originally got may have recorded the pixel
      // size it was generated at; an explicit image re-answer keeps that shape.
      const originalAnswer = current[index + 1]
      if (originalAnswer?.role === 'assistant' && originalAnswer.imageSize) {
        options.imageSize = originalAnswer.imageSize
      }
    }
    // Only a text/auto re-answer carries study mode; an explicit image turn has
    // nothing to read and must omit it.
    if (editMode !== 'image') options.studyMode = studyModeRef.current
    if (editMode !== 'image' && service.toolsAvailable) {
      const ids = fileIdsFor(editFiles)
      if (ids.length) options.fileIds = ids
      // The edited turn's own attachment is what the image classifier may act
      // on; the helper only nominates it when that same sole raster is the one
      // id this request carries, so no earlier turn's files are borrowed.
      const autoEditFileId = autoEditFileIdFor(editMode, editFiles, options.fileIds, false, service)
      if (autoEditFileId) options.autoEditFileId = autoEditFileId
    }
    // An automatic re-answer of a turn that attached nothing may offer the
    // picture its immediately preceding assistant turn produced. The prefix ends
    // at the edited user message, so only that one message can supply it; an own
    // attachment above already owns the turn, and a context image never travels
    // beside file ids.
    if (editMode === 'auto' && !editFiles.length
      && service.available && (service.imageEditAvailable || service.toolsAvailable)) {
      const imageContext = imageContextFrom(current.slice(0, index), temporaryRef.current)
      if (imageContext) options.imageContext = imageContext
    }
    if (editMode === 'auto' && options.fileIds?.length && !options.autoEditFileId) assistantMessage.resolvedMode = 'chat'
    const next = [...current.slice(0, index), updated, assistantMessage]
    // A temporary draft keeps its inline generated images in the snapshot so a
    // later explicit conversion can still carry them; stored history does not.
    writeVersions(pushVersion(versionsRef.current, current, temporaryRef.current))
    if (!chatIdRef.current) writeTitle(titleFromMessages(next))
    writeViewingVersion(null)
    replaceMessages(next)
    queueSave()
    void beginRequest(trimmedHistory(next, service.limits), editMode, assistantMessage.id, options)
    return true
  }, [beginRequest, chatLoading, queueSave, replaceMessages, service, writeTitle, writeVersions])

  const regenerate = useCallback(async (messageId: string): Promise<boolean> => {
    if (busyRef.current || chatLoading || savingTemporaryRef.current) return false
    if (!activeChatOwnedRef.current) return false
    const current = messagesRef.current
    const index = current.findIndex((message) => message.id === messageId && message.role === 'assistant')
    if (index < 0) return false
    const prefix = current.slice(0, index)
    const reversedPrefix = [...prefix].reverse()
    const original = reversedPrefix.find((message) => message.role === 'user')
    if (!original) return false
    const target = current[index]
    const writingMode = target?.presentation === 'writing'
    const automaticSearchReplay = target?.searchKind === 'automatic'
    const manualSearchReplay = target?.searchKind === 'manual'
    if ((automaticSearchReplay || manualSearchReplay) && !service.toolsAvailable) {
      throw new AiClientError('AI_TOOLS_UNAVAILABLE', '当前未启用联网搜索，原回答仍可查看。')
    }
    const options: AiRequestOptions = {}
    const replyQuote = automaticSearchReplay ? undefined : normalizeAiReplyQuote(original.replyQuote)
    if (writingMode) options.writingMode = true
    if (replyQuote) options.replyQuote = replyQuote
    if (manualSearchReplay) options.webSearch = true
    const savedImageSize = target?.kind === 'image' ? target.imageSize : undefined
    const replayedEdit = target?.kind === 'image' && target.imageAction === 'edit'
    const replayedGeneration = target?.kind === 'image' && target.imageAction === 'generate'
    // Preserve a known image operation. For other auto turns without attachments,
    // consider only the image immediately preceding the original user message.
    const imageContext = !automaticSearchReplay && !manualSearchReplay && !replyQuote && !replayedEdit && !replayedGeneration && !savedImageSize && modeRef.current === 'auto' && !original.files?.length
      && service.available && (service.imageEditAvailable || service.toolsAvailable)
      ? imageContextFrom(prefix.slice(0, prefix.lastIndexOf(original)), temporaryRef.current)
      : undefined
    const requestedMode: AiMode = automaticSearchReplay
      ? 'auto'
      : replayedEdit
      ? 'image'
      : replyQuote || manualSearchReplay || writingMode
      ? 'chat'
      : savedImageSize || replayedGeneration
      ? 'image'
      : imageContext ? 'auto' : (target?.resolvedMode || modeRef.current)
    if (replayedEdit) {
      if (!service.imageEditAvailable) {
        throw new AiClientError('AI_IMAGE_EDIT_UNAVAILABLE', '图片编辑服务尚未启用。')
      }
      const replay = target.imageEditReplay
      if (replay?.masked) {
        const mask = editMasksRef.current.get(messageId)
        if (!mask) {
          throw new AiClientError('AI_IMAGE_EDIT_MASK_MISSING', '这次编辑使用了圈选。请在原图上重新圈选后再编辑。')
        }
        options.imageEditMask = mask
      }
      if (replay?.source === 'asset') {
        options.imageEditAssetId = replay.id
      } else if (replay?.source === 'upload') {
        options.fileIds = [replay.id]
      } else if (replay?.source === 'previous') {
        const previous = prefix.slice(0, prefix.lastIndexOf(original)).find((message) => message.id === replay.id)
        const source = previous ? imageContextFrom([previous], temporaryRef.current) : undefined
        if (source && 'assetId' in source) options.imageEditAssetId = source.assetId
        else if (source) options.imageContext = source
      }
      if (!options.imageEditAssetId && !options.fileIds && !options.imageContext) {
        throw new AiClientError('AI_IMAGE_EDIT_SOURCE_MISSING', '这次编辑缺少可重用的原图记录。请选择原图后再编辑。')
      }
      if (savedImageSize) options.imageSize = savedImageSize
    } else if (requestedMode === 'image') {
      // An answer that actually produced an image is edited from exactly the
      // raster its own user turn attached. Nothing earlier is inherited: a
      // history-wide fallback could re-edit a picture this turn never mentioned.
      // A recorded generation selects no raster at all: it is sent as a plain
      // generation, whatever its user turn happened to attach.
      const raster = !replayedGeneration && original.files?.length === 1 && isRasterFile(original.files[0]!)
        ? original.files[0]!
        : null
      if (raster) {
        if (!service.imageEditAvailable) return false
        options.fileIds = [raster.id]
      } else if (!service.imageAvailable) {
        return false
      }
      if (savedImageSize) options.imageSize = savedImageSize
    }
    // A replayed text/auto turn keeps the conversation's study mode as it is
    // now, exactly like a fresh send; an explicit image replay omits it.
    if (requestedMode !== 'image') options.studyMode = studyModeRef.current
    if (requestedMode !== 'image' && service.toolsAvailable) {
      // A context image is the whole input of this turn: the server accepts it
      // alone, so inherited ids from an earlier turn are never added beside it.
      if (!imageContext) {
        const latestUser = automaticSearchReplay
          ? undefined
          : reversedPrefix.find((message) => message.role === 'user' && message.files?.length)
        const ids = fileIdsFor(latestUser?.files ?? [])
        if (ids.length) options.fileIds = ids
        // Re-classification may nominate only the one raster the turn's own user
        // message attached, and only while that same file is the single id this
        // request actually carries; inherited context or a carried-over earlier
        // turn therefore never turns a regenerate into an edit.
        const autoEditFileId = autoEditFileIdFor(
          requestedMode,
          original.files ?? [],
          options.fileIds,
          false,
          service,
        )
        if (autoEditFileId) options.autoEditFileId = autoEditFileId
      }
    }
    if (imageContext) options.imageContext = imageContext
    const assistantMessage: AiMessage = {
      id: newAiId(),
      role: 'assistant',
      content: '',
      kind: requestedMode === 'image' ? 'image' : 'text',
      status: 'streaming',
      resolvedMode: requestedMode === 'auto'
        ? (options.fileIds?.length && !options.autoEditFileId ? 'chat' : undefined)
        : requestedMode,
    }
    writeVersions(pushVersion(versionsRef.current, current, temporaryRef.current))
    writeViewingVersion(null)
    replaceMessages([...prefix, assistantMessage])
    queueSave()
    await beginRequest(trimmedHistory(prefix, service.limits), requestedMode, assistantMessage.id, options)
    return true
  }, [beginRequest, chatLoading, queueSave, replaceMessages, service, writeVersions])

  const branchChat = useCallback(async (messageId: string): Promise<boolean> => {
    if (busyRef.current || chatLoading) return false
    if (saveStateRef.current === 'error' || saveStateRef.current === 'conflict') return false
    // Branching writes a stored chat; a temporary draft must be saved explicitly.
    if (temporaryRef.current) return false
    const current = messagesRef.current
    const index = current.findIndex((message) => message.id === messageId)
    if (index < 0) return false
    const tokenNow = tokenRef.current
    if (!tokenNow) return false
    const saved = await flushSaves()
    if (!saved) return false
    const sessionKey = sessionKeyRef.current
    const priorSaveState: AiChatSaveState = saveStateRef.current === 'saving' ? 'saved' : saveStateRef.current
    const prefix = current.slice(0, index + 1)
    // A shared chat can still be branched, but only its text travels: another
    // author's attachments and generated art are not this caller's to copy.
    const branchPrefix = activeChatOwnedRef.current ? prefix : sharedBranchMessages(prefix)
    if (!branchPrefix.some((message) => !!message.content.trim())) return false
    setChatLoading(true)
    setSaveState('saving')
    setSaveError('')
    try {
      const { chat } = await api.createAiChat(tokenNow, {
        title: branchTitle(titleFromMessages(branchPrefix)),
        mode: modeRef.current,
        // A branch is cut from this conversation, so it keeps its study mode.
        studyMode: studyModeRef.current,
        messages: messagesForPersistence(branchPrefix),
        versions: [],
        // A branch starts in the same project as the chat it was cut from.
        ...(projectIdRef.current ? { projectId: projectIdRef.current } : {}),
      })
      if (sessionKeyRef.current !== sessionKey) return false
      applyChat(chat)
      upsertSummary(chatSummary(chat))
      setSaveState('saved')
      return true
    } catch (error) {
      if (sessionKeyRef.current !== sessionKey) return false
      setSaveState(priorSaveState)
      setSaveError('')
      setChatsError(requestErrorMessage(error, '新建分支失败，请稍后重试。'))
      return false
    } finally {
      if (sessionKeyRef.current === sessionKey) setChatLoading(false)
    }
  }, [applyChat, chatLoading, flushSaves, upsertSummary])

  const loadImageAsset = useCallback(async (image: AiImage, signal: AbortSignal) => {
    const tokenNow = tokenRef.current
    if (!tokenNow || !image.assetId) throw new Error('插图已不可用。')
    return fetchAiChatAsset(tokenNow, image.assetId, signal)
  }, [])

  const downloadImage = useCallback((image: AiImage, prompt: string) => {
    return downloadAiImage(image, prompt, tokenRef.current)
  }, [])

  const uploadFile = useCallback(async (name: string, base64: string, signal?: AbortSignal) => {
    const tokenNow = tokenRef.current
    if (!tokenNow) throw new AiClientError('UNAUTHENTICATED', '登录状态已过期，请重新登录。')
    // Temporary drafts never upload private attachments to the server: the
    // bytes are staged in RAM under the same metadata shape a durable upload
    // returns, so the composer and a later explicit save treat them alike.
    if (temporaryRef.current) {
      if (signal?.aborted) throw new AiClientError('AI_CANCELLED', '上传已取消。')
      return temporaryFileStore.add(name, base64)
    }
    const { file } = await api.uploadAiFile(tokenNow, { name, base64 }, signal)
    return file
  }, [temporaryFileStore])

  const loadFile = useCallback(async (file: AiFileMetadata, signal?: AbortSignal): Promise<Blob> => {
    // A staged attachment never left the tab, so its bytes come from RAM even
    // when the draft that referenced it is gone or the session has ended.
    if (temporaryRef.current && temporaryFileStore.metadata(file.id)) {
      return stagedFileBlob(temporaryFileStore, file)
    }
    const tokenNow = tokenRef.current
    if (!tokenNow) throw new AiClientError('UNAUTHENTICATED', '登录状态已过期，请重新登录。')
    return fetchAiFileBlob(tokenNow, file, signal)
  }, [temporaryFileStore])

  const downloadFile = useCallback(async (file: AiFileMetadata) => {
    // A staged attachment never left the tab, so it downloads from RAM even
    // when the draft that referenced it is gone or the session has ended.
    if (temporaryRef.current && temporaryFileStore.metadata(file.id)) {
      downloadStagedFile(temporaryFileStore, file)
      return
    }
    const tokenNow = tokenRef.current
    if (!tokenNow) throw new AiClientError('UNAUTHENTICATED', '登录状态已过期，请重新登录。')
    await downloadAiFile(tokenNow, file)
  }, [temporaryFileStore])

  const discardStagedFile = useCallback((id: string): void => {
    // The store refuses to drop a body a sent turn still references; that
    // refusal is intentional, so nothing is compensated here.
    temporaryFileStore.discard(id)
  }, [temporaryFileStore])

  // Sign-out, account switching, or boot completion resets the surface and
  // restores the last open chat (or a blank conversation) from the API.
  useEffect(() => {
    tokenRef.current = token
    userIdRef.current = userId
    const sessionKey = token + '\u0000' + (userId ?? '')
    sessionKeyRef.current = sessionKey
    // A different account owns a different draft; never reuse its import id,
    // and never keep its staged attachment bytes in memory.
    temporaryImportRef.current = null
    temporaryFileStore.clear()
    const bootId = bootIdRef.current + 1
    bootIdRef.current = bootId
    // A signed-in session starts from the supplied preferences; a sign-out or a
    // guest stays neutral, so no previous account's preference survives.
    const signedIn = !!token && !!userId
    const preferredMode = signedIn ? defaultsRef.current.mode : 'auto'
    const preferredModel = signedIn && defaultsRef.current.model ? defaultsRef.current.model : null

    statusRequestIdRef.current += 1
    chatsRequestIdRef.current += 1
    chatLoadIdRef.current += 1
    requestIdRef.current += 1
    controllerRef.current?.abort()
    controllerRef.current = null
    retryRef.current = null
    busyRef.current = false
    setBusy(false)
    setPhase('idle')
    setImageGenerating(false)
    clearImagePreview()
    setMemoryUpdateMessageIds([])
    setMemoryUpdates({})
    setCanRetry(false)
    writeMode(preferredMode)
    // The previous account's or conversation's study mode must not leak into
    // the next session; the boot restore re-applies it from the loaded chat.
    writeStudyMode(false)
    replaceMessages([])
    writeChatId(null)
    writeVersion(0)
    writeTitle('')
    writeArchived(false)
    // The previous account's shared transcript is gone; the next boot starts
    // from an owned (or not yet loaded) conversation.
    writeOwnership(true)
    writeVersions([])
    writeViewingVersion(null)
    setSaveState('idle')
    setSaveError('')
    setChats([])
    setChatsLoading(false)
    setChatsError('')
    // Projects, their pending mutation, and their confirmed scopes all belong to
    // the previous account; none of them may leak into the next session.
    projectsRequestIdRef.current += 1
    pinnedChatsRequestIdRef.current += 1
    setPinnedChats([])
    projectPendingRef.current = null
    projectOverridesRef.current.clear()
    projectIdRef.current = null
    setProjectIdState(null)
    setProjects([])
    setProjectsLoading(false)
    setProjectsError('')
    // A pending pin belonged to the previous session, and the pin values this
    // tab confirmed describe rows the next account does not own.
    pinPendingRef.current = null
    setPinningChatId(null)
    pinnedAtOverridesRef.current.clear()
    editMasksRef.current.clear()
    historyArchivedRef.current = false
    setHistoryArchivedState(false)
    setChatLoading(false)
    setTemporary(false)
    setTemporaryPersonalizedState(false)
    temporaryPersonalizedRef.current = false
    saveEpochRef.current += 1
    saveQueueRef.current?.reset()
    setService(EMPTY_SERVICE)
    chatModelChoiceRef.current = preferredModel
    setChatModelChoiceState(preferredModel)
    if (!token || !userId) return

    const activeToken = token
    const activeUserId = userId
    void refreshStatus()
    void refreshProjects()
    setChatLoading(true)
    setChatsLoading(true)
    void (async () => {
      try {
        const { chats: list } = await api.aiChats(activeToken, '', false)
        if (bootIdRef.current !== bootId || sessionKeyRef.current !== sessionKey) return
        adoptChatList(Array.isArray(list) ? list : [])
        setChatsLoading(false)
        const last = readLastChatId(activeUserId)
        if (!last) {
          clearConversation()
          return
        }
        try {
          const { chat } = await api.aiChat(activeToken, last)
          if (bootIdRef.current !== bootId || sessionKeyRef.current !== sessionKey) return
          applyChat(chat)
        } catch {
          if (bootIdRef.current !== bootId || sessionKeyRef.current !== sessionKey) return
          clearConversation()
          setChatsError('无法载入上次打开的对话。')
        }
      } catch (error) {
        if (bootIdRef.current !== bootId || sessionKeyRef.current !== sessionKey) return
        setChatsError(requestErrorMessage(error, '无法载入对话记录。'))
        setChatsLoading(false)
      } finally {
        if (bootIdRef.current === bootId) setChatLoading(false)
      }
    })()

    return () => {
      statusRequestIdRef.current += 1
      bootIdRef.current += 1
      chatsRequestIdRef.current += 1
      projectsRequestIdRef.current += 1
      chatLoadIdRef.current += 1
    }
  }, [
    adoptChatList, applyChat, clearConversation, clearImagePreview, refreshProjects, refreshStatus, replaceMessages, setTemporary,
    temporaryFileStore, token, userId, writeArchived, writeChatId, writeMode, writeOwnership, writeStudyMode, writeTitle,
    writeVersion, writeVersions,
  ])

  useEffect(() => {
    saveStateRef.current = saveState
  }, [saveState])

  useEffect(() => {
    if (viewingVersionId && !versions.some((version) => version.id === viewingVersionId)) {
      writeViewingVersion(null)
    }
  }, [versions, viewingVersionId, writeViewingVersion])

  useEffect(() => () => {
    controllerRef.current?.abort()
    saveQueueRef.current?.reset()
  }, [])

  const viewingVersion = viewingVersionId
    ? versions.find((version) => version.id === viewingVersionId) || null
    : null
  const versionIndex = viewingVersion ? versions.indexOf(viewingVersion) : versions.length
  const displayMessages = viewingVersion ? viewingVersion.messages : messages
  const composerDraft = composerCanUse && sessionKeyRef.current === composerSession
    ? temporary ? temporaryComposerDraft : composerDraftStore.read(composerScope)
    : ''

  return {
    messages,
    displayMessages,
    composerDraft,
    setComposerDraft,
    hasComposerDraft,
    mode,
    setMode,
    studyMode,
    setStudyMode,
    chatModel,
    setChatModel,
    service,
    busy,
    phase,
    imageGenerating,
    imagePreview,
    memoryUpdateMessageIds,
    memoryUpdates,
    canRetry,
    send,
    openVoiceConversation,
    stop,
    retry,
    refreshStatus,
    chats,
    chatsLoading,
    chatsError,
    historyArchived,
    setHistoryArchived,
    refreshChats,
    projects,
    pinnedChats,
    projectId,
    projectsLoading,
    projectsError,
    refreshProjects,
    refreshPinnedChats,
    pinProject,
    selectProject,
    saveProject,
    deleteProject,
    moveChatToProject,
    selectChat,
    newChat,
    activeChatId,
    chatTitle,
    chatArchived,
    chatVersion,
    chatLoading,
    activeChatOwned,
    activeChatOwnerName,
    temporary,
    temporaryPersonalized,
    startTemporaryChat,
    setTemporaryPersonalized,
    discardTemporaryChat,
    saveTemporaryChat,
    versions,
    viewingVersionId,
    viewingVersion,
    versionIndex,
    versionCount: versions.length + 1,
    viewVersion,
    stepVersion,
    restoreViewedVersion,
    saveState,
    saveError,
    retrySave,
    saveAsCopy,
    reloadActiveChat,
    renameChat,
    archiveChat,
    pinChat,
    pinningChatId,
    deleteChat,
    editAndReanswer,
    regenerate,
    branchChat,
    updateWritingDraft,
    loadImageAsset,
    downloadImage,
    uploadFile,
    loadFile,
    downloadFile,
    discardStagedFile,
  }
}
