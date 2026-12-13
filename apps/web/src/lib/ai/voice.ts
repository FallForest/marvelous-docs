import { API, request } from '../api'

/** Public status returned by the same-origin voice route. */
export type AiVoiceStatus = {
  available: boolean
  model: string | null
}

export type AiVoiceConnectionState =
  | 'idle'
  | 'requesting-microphone'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed'

export type AiVoiceCaptionRole = 'user' | 'assistant'

/**
 * A bounded caption update. Deltas are incremental; `final` events carry the
 * complete transcript for that side of the turn.
 */
export type AiVoiceCaption = {
  role: AiVoiceCaptionRole
  text: string
  final: boolean
  itemId: string | null
  responseId: string | null
}

/** A finalized, nonempty utterance kept for the next chat turn. */
export type AiVoiceTranscriptEntry = {
  role: 'user' | 'assistant'
  text: string
}

export type AiVoiceSessionCallbacks = {
  onStateChange?: (state: AiVoiceConnectionState) => void
  onCaption?: (caption: AiVoiceCaption) => void
  onError?: (message: string) => void
  /** Autoplay was refused; the UI should offer an explicit play button. */
  onPlaybackBlocked?: () => void
  onPlaybackStarted?: () => void
  /** The channel is usable and the seed history has been sent. */
  onReadyChange?: (ready: boolean) => void
  /** A model response is in flight; text input must wait for it. */
  onResponsePendingChange?: (pending: boolean) => void
}

export type AiVoiceSessionOptions = AiVoiceSessionCallbacks & {
  token: string
  /** Recent chat turns seeded into the Realtime conversation on connect. */
  history?: readonly AiVoiceTranscriptEntry[]
}

export type AiVoiceSupport = {
  supported: boolean
  reason: string
}

export class AiVoiceError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AiVoiceError'
    this.code = code
  }
}

const MAX_OFFER_CHARS = 48 * 1024
const MAX_ANSWER_CHARS = 96 * 1024
const MAX_CONNECT_RESPONSE_BYTES = 256 * 1024
const MAX_EVENT_CHARS = 64 * 1024
const MAX_CAPTION_CHARS = 8 * 1024
const MAX_TRANSCRIPT_ENTRIES = 64
const MAX_HISTORY_ENTRIES = 12
const MAX_HISTORY_TEXT_CHARS = 2 * 1024
const MAX_TRANSCRIPT_TEXT_CHARS = 8 * 1024
const MAX_ITEM_IDS = 256
/** Provider item ids are at most 32 chars of `[A-Za-z0-9_-]`. */
const ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
/** Response ids are longer than item ids but still opaquely bounded. */
const RESPONSE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
/** Shown instead of raw provider text; never carries diagnostics. */
const GENERIC_VOICE_ERROR = '语音服务暂时不可用，请稍后重试。'
const ICE_GATHERING_TIMEOUT_MS = 4_000
/** How long a text-injected response may stay unanswered before unlocking. */
const RESPONSE_PENDING_TIMEOUT_MS = 30_000

/** An item's place in conversation order, with its final text once known. */
type TranscriptSlot = {
  role: AiVoiceCaptionRole
  text: string
  itemId: string | null
  /** Response that produced an assistant final; user turns never set it. */
  responseId: string | null
}

/**
 * Voice needs a secure context, WebRTC, and real microphone capture. There is
 * intentionally no SpeechRecognition fallback: captions come from the provider's
 * Realtime events, not from browser speech APIs.
 */
export function getAiVoiceSupport(): AiVoiceSupport {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { supported: false, reason: '语音对话只能在浏览器中使用。' }
  }
  if (!window.isSecureContext) {
    return { supported: false, reason: '语音对话需要 HTTPS 安全连接（本机 localhost 除外）。' }
  }
  if (typeof window.RTCPeerConnection !== 'function') {
    return { supported: false, reason: '当前浏览器不支持 WebRTC，无法使用语音对话。' }
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return { supported: false, reason: '当前浏览器无法访问麦克风，请更换现代浏览器后重试。' }
  }
  return { supported: true, reason: '' }
}

export function isAiVoiceSupported(): boolean {
  return getAiVoiceSupport().supported
}

