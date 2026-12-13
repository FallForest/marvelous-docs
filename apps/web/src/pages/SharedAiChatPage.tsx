import { useEffect, useId, useState } from 'react'
import { Sparkles } from 'lucide-react'
import AiCitationList from '../components/ai/AiCitationList'
import AiConversationOutline from '../components/ai/AiConversationOutline'
import ImageViewer from '../components/ui/ImageViewer'
import AiMarkdown from '../components/ai/AiMarkdown'
import AiTextQuote from '../components/ai/AiTextQuote'
import ArtIcon from '../components/ui/ArtIcon'
import { API, request } from '../lib/api'
import { appendInlineCitations, normalizeSources } from '../lib/ai/citations'
import { buildConversationOutline } from '../lib/ai/conversation-outline'
import type { AiWebSource } from '../lib/ai/citations'

/**
 * Public, read-only view of one immutable AI chat snapshot.
 *
 * Integration notes: the page reuses the existing `shared-*`, `ai-message*`,
 * `ai-markdown`, `ai-citations`, and `ai-image-result` classes (all backed by
 * current theme tokens), plus the `shared-ai-page` hook for a later app/router
 * pass. It reads only the public snapshot endpoint; no private app state,
 * history, files, versions, prompts, or settings are available here.
 */

type SharedAiMessage = {
  role: 'user' | 'assistant'
  content: string
  sources?: AiWebSource[]
  replyQuote?: { text: string }
  image?: { assetId: string }
}

type SharedAiChat = {
  title: string
  messages: SharedAiMessage[]
  createdAt: string
}

function isSharedChat(value: unknown): value is SharedAiChat {
  if (!value || typeof value !== 'object') return false
  const chat = value as Record<string, unknown>
  return typeof chat.title === 'string'
    && typeof chat.createdAt === 'string'
    && Array.isArray(chat.messages)
}

function errorText(failure: unknown): string {
  const status = failure && typeof failure === 'object'
    ? (failure as { status?: number }).status
    : undefined
  if (status === 404 || status === 400) return '对话不存在，或分享链接已过期、被撤销。'
  if (status === 429) return '访问过于频繁，请稍后重试。'
  return '暂时无法加载对话，请稍后重试。'
}

function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString()
}

function SharedAiHeader() {
  return <div className="shared-header">
    <div className="shared-logo"><ArtIcon name="brand-spark" fallback={<Sparkles size={28} />} /></div>
    <span className="shared-brand">Marvelous Docs</span>
    <span className="shared-badge">AI 对话快照</span>
  </div>
}

function SharedAiImage({ token, assetId }: { token: string; assetId: string }) {
  const [failed, setFailed] = useState(false)
  const [viewerOpen, setViewerOpen] = useState(false)
  const src = API + '/api/v1/shared/ai/' + encodeURIComponent(token) + '/assets/' + encodeURIComponent(assetId)
  const alt = '分享对话中的 AI 生成插图'
  if (failed) return <div className="ai-image-fallback" role="status">插图暂时无法显示。</div>
  return <>
    <figure className="ai-image-result">
      <button
        type="button"
        className="ai-image-viewer-trigger"
        aria-label="查看大图"
        aria-haspopup="dialog"
        onClick={() => setViewerOpen(true)}
      >
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </button>
      <figcaption><span>AI 生成插图</span></figcaption>
    </figure>
    {viewerOpen && !failed ? <ImageViewer src={src} alt={alt} onClose={() => setViewerOpen(false)} /> : null}
  </>
}

