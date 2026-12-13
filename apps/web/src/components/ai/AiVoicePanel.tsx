import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import { AlertCircle, Loader2, Mic, MicOff, PhoneOff, Send, Volume2, X } from 'lucide-react'
import ArtIcon from '../ui/ArtIcon'
import {
  AiVoiceSession,
  fetchAiVoiceStatus,
  getAiVoiceSupport,
  type AiVoiceCaption,
  type AiVoiceConnectionState,
  type AiVoiceStatus,
  type AiVoiceTranscriptEntry,
} from '../../lib/ai/voice'

export type AiVoicePanelProps = {
  token: string
  onClose: () => void
  history?: readonly AiVoiceTranscriptEntry[]
  onTranscript?: (transcript: AiVoiceTranscriptEntry[]) => void
}

export type AiVoicePanelHandle = {
  finish: () => void
}

const STATE_LABEL: Record<AiVoiceConnectionState, string> = {
  idle: '未开始',
  'requesting-microphone': '正在请求麦克风…',
  connecting: '正在连接…',
  connected: '通话中',
  reconnecting: '正在恢复连接…',
  disconnected: '已挂断',
  failed: '连接失败',
}

const MAX_PANEL_CAPTION_CHARS = 8_000

function isActive(state: AiVoiceConnectionState): boolean {
  return state === 'requesting-microphone'
    || state === 'connecting'
    || state === 'connected'
    || state === 'reconnecting'
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : '无法检查语音服务，请稍后重试。'
}