/** Fetch the opt-in availability flag. Never carries a provider key. */
export async function fetchAiVoiceStatus(token: string, signal?: AbortSignal): Promise<AiVoiceStatus> {
  const value = await request<unknown>('/ai/voice/status', token, {
    signal,
    cache: 'no-store',
  })
  const record = asRecord(value)
  if (!record || typeof record.available !== 'boolean') {
    throw new AiVoiceError('VOICE_STATUS_INVALID', '语音服务状态无法识别。')
  }
  return {
    available: record.available,
    model: record.available && typeof record.model === 'string' ? record.model : null,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError'
}

function abortedError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortedError()
}

function isBoundedSdp(value: string, maxChars: number): boolean {
  return value.length <= maxChars && /^v=0(?:\r\n|\n)/.test(value)
}

function stopStream(stream: MediaStream | null): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    track.enabled = false
    track.stop()
  }
}

/** Bounded text that preserves internal formatting; anything that is not a string becomes empty. */
function boundedText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, maxChars)
}

/** Fixed-capacity insertion-ordered id set; the oldest id is evicted first. */
class RecentIds {
  private readonly ids = new Set<string>()
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  has(id: string): boolean {
    return this.ids.has(id)
  }

  add(id: string): void {
    if (this.ids.has(id)) return
    this.ids.add(id)
    if (this.ids.size <= this.limit) return
    const oldest = this.ids.values().next()
    if (!oldest.done) this.ids.delete(oldest.value)
  }

  clear(): void {
    this.ids.clear()
  }
}

function normalizeHistory(history: readonly AiVoiceTranscriptEntry[] | undefined): AiVoiceTranscriptEntry[] {
  if (!Array.isArray(history)) return []
  const entries: AiVoiceTranscriptEntry[] = []
  for (const value of history) {
    const entry = asRecord(value)
    const role = entry?.role
    if (role !== 'user' && role !== 'assistant') continue
    const text = boundedText(entry?.text, MAX_HISTORY_TEXT_CHARS)
    if (text) entries.push({ role, text })
  }
  return entries.slice(-MAX_HISTORY_ENTRIES)
}

/** Client-side item ids must fit the provider's 32 character id limit. */
function createClientItemId(): string | null {
  const id = 'chat_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
  return ITEM_ID_PATTERN.test(id) ? id : null
}

/** Provider ids are opaque; keep only bounded, well-shaped ones. */
function readItemId(value: unknown): string | null {
  return typeof value === 'string' && ITEM_ID_PATTERN.test(value) ? value : null
}

/** Response ids are read from `response.*` payloads, not from item ids. */
function readResponseId(value: unknown): string | null {
  return typeof value === 'string' && RESPONSE_ID_PATTERN.test(value) ? value : null
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new AiVoiceError('VOICE_INVALID_RESPONSE', '语音服务返回了异常数据。')
  }
  if (!response.body) return ''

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
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new AiVoiceError('VOICE_INVALID_RESPONSE', '语音服务返回了异常数据。')
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    try { reader.releaseLock() } catch { /* already cancelled */ }
  }
}

function serverErrorMessage(payload: unknown): string {
  const record = asRecord(payload)
  const error = asRecord(record?.error)
  const message = typeof error?.message === 'string'
    ? error.message
    : typeof record?.message === 'string' ? record.message : ''
  return message ? message.slice(0, 240) : '语音服务暂时不可用，请稍后重试。'
}

/** Exchange the offer with our own server; the provider key never reaches the browser. */
async function exchangeSdp(token: string, offer: string, signal: AbortSignal): Promise<string> {
  let response: Response
  try {
    response = await fetch(API + '/api/v1/ai/voice/connect', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ sdp: offer }),
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    })
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw abortedError()
    throw new AiVoiceError('VOICE_NETWORK', '无法连接语音服务，请检查网络后重试。')
  }

  let text: string
  try {
    text = await readBoundedText(response, MAX_CONNECT_RESPONSE_BYTES)
  } catch (error) {
    if (signal.aborted) throw abortedError()
    if (error instanceof AiVoiceError) throw error
    throw new AiVoiceError('VOICE_INVALID_RESPONSE', '语音服务返回了异常数据。')
  }

  let payload: unknown
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    throw new AiVoiceError('VOICE_INVALID_RESPONSE', '语音服务返回了异常数据。')
  }

  if (!response.ok) {
    throw new AiVoiceError('VOICE_CONNECT_FAILED', serverErrorMessage(payload))
  }
  const record = asRecord(payload)
  if (!record || typeof record.sdp !== 'string' || !isBoundedSdp(record.sdp, MAX_ANSWER_CHARS)) {
    throw new AiVoiceError('VOICE_INVALID_RESPONSE', '语音服务返回的 SDP answer 无效。')
  }
  return record.sdp
}