function SharedAiMessageView({ message, token, anchorId }: {
  message: SharedAiMessage
  token: string
  anchorId?: string
}) {
  const content = typeof message.content === 'string' ? message.content : ''
  const sources = Array.isArray(message.sources) ? normalizeSources(message.sources) : []
  const rendered = message.role === 'assistant' && sources.length
    ? appendInlineCitations(content, sources)
    : content
  const assetId = typeof message.image?.assetId === 'string' ? message.image.assetId : null

  return <article
    id={anchorId}
    tabIndex={anchorId ? -1 : undefined}
    className={'ai-message ai-message-' + message.role + (anchorId ? ' ai-outline-target' : '')}
    aria-label={message.role === 'user' ? '用户消息' : 'AI 助手的回复'}
  >
    <div className="ai-message-meta"><span>{message.role === 'user' ? '用户' : 'AI 助手'}</span></div>
    <div className={'ai-message-surface' + (message.role === 'user' ? ' is-user' : '')}>
      {message.role === 'user' && message.replyQuote && typeof message.replyQuote.text === 'string' && <AiTextQuote
        text={typeof message.replyQuote.text === 'string' ? message.replyQuote.text : ''}
        label="回复引用"
      />}
      {assetId ? <SharedAiImage token={token} assetId={assetId} /> : null}
      {content ? <div className="ai-message-text" style={message.role === 'user' ? { whiteSpace: 'pre-wrap' } : undefined}>
        {message.role === 'user' ? content : <AiMarkdown content={rendered} />}
      </div> : null}
      {message.role === 'assistant' && sources.length ? <AiCitationList sources={sources} /> : null}
    </div>
  </article>
}

export default function SharedAiChatPage({ token }: { token: string }) {
  const [result, setResult] = useState<{ token: string; chat: SharedAiChat } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const outlineBase = useId()

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    setResult(null)
    request<{ chat: SharedAiChat }>('/shared/ai/' + encodeURIComponent(token), '', {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((data) => {
        if (controller.signal.aborted) return
        if (!isSharedChat(data.chat)) {
          setError('对话数据不完整，请重新加载。')
          return
        }
        setResult({ token, chat: data.chat })
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(errorText(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [token, attempt])

  // The SPA shell is shared, so this page asks crawlers and referrers to leave
  // the capability URL alone until the public endpoint's headers take over.
  useEffect(() => {
    const robots = document.createElement('meta')
    robots.setAttribute('name', 'robots')
    robots.setAttribute('content', 'noindex, nofollow, noarchive')
    const referrer = document.createElement('meta')
    referrer.setAttribute('name', 'referrer')
    referrer.setAttribute('content', 'no-referrer')
    document.head.append(robots, referrer)
    return () => {
      robots.remove()
      referrer.remove()
    }
  }, [])

  const chat = result?.token === token ? result.chat : null
  const pageTitle = chat ? chat.title + ' · Marvelous Docs' : '共享 AI 对话 · Marvelous Docs'
  useEffect(() => {
    const previous = document.title
    document.title = pageTitle
    return () => { document.title = previous }
  }, [pageTitle])

  if (loading || (!error && !chat)) {
    return <div className="shared-page shared-ai-page" data-vt-scope="main">
      <SharedAiHeader />
      <p className="shared-state" role="status"><span className="login-spinner" aria-hidden="true" />正在加载对话…</p>
    </div>
  }

  if (error || !chat) {
    return <div className="shared-page shared-ai-page" data-vt-scope="main">
      <SharedAiHeader />
      <div className="shared-content">
        <p className="shared-state" role="alert">{error || '对话不存在，或分享链接已过期、被撤销。'}</p>
        <button type="button" className="secondary-btn" onClick={() => setAttempt((value) => value + 1)}>重新加载</button>
      </div>
    </div>
  }

  const messages = chat.messages.filter((message): message is SharedAiMessage =>
    Boolean(message)
    && (message.role === 'user' || message.role === 'assistant')
    && typeof message.content === 'string')
  const created = formatDate(chat.createdAt)
  const outline = buildConversationOutline(messages)
  const jumpToReply = (index: number) => {
    const target = document.getElementById(outlineBase + '-reply-' + index)
    if (!target) return
    target.scrollIntoView({ block: 'start' })
    target.focus({ preventScroll: true })
  }

  return <div className="shared-page shared-ai-page" data-vt-scope="main">
    <SharedAiHeader />
    <article className="shared-content shared-ai-content motion-enter" key={token}>
      <h1 className="shared-document-title"><span>{chat.title || '未命名对话'}</span></h1>
      {outline.length ? <div className="ai-outline-dock">
        <AiConversationOutline entries={outline} onJump={jumpToReply} />
      </div> : null}
      <div className="ai-message-list">
        {messages.map((message, index) => <SharedAiMessageView
          key={index}
          message={message}
          token={token}
          anchorId={message.role === 'assistant' ? outlineBase + '-reply-' + index : undefined}
        />)}
      </div>
    </article>
    <div className="shared-footer">由 Marvelous Docs 分享{created ? ' · 快照生成于 ' + created : ''}</div>
  </div>
}