const AiVoicePanel = forwardRef<AiVoicePanelHandle, AiVoicePanelProps>(function AiVoicePanel(
  { token, onClose, history, onTranscript },
  ref,
) {
  const titleId = useId()
  const textInputId = useId()
  const support = getAiVoiceSupport()
  const sessionRef = useRef<AiVoiceSession | null>(null)
  const streamingKeyRef = useRef<string | null>(null)
  const streamTextRef = useRef('')
  const captionsRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const mountedRef = useRef(true)
  const startSeqRef = useRef(0)
  const panelEntriesRef = useRef<AiVoiceTranscriptEntry[]>([])
  const snapshottedSessionRef = useRef<AiVoiceSession | null>(null)
  const committedRef = useRef(false)
  const historyRef = useRef<readonly AiVoiceTranscriptEntry[]>(history ?? [])
  const onTranscriptRef = useRef(onTranscript)

  const [status, setStatus] = useState<AiVoiceStatus | null>(null)
  const [statusLoading, setStatusLoading] = useState(false)
  const [statusError, setStatusError] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const [connectionState, setConnectionState] = useState<AiVoiceConnectionState>('idle')
  const [starting, setStarting] = useState(false)
  const [muted, setMuted] = useState(false)
  const [error, setError] = useState('')
  const [playbackBlocked, setPlaybackBlocked] = useState(false)
  const [transcript, setTranscript] = useState<AiVoiceTranscriptEntry[]>([])
  const [streamText, setStreamText] = useState('')
  const [ready, setReady] = useState(false)
  const [responsePending, setResponsePending] = useState(false)
  const [textDraft, setTextDraft] = useState('')

  useEffect(() => {
    historyRef.current = history ?? []
  }, [history])

  useEffect(() => {
    onTranscriptRef.current = onTranscript
  }, [onTranscript])

  useEffect(() => {
    if (!support.supported) {
      setStatus(null)
      setStatusLoading(false)
      setStatusError('')
      return
    }
    if (!token) {
      setStatus(null)
      setStatusLoading(false)
      setStatusError('登录状态已失效，请重新登录。')
      return
    }

    const controller = new AbortController()
    let alive = true
    setStatus(null)
    setStatusLoading(true)
    setStatusError('')
    void fetchAiVoiceStatus(token, controller.signal)
      .then((result) => {
        if (!alive) return
        setStatus(result)
      })
      .catch((reason: unknown) => {
        if (!alive || controller.signal.aborted) return
        setStatus(null)
        setStatusError(errorText(reason))
      })
      .finally(() => {
        if (alive) setStatusLoading(false)
      })
    return () => {
      alive = false
      controller.abort()
    }
  }, [token, support.supported, refreshKey])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // Unmount never commits: only hang up / explicit close return transcripts.
      sessionRef.current?.disconnect()
      sessionRef.current = null
    }
  }, [])

  useEffect(() => {
    startSeqRef.current += 1
    sessionRef.current?.disconnect()
    sessionRef.current = null
    panelEntriesRef.current = []
    snapshottedSessionRef.current = null
    committedRef.current = false
    setStatus(null)
    setConnectionState('idle')
    setStarting(false)
    setMuted(false)
    setPlaybackBlocked(false)
    setError('')
    setTranscript([])
    setStreamText('')
    setReady(false)
    setResponsePending(false)
    setTextDraft('')
    streamingKeyRef.current = null
    streamTextRef.current = ''
  }, [token])

  const applyCaption = useCallback((caption: AiVoiceCaption) => {
    if (caption.role === 'user') {
      // User speech ends whatever the assistant had streamed: its final text
      // arrives from getTranscript(), so keep the live area provisional only.
      streamingKeyRef.current = null
      streamTextRef.current = ''
      setStreamText('')
      return
    }

    const key = caption.responseId ?? caption.itemId
    if (caption.final) {
      streamingKeyRef.current = null
      streamTextRef.current = ''
      setStreamText('')
      return
    }
    if (!caption.text) return
    if (key && streamingKeyRef.current !== key) {
      // A new response replaces whatever the previous one had streamed.
      streamingKeyRef.current = key
      streamTextRef.current = caption.text.slice(0, MAX_PANEL_CAPTION_CHARS)
    } else {
      if (key) streamingKeyRef.current = key
      streamTextRef.current = (streamTextRef.current + caption.text)
        .slice(0, MAX_PANEL_CAPTION_CHARS)
    }
    setStreamText(streamTextRef.current)
  }, [])

  const readTranscript = useCallback((session: AiVoiceSession | null): AiVoiceTranscriptEntry[] => {
    if (!session) return []
    try {
      return session.getTranscript()
    } catch {
      return []
    }
  }, [])

  const snapshotSession = useCallback((session: AiVoiceSession | null) => {
    if (!session) return
    // getTranscript() reports only what this session produced, never the seed
    // history it was started with, so it can be appended verbatim. Snapshot a
    // given session at most once so repeated calls stay idempotent.
    if (snapshottedSessionRef.current === session) return
    snapshottedSessionRef.current = session
    const entries = readTranscript(session)
    if (entries.length === 0) return
    panelEntriesRef.current = [...panelEntriesRef.current, ...entries]
    // Once snapshotted, this session no longer contributes live entries, so the
    // visible list is exactly the accumulated snapshots.
    setTranscript([...panelEntriesRef.current])
  }, [readTranscript])

  /** Committed call text: earlier snapshots plus this live session's order. */
  const refreshTranscript = useCallback(() => {
    const session = sessionRef.current
    // A snapshotted session is already folded into panelEntriesRef, so reading
    // it again here would duplicate its turns.
    const live = session && snapshottedSessionRef.current !== session
      ? readTranscript(session)
      : []
    setTranscript([...panelEntriesRef.current, ...live])
  }, [readTranscript])

  const commitTranscript = useCallback(() => {
    if (committedRef.current) return
    if (panelEntriesRef.current.length === 0) return
    committedRef.current = true
    onTranscriptRef.current?.([...panelEntriesRef.current])
  }, [])

  const startVoice = useCallback(async () => {
    if (!support.supported || !status?.available || starting) return
    const sequence = startSeqRef.current + 1
    startSeqRef.current = sequence

    setError('')
    setPlaybackBlocked(false)
    setMuted(false)
    setStreamText('')
    streamTextRef.current = ''
    streamingKeyRef.current = null
    setReady(false)
    setResponsePending(false)
    setStarting(true)

    const previous = sessionRef.current
    sessionRef.current = null
    if (previous) {
      // Keep completed captions from the previous connection for the retry.
      snapshotSession(previous)
      previous.disconnect()
    }

    const priorHistory = historyRef.current ?? []
    const sessionHistory: AiVoiceTranscriptEntry[] = [...priorHistory, ...panelEntriesRef.current]

    let session: AiVoiceSession | null = null
    session = new AiVoiceSession({
      token,
      history: sessionHistory,
      onStateChange: (next) => {
        if (sessionRef.current !== session) return
        setConnectionState(next)
        if (next === 'failed' || next === 'disconnected') {
          setPlaybackBlocked(false)
          setReady(false)
          setResponsePending(false)
          // Interrupted replies never commit, so their partial text goes away.
          streamTextRef.current = ''
          streamingKeyRef.current = null
          setStreamText('')
          snapshotSession(session)
        }
      },
      onReadyChange: (next) => {
        if (sessionRef.current === session) setReady(next)
      },
      onResponsePendingChange: (next) => {
        if (sessionRef.current !== session) return
        setResponsePending(next)
        if (!next) {
          // A cancelled reply leaves its partial text behind even though the
          // connection stays open, so drop the draft once the turn settles.
          streamTextRef.current = ''
          streamingKeyRef.current = null
          setStreamText('')
        }
      },
      onCaption: (caption) => {
        if (sessionRef.current !== session) return
        applyCaption(caption)
        // Finalized text lands in the session's own ordering; re-read it so the
        // list shows every completed utterance of this call, not just a pair.
        if (caption.final) refreshTranscript()
      },
      onError: (message) => {
        if (sessionRef.current !== session) return
        setError(message)
      },
      onPlaybackBlocked: () => {
        if (sessionRef.current === session) setPlaybackBlocked(true)
      },
      onPlaybackStarted: () => {
        if (sessionRef.current === session) setPlaybackBlocked(false)
      },
    })
    sessionRef.current = session

    try {
      await session.start()
    } catch {
      if (mountedRef.current && sessionRef.current === session) {
        setError('无法启动语音对话，请检查麦克风权限和网络后重试。')
      }
    } finally {
      if (mountedRef.current && startSeqRef.current === sequence) setStarting(false)
    }
  }, [applyCaption, refreshTranscript, snapshotSession, starting, status?.available, support.supported, token])

  const close = useCallback(() => {
    startSeqRef.current += 1
    const session = sessionRef.current
    sessionRef.current = null
    if (session) {
      // Read the transcript once, hand it to the parent, then tear down.
      snapshotSession(session)
      commitTranscript()
      session.disconnect()
    }
    onClose()
  }, [commitTranscript, onClose, snapshotSession])

  const hangUp = useCallback(() => {
    close()
  }, [close])

  useImperativeHandle(ref, () => ({ finish: close }), [close])

  const toggleMute = useCallback(() => {
    const next = !muted
    sessionRef.current?.setMuted(next)
    setMuted(next)
  }, [muted])

  const playVoice = useCallback(async () => {
    const session = sessionRef.current
    if (!session) return
    const played = await session.resumePlayback()
    if (sessionRef.current === session && mountedRef.current) setPlaybackBlocked(!played)
  }, [])

  const submitText = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const session = sessionRef.current
    const text = textDraft.trim()
    if (!session || !text || !ready || responsePending) return
    if (session.sendText(text)) {
      setTextDraft('')
      return
    }
    setError('文字消息未能发送，请稍后重试。')
  }, [ready, responsePending, textDraft])

  /** Follow new captions only while the reader is already at the bottom. */
  const handleCaptionsScroll = useCallback(() => {
    const node = captionsRef.current
    if (!node) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    stickToBottomRef.current = distance <= 24
  }, [])

  useEffect(() => {
    if (!stickToBottomRef.current) return
    const node = captionsRef.current
    if (!node) return
    node.scrollTop = node.scrollHeight
  }, [transcript, streamText])

  const active = isActive(connectionState)
  const canStart = support.supported && status?.available === true && !starting && !active
  const connectionLabel = !support.supported
    ? '当前浏览器不支持'
    : statusLoading && !status
      ? '正在检查服务…'
      : status?.available === false
        ? '语音服务未启用'
        : STATE_LABEL[connectionState]
  const emptyCaption = active
    ? connectionState === 'connected'
      ? '正在聆听，请开始说话。'
      : '连接建立后，实时字幕会显示在这里。'
    : '点击“开始语音对话”后，这里会显示你和 AI 的本轮字幕。'

  // The streaming entry is the only provisional text; every committed turn
  // comes from the session snapshot, so nothing renders twice.
  const pendingCaption = streamText.trim()
  const showHistory = history && history.length > 0 ? history : null

  return (
    <section className="ai-voice-panel" aria-labelledby={titleId}>
      <header className="ai-voice-header">
        <div className="ai-voice-heading">
          <span className="ai-voice-mark" aria-hidden="true"><Mic size={18} /></span>
          <div>
            <h2 className="ai-voice-title" id={titleId}>语音对话</h2>
            <p className="ai-voice-subtitle">麦克风仅在你点击开始后启用。</p>
          </div>
        </div>
        <button type="button" className="ai-voice-close" onClick={close} aria-label="关闭语音对话">
          <X size={18} aria-hidden="true" />
        </button>
      </header>

      <div
        className={'ai-voice-status ai-voice-status-' + connectionState}
        role="status"
        aria-live="polite"
      >
        <span className="ai-voice-status-dot" aria-hidden="true" />
        <span>{connectionLabel}</span>
        {status?.available && status.model && <span className="ai-voice-model">{status.model}</span>}
      </div>

      {!support.supported && (
        <div className="ai-voice-notice ai-voice-notice-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{support.reason}</span>
        </div>
      )}

      {support.supported && statusError && (
        <div className="ai-voice-notice ai-voice-notice-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{statusError}</span>
          <button type="button" className="ai-voice-retry" onClick={() => setRefreshKey((key) => key + 1)}>
            重试
          </button>
        </div>
      )}

      {support.supported && !statusError && statusLoading && !status && (
        <p className="ai-voice-notice" role="status">正在检查语音服务…</p>
      )}

      {support.supported && !statusError && status?.available === false && (
        <p className="ai-voice-notice">当前部署未启用语音对话，请联系管理员配置 Realtime 语音服务。</p>
      )}

      {error && (
        <div className="ai-voice-error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {playbackBlocked && (
        <div className="ai-voice-playback" role="alert">
          <Volume2 size={16} aria-hidden="true" />
          <span>浏览器阻止了自动播放。</span>
          <button type="button" className="ai-voice-play" onClick={() => void playVoice()}>
            播放语音
          </button>
        </div>
      )}

      {showHistory && (
        <details className="ai-voice-history">
          <summary className="ai-voice-history-summary">查看此前对话</summary>
          <div
            className="ai-voice-history-list"
            role="group"
            aria-label="此前对话文本"
            tabIndex={0}
          >
            {showHistory.map((entry, index) => (
              <p
                className={'ai-voice-caption ai-voice-caption-' + entry.role}
                key={'history-' + index}
              >
                <span className="ai-voice-speaker">{entry.role === 'user' ? '你' : 'AI'}</span>
                <span className="ai-voice-caption-text" dir="auto">{entry.text}</span>
              </p>
            ))}
          </div>
        </details>
      )}

      <div
        className="ai-voice-captions"
        ref={captionsRef}
        onScroll={handleCaptionsScroll}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-atomic="false"
        aria-label="本轮实时字幕"
      >
        {transcript.map((entry, index) => (
          <p
            className={'ai-voice-caption ai-voice-caption-' + entry.role}
            key={'caption-' + index}
          >
            <span className="ai-voice-speaker">{entry.role === 'user' ? '你' : 'AI'}</span>
            <span className="ai-voice-caption-text" dir="auto">{entry.text}</span>
          </p>
        ))}
        {pendingCaption && (
          <p className="ai-voice-caption ai-voice-caption-assistant" aria-busy="true">
            <span className="ai-voice-speaker">AI</span>
            <span className="ai-voice-caption-text" dir="auto">{pendingCaption}</span>
            <span className="ai-voice-caption-live">识别中…</span>
          </p>
        )}
        {transcript.length === 0 && !pendingCaption && (
          <p className="ai-voice-caption-empty">{emptyCaption}</p>
        )}
      </div>

      {connectionState === 'connected' && (
        <form className="ai-voice-text-form" aria-busy={responsePending} onSubmit={submitText}>
          <label className="ai-voice-text-label" htmlFor={textInputId}>在语音对话中输入</label>
          <div className="ai-voice-text-row">
            <input
              id={textInputId}
              className="ai-voice-text-input"
              type="text"
              value={textDraft}
              autoComplete="off"
              placeholder="输入文字消息…"
              onChange={(event) => setTextDraft(event.target.value)}
            />
            <button
              type="submit"
              className="ai-voice-text-send"
              disabled={!ready || responsePending}
            >
              <ArtIcon name="paper-plane" fallback={<Send size={15} aria-hidden="true" />} />
              <span>发送文字</span>
            </button>
          </div>
        </form>
      )}

      <div className="ai-voice-actions">
        {active ? (
          <>
            <button
              type="button"
              className="ai-voice-control"
              aria-pressed={muted}
              aria-label={muted ? '取消静音' : '静音麦克风'}
              onClick={toggleMute}
            >
              {muted ? <MicOff size={17} aria-hidden="true" /> : <ArtIcon name="voice-mic" fallback={<Mic size={17} aria-hidden="true" />} />}
              <span>{muted ? '取消静音' : '静音'}</span>
            </button>
            <button type="button" className="ai-voice-hangup" onClick={hangUp}>
              <PhoneOff size={17} aria-hidden="true" />
              <span>挂断</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            className="ai-voice-start"
            disabled={!canStart}
            onClick={() => void startVoice()}
          >
            {starting
              ? <Loader2 className="motion-breathe" size={17} aria-hidden="true" />
              : <ArtIcon name="voice-mic" fallback={<Mic size={17} aria-hidden="true" />} />}
            <span>
              {starting
                ? '正在准备…'
                : connectionState === 'failed' || connectionState === 'disconnected'
                  ? '重新开始'
                  : '开始语音对话'}
            </span>
          </button>
        )}
      </div>

      <p className="ai-voice-footnote">
        语音对话结束后，最终转写会返回聊天上下文，方便你继续用文字追问；用户侧字幕能否稳定显示取决于部署配置的转写模型。
      </p>
    </section>
  )
})

export default AiVoicePanel