function waitForIceGathering(pc: RTCPeerConnection, signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let settled = false
    let timer = 0
    const cleanup = () => {
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', check)
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (aborted: boolean) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) reject(abortedError())
      else resolve()
    }
    const check = () => {
      if (pc.iceGatheringState === 'complete') finish(false)
    }
    const onAbort = () => finish(true)

    timer = window.setTimeout(() => finish(false), timeoutMs)
    pc.addEventListener('icegatheringstatechange', check)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) finish(true)
    else if (pc.iceGatheringState === 'complete') finish(false)
  })
}

/**
 * One explicit WebRTC voice call.
 *
 * `start()` is the only method that requests the microphone. Captions and call
 * state are surfaced through callbacks and are never persisted by this module.
 */
export class AiVoiceSession {
  private readonly token: string
  private readonly callbacks: AiVoiceSessionCallbacks
  private state: AiVoiceConnectionState = 'idle'
  private muted = false
  private starting = false
  private failed = false
  private releasing = false
  private runId = 0
  private abort: AbortController | null = null
  private pc: RTCPeerConnection | null = null
  private channel: RTCDataChannel | null = null
  private localStream: MediaStream | null = null
  private remoteAudio: HTMLAudioElement | null = null
  private remoteTrack: MediaStreamTrack | null = null
  private remoteTrackEnded: (() => void) | null = null

  private readonly history: AiVoiceTranscriptEntry[]
  /** Conversation item order; entries hold their place before text arrives. */
  private slots: TranscriptSlot[] = []
  /** Client item ids of seeded history turns; never part of the transcript. */
  private readonly historyItemIds = new RecentIds(MAX_ITEM_IDS)
  /** Provider/client ids already placed in item order (or known history). */
  private readonly seenItemIds = new RecentIds(MAX_ITEM_IDS)
  /** Final captions already recorded, as `role:itemId`. */
  private readonly finalizedIds = new RecentIds(MAX_ITEM_IDS)
  /** Assistant items that produced audio transcript text. */
  private readonly transcriptItemIds = new RecentIds(MAX_ITEM_IDS)
  /** Responses that finished successfully; only their finals may surface. */
  private readonly completedResponseIds = new RecentIds(MAX_ITEM_IDS)
  /** Unsettled assistant finals, in order, so stale ones stay bounded. */
  private deferredAssistantSlots: TranscriptSlot[] = []
  /** Peer reports connected (or is still settling an initial race). */
  private transportUp = false
  private channelOpen = false
  private ready = false
  private historySent = false
  private pending = false
  private pendingResponseId: string | null = null
  private pendingTimer = 0
  private lastError = ''

  constructor(options: AiVoiceSessionOptions) {
    this.token = options.token
    this.history = normalizeHistory(options.history)
    this.callbacks = {
      onStateChange: options.onStateChange,
      onCaption: options.onCaption,
      onError: options.onError,
      onPlaybackBlocked: options.onPlaybackBlocked,
      onPlaybackStarted: options.onPlaybackStarted,
      onReadyChange: options.onReadyChange,
      onResponsePendingChange: options.onResponsePendingChange,
    }
  }

  get connectionState(): AiVoiceConnectionState {
    return this.state
  }

  get isMuted(): boolean {
    return this.muted
  }

  private setState(next: AiVoiceConnectionState): void {
    if (this.state === next) return
    this.state = next
    this.callbacks.onStateChange?.(next)
  }

  private isCurrent(runId: number, abort: AbortController): boolean {
    return this.runId === runId && !abort.signal.aborted
  }

  /** Mute only the outgoing microphone track; model audio is unaffected. */
  setMuted(muted: boolean): boolean {
    this.muted = muted
    this.applyMicGate()
    return this.muted
  }

  /** Fresh snapshot of finalized utterances in conversation item order. */
  getTranscript(): AiVoiceTranscriptEntry[] {
    const entries: AiVoiceTranscriptEntry[] = []
    for (const slot of this.slots) {
      if (!slot.text) continue
      // A final from a cancelled/failed response is held back for good.
      if (slot.responseId && !this.completedResponseIds.has(slot.responseId)) continue
      entries.push({ role: slot.role, text: slot.text })
    }
    return entries
  }

  /**
   * Send typed text as a user turn and ask for a reply with the server's
   * defaults. Only valid once the channel is ready and no response is pending;
   * the echoed entry uses the client item id so provider events cannot
   * duplicate it.
   */
  sendText(text: string): boolean {
    const body = typeof text === 'string' ? text.trim() : ''
    if (!body) return false
    if (!this.isReady() || this.pending) return false
    const itemId = createClientItemId()
    if (!itemId) return false
    const payload = body.slice(0, MAX_TRANSCRIPT_TEXT_CHARS)
    if (!this.send({
      type: 'conversation.item.create',
      event_id: itemId,
      item: {
        id: itemId,
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: payload }],
      },
    })) return false

    this.seenItemIds.add(itemId)
    const caption: AiVoiceCaption = {
      role: 'user',
      text: boundedText(payload, MAX_CAPTION_CHARS),
      final: true,
      itemId,
      responseId: null,
    }
    if (this.recordFinal(caption, 'text')) this.callbacks.onCaption?.(caption)

    this.setPending(true, null)
    // The server applies its own default modalities; the echoed input above
    // did send, so only the reply request can fail here.
    if (!this.send({ type: 'response.create' })) {
      this.setPending(false, null)
      this.callbacks.onError?.(GENERIC_VOICE_ERROR)
    }
    return true
  }

  private isReady(): boolean {
    if (!this.ready || !this.channelOpen || !this.transportUp || this.releasing) return false
    const channel = this.channel
    return channel !== null && channel.readyState === 'open'
  }

  /**
   * The microphone stays disabled until the channel is usable and history has
   * been seeded, and is never re-enabled once the call starts closing.
   */
  private applyMicGate(): void {
    const stream = this.localStream
    if (!stream) return
    const enabled = this.isReady() && !this.muted
    for (const track of stream.getAudioTracks()) track.enabled = enabled
  }

  private setReady(ready: boolean): void {
    if (this.ready === ready) return
    this.ready = ready
    this.applyMicGate()
    this.callbacks.onReadyChange?.(ready)
  }

  /**
   * Peer state and data-channel open order are not guaranteed, so readiness is
   * recomputed from both rather than latched on whichever arrives first.
   */
  private refreshReady(): void {
    const channel = this.channel
    this.setReady(
      !this.releasing &&
        this.transportUp &&
        this.channelOpen &&
        this.historySent &&
        channel !== null &&
        channel.readyState === 'open',
    )
  }

  private setPending(pending: boolean, responseId: string | null): void {
    window.clearTimeout(this.pendingTimer)
    this.pendingTimer = 0
    const changed = this.pending !== pending
    this.pending = pending
    this.pendingResponseId = pending ? responseId : null
    if (pending) {
      // Bounded guard: a dropped `response.done` must not wedge text input.
      this.pendingTimer = window.setTimeout(() => {
        if (!this.pending) return
        this.pendingTimer = 0
        this.pending = false
        this.pendingResponseId = null
        this.callbacks.onResponsePendingChange?.(false)
      }, RESPONSE_PENDING_TIMEOUT_MS)
    }
    if (changed) this.callbacks.onResponsePendingChange?.(pending)
  }

  /** Send only while the data channel is open; false means nothing was sent. */
  private send(payload: Record<string, unknown>): boolean {
    const channel = this.channel
    if (!channel || channel.readyState !== 'open') return false
    try {
      channel.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  /**
   * Hold an item's place in conversation order before its final caption can
   * arrive, so a late transcript does not land at the end of the list.
   */
  private reserveItem(
    itemId: string | null,
    role: AiVoiceCaptionRole,
    previousItemId: string | null,
  ): void {
    if (!itemId || !ITEM_ID_PATTERN.test(itemId) || this.seenItemIds.has(itemId)) return
    this.seenItemIds.add(itemId)
    const slot: TranscriptSlot = { role, text: '', itemId, responseId: null }
    const at = previousItemId
      ? this.slots.findIndex((value) => value.itemId === previousItemId)
      : -1
    if (at >= 0) this.slots.splice(at + 1, 0, slot)
    else this.slots.push(slot)
    this.trimSlots()
  }

  /**
   * Store one finalized utterance. Repeated events for the same item, history
   * turns, and empty text are ignored; unknown items go last. Assistant finals
   * keep their response id so cancelled responses can be filtered later.
   */
  private recordFinal(
    caption: AiVoiceCaption,
    source: 'audio' | 'text',
    responseId: string | null = null,
  ): boolean {
    const text = boundedText(caption.text, MAX_TRANSCRIPT_TEXT_CHARS)
    if (!text) return false
    const itemId = caption.itemId
    if (itemId && this.historyItemIds.has(itemId)) return false
    if (itemId) {
      const key = caption.role + ':' + itemId
      if (this.finalizedIds.has(key)) return false
      this.finalizedIds.add(key)
    }
    const owner = caption.role === 'assistant' ? responseId : null
    const index = itemId
      ? this.slots.findIndex((value) => value.itemId === itemId)
      : -1
    if (index >= 0) {
      this.slots[index] = { role: caption.role, text, itemId, responseId: owner }
    } else {
      if (itemId) this.seenItemIds.add(itemId)
      this.slots.push({ role: caption.role, text, itemId, responseId: owner })
      this.trimSlots()
    }
    if (itemId && caption.role === 'assistant' && source === 'audio') {
      this.transcriptItemIds.add(itemId)
    }
    return true
  }

  private trimSlots(): void {
    if (this.slots.length <= MAX_TRANSCRIPT_ENTRIES) return
    this.slots.splice(0, this.slots.length - MAX_TRANSCRIPT_ENTRIES)
  }

  /**
   * Keep a bounded queue of assistant finals whose response had not completed
   * when the event arrived; `response.done` decides their fate.
   */
  private deferAssistantSlot(slot: TranscriptSlot): void {
    this.deferredAssistantSlots.push(slot)
    if (this.deferredAssistantSlots.length <= MAX_TRANSCRIPT_ENTRIES) return
    this.deferredAssistantSlots.splice(
      0,
      this.deferredAssistantSlots.length - MAX_TRANSCRIPT_ENTRIES,
    )
  }

  /**
   * A finished response releases its own finals (successfully) or drops them
   * (anything else), so interrupted replies never reach a chat turn.
   */
  private settleResponse(responseId: string, status: string | null): void {
    const completed = status === 'completed'
    if (completed) this.completedResponseIds.add(responseId)
    this.deferredAssistantSlots = this.deferredAssistantSlots.filter((slot) => {
      if (slot.responseId !== responseId) return true
      if (!completed || !slot.text) return false
      this.callbacks.onCaption?.({
        role: slot.role,
        text: slot.text,
        final: true,
        itemId: slot.itemId,
        responseId: slot.responseId,
      })
      return false
    })
  }

  /** Clear per-call transcript state; a new call starts a fresh context. */
  private resetConversation(): void {
    this.slots = []
    this.historyItemIds.clear()
    this.seenItemIds.clear()
    this.finalizedIds.clear()
    this.transcriptItemIds.clear()
    this.completedResponseIds.clear()
    this.deferredAssistantSlots = []
    this.historySent = false
    this.transportUp = false
    this.channelOpen = false
    this.ready = false
  }

  async start(): Promise<boolean> {
    if (this.starting) return false
    if (this.pc || this.channel || this.localStream) this.disconnect()

    this.starting = true
    this.failed = false
    this.muted = false
    this.resetConversation()
    const runId = ++this.runId
    const abort = new AbortController()
    this.abort = abort

    try {
      const support = getAiVoiceSupport()
      if (!support.supported) throw new AiVoiceError('VOICE_UNSUPPORTED', support.reason)
      if (!this.token) throw new AiVoiceError('VOICE_AUTH_REQUIRED', '登录状态已失效，请重新登录。')

      this.setState('requesting-microphone')
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      })
      if (!this.isCurrent(runId, abort)) {
        stopStream(stream)
        return false
      }
      this.localStream = stream
      // Gated until the channel is open and history is in place.
      this.applyMicGate()

      this.setState('connecting')
      const pc = new RTCPeerConnection()
      this.pc = pc
      this.bindPeer(pc)

      const audio = document.createElement('audio')
      audio.autoplay = false
      this.remoteAudio = audio

      // The event channel must exist before the offer so it is negotiated in it.
      const channel = pc.createDataChannel('oai-events')
      this.channel = channel
      this.bindDataChannel(channel)

      // Local microphone tracks are the only media this client sends.
      for (const track of stream.getTracks()) pc.addTrack(track, stream)

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      if (!this.isCurrent(runId, abort)) return false
      const initialSdp = pc.localDescription?.sdp ?? offer.sdp
      if (!initialSdp || !isBoundedSdp(initialSdp, MAX_OFFER_CHARS)) {
        throw new AiVoiceError('VOICE_INVALID_OFFER', '浏览器生成的 SDP offer 无效。')
      }

      await waitForIceGathering(pc, abort.signal, ICE_GATHERING_TIMEOUT_MS)
      throwIfAborted(abort.signal)
      if (!this.isCurrent(runId, abort)) return false
      const offerSdp = pc.localDescription?.sdp ?? initialSdp
      if (!isBoundedSdp(offerSdp, MAX_OFFER_CHARS)) {
        throw new AiVoiceError('VOICE_INVALID_OFFER', '浏览器生成的 SDP offer 无效。')
      }

      const answerSdp = await exchangeSdp(this.token, offerSdp, abort.signal)
      if (!this.isCurrent(runId, abort)) return false
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp })
      if (!this.isCurrent(runId, abort)) return false
      return true
    } catch (error) {
      if (!this.isCurrent(runId, abort)) return false
      const message = error instanceof AiVoiceError
        ? error.message
        : '无法启动语音对话，请检查麦克风权限和网络后重试。'
      this.fail(message)
      return false
    } finally {
      this.starting = false
    }
  }

  private bindPeer(pc: RTCPeerConnection): void {
    pc.ontrack = (event: RTCTrackEvent) => {
      if (this.pc !== pc || event.track.kind !== 'audio') return
      this.remoteTrack = event.track
      const ended = () => {
        if (this.remoteTrack === event.track) this.fail('语音连接已断开，请重新开始。')
      }
      this.remoteTrackEnded = ended
      event.track.addEventListener('ended', ended)

      const audio = this.remoteAudio
      if (!audio) return
      const stream = event.streams[0] ?? new MediaStream([event.track])
      audio.srcObject = stream
      audio.muted = false
      void this.playRemote(audio)
    }

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc || this.releasing) return
      switch (pc.connectionState) {
        case 'connected':
          this.transportUp = true
          this.setState('connected')
          this.refreshReady()
          break
        case 'disconnected':
          // The channel may survive a blip, but audio and text pause meanwhile.
          this.transportUp = false
          this.refreshReady()
          if (this.state === 'connected' || this.state === 'reconnecting') this.setState('reconnecting')
          break
        case 'failed':
          this.fail('语音连接失败，请重新开始。')
          break
        case 'closed':
          this.transportUp = false
          this.refreshReady()
          if (this.state !== 'failed' && this.state !== 'disconnected') this.setState('disconnected')
          break
        default:
          break
      }
    }

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc || this.releasing) return
      if (pc.iceConnectionState === 'failed') this.fail('语音连接失败，请重新开始。')
    }
  }

  private bindDataChannel(channel: RTCDataChannel): void {
    const onOpen = () => {
      if (this.channel !== channel || this.releasing) return
      this.channelOpen = true
      // Readiness stays off while the seed is incomplete, so this generic
      // notice is the only signal the caller gets.
      if (!this.seedHistory()) this.callbacks.onError?.(GENERIC_VOICE_ERROR)
      this.refreshReady()
    }
    channel.onopen = onOpen
    channel.onmessage = (event: MessageEvent) => {
      if (this.channel !== channel || typeof event.data !== 'string') return
      this.handleEvent(event.data)
    }
    channel.onclose = () => {
      if (this.channel !== channel || this.releasing) return
      this.channelOpen = false
      this.refreshReady()
      if (this.state === 'failed' || this.state === 'disconnected') return
      this.fail('语音会话已结束，请重新开始。')
    }
    channel.onerror = () => {
      if (this.channel !== channel || this.releasing) return
      this.channelOpen = false
      this.refreshReady()
      this.fail('语音连接出错，请重新开始。')
    }
    // The channel may already be open if binding races the open event.
    if (channel.readyState === 'open') onOpen()
  }

  /**
   * Seed the bounded recent history once the channel opens. Historical turns
   * are context only: no response is requested and nothing is captioned. A
   * frame that could not be sent leaves the seed unfinished so readiness is
   * never reported for a missing context.
   */
  private seedHistory(): boolean {
    if (this.historySent) return true
    const runId = this.runId.toString(36)
    let index = 0
    for (const entry of this.history) {
      const id = ('hist_' + runId + '_' + index.toString(36)).slice(0, 32)
      index += 1
      if (!ITEM_ID_PATTERN.test(id)) return false
      if (!this.send({
        type: 'conversation.item.create',
        item: {
          id,
          type: 'message',
          role: entry.role,
          content: [{
            type: entry.role === 'user' ? 'input_text' : 'output_text',
            text: entry.text.slice(0, MAX_HISTORY_TEXT_CHARS),
          }],
        },
      })) return false
      this.historyItemIds.add(id)
      this.seenItemIds.add(id)
    }
    this.historySent = true
    return true
  }

  private handleEvent(raw: string): void {
    if (raw.length > MAX_EVENT_CHARS) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    const event = asRecord(parsed)
    if (!event || typeof event.type !== 'string') return
    const itemId = readItemId(event.item_id)
    const responseId = readResponseId(event.response_id)

    switch (event.type) {
      // Announcements place an item in conversation order before its caption.
      case 'conversation.item.added':
      case 'conversation.item.created': {
        const item = asRecord(event.item)
        const role = item?.role
        if (role !== 'user' && role !== 'assistant') return
        this.reserveItem(readItemId(item?.id), role, readItemId(event.previous_item_id))
        return
      }

      case 'input_audio_buffer.committed':
        this.reserveItem(itemId, 'user', readItemId(event.previous_item_id))
        return

      case 'response.output_item.added': {
        const item = asRecord(event.item)
        const role = item?.role === 'user' ? 'user' : 'assistant'
        this.reserveItem(readItemId(item?.id) ?? itemId, role, null)
        return
      }

      case 'response.output_audio_transcript.delta':
        if (typeof event.delta !== 'string') return
        this.callbacks.onCaption?.({
          role: 'assistant',
          text: event.delta.slice(0, MAX_CAPTION_CHARS),
          final: false,
          itemId,
          responseId,
        })
        return

      // Both final event kinds can arrive for cancelled/interrupted responses,
      // so the id is carried into the slot and settled by `response.done`.
      case 'response.output_audio_transcript.done':
        this.finalCaption('assistant', event.transcript, itemId, responseId, 'audio')
        return

      case 'conversation.item.input_audio_transcription.completed':
        this.finalCaption('user', event.transcript, itemId, null, 'audio')
        return

      // Text output is a fallback for items without an audio transcript.
      case 'response.output_text.done':
        this.finalCaption('assistant', event.text, itemId, responseId, 'text')
        return

      case 'response.created': {
        const created = asRecord(event.response)
        this.setPending(true, readResponseId(created?.id) ?? responseId)
        return
      }

      case 'response.done': {
        // The id and status live on the nested `response` payload.
        const response = asRecord(event.response)
        const doneId = readResponseId(response?.id) ?? readResponseId(event.response_id)
        const status = typeof response?.status === 'string' ? response.status : null
        if (doneId) {
          // An uncorrelated pending flag (text input) is still this response.
          if (!this.pendingResponseId || this.pendingResponseId === doneId) {
            this.setPending(false, null)
          }
          this.settleResponse(doneId, status)
        } else if (this.pending) {
          this.setPending(false, null)
        }
        return
      }

      // Provider errors (often a rejected response.create) must not wedge us,
      // and their text is diagnostics, not something to show verbatim.
      case 'error': {
        if (this.pending) this.setPending(false, null)
        if (this.lastError !== GENERIC_VOICE_ERROR) {
          this.lastError = GENERIC_VOICE_ERROR
          this.callbacks.onError?.(GENERIC_VOICE_ERROR)
        }
        return
      }

      default:
        return
    }
  }

  private finalCaption(
    role: AiVoiceCaptionRole,
    value: unknown,
    itemId: string | null,
    responseId: string | null,
    source: 'audio' | 'text',
  ): void {
    const text = boundedText(value, MAX_CAPTION_CHARS)
    if (!text) return
    if (source === 'text' && itemId && this.transcriptItemIds.has(itemId)) return
    const owner = role === 'assistant' ? responseId : null
    const caption: AiVoiceCaption = { role, text, final: true, itemId, responseId: owner }
    // A duplicate event for the same item must not queue a second release.
    if (!this.recordFinal(caption, source, owner)) return
    // Hold a response-owned final until `response.done` confirms it completed.
    if (owner && !this.completedResponseIds.has(owner)) {
      this.deferAssistantSlot({
        role,
        text: boundedText(text, MAX_TRANSCRIPT_TEXT_CHARS),
        itemId,
        responseId: owner,
      })
      return
    }
    this.callbacks.onCaption?.(caption)
  }

  private async playRemote(audio: HTMLAudioElement): Promise<void> {
    const runId = this.runId
    try {
      await audio.play()
      if (this.runId !== runId || this.remoteAudio !== audio) return
      this.callbacks.onPlaybackStarted?.()
    } catch {
      if (this.runId !== runId || this.remoteAudio !== audio) return
      this.callbacks.onPlaybackBlocked?.()
    }
  }

  /** Called from a user gesture when the browser blocked autoplay. */
  async resumePlayback(): Promise<boolean> {
    const audio = this.remoteAudio
    if (!audio || !audio.srcObject) return false
    const runId = this.runId
    try {
      await audio.play()
      if (this.runId !== runId || this.remoteAudio !== audio) return false
      this.callbacks.onPlaybackStarted?.()
      return true
    } catch {
      if (this.runId === runId && this.remoteAudio === audio) this.callbacks.onPlaybackBlocked?.()
      return false
    }
  }

  private fail(message: string): void {
    if (this.failed) return
    this.failed = true
    this.release()
    this.setState('failed')
    this.callbacks.onError?.(message)
  }

  private release(): void {
    this.releasing = true
    this.abort?.abort()
    this.abort = null

    // Readiness and text input die with the transport, mic released last.
    this.transportUp = false
    this.channelOpen = false
    this.setReady(false)
    this.setPending(false, null)

    const channel = this.channel
    this.channel = null
    if (channel) {
      channel.onopen = null
      channel.onmessage = null
      channel.onclose = null
      channel.onerror = null
      try { channel.close() } catch { /* already closed */ }
    }

    const pc = this.pc
    this.pc = null
    if (pc) {
      pc.ontrack = null
      pc.onconnectionstatechange = null
      pc.oniceconnectionstatechange = null
      try { pc.close() } catch { /* already closed */ }
    }

    if (this.remoteTrack && this.remoteTrackEnded) {
      this.remoteTrack.removeEventListener('ended', this.remoteTrackEnded)
    }
    this.remoteTrack = null
    this.remoteTrackEnded = null

    const audio = this.remoteAudio
    this.remoteAudio = null
    if (audio) {
      audio.onerror = null
      try { audio.pause() } catch { /* no active playback */ }
      audio.srcObject = null
      audio.removeAttribute('src')
    }

    stopStream(this.localStream)
    this.localStream = null
    this.releasing = false
  }

  /** Stop every local track and close the peer/data-channel listeners. */
  disconnect(): void {
    this.runId += 1
    this.abort?.abort()
    this.abort = null
    this.release()
    this.setState('disconnected')
  }
}
