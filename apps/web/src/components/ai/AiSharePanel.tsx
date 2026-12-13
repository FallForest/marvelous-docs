import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { AlertCircle, Check, Copy, Link2, Loader2, Share2, X } from 'lucide-react'
import { copyText } from '../../lib/clipboard'
import { api } from '../../lib/endpoints'
import { formatDate } from '../../lib/format'
import ArtIcon from '../ui/ArtIcon'

/**
 * Share surface for one saved AI conversation.
 *
 * The server stores only a hash of each link's token, so a token is readable
 * exactly once: in the response that mints it. Everything else here is derived
 * from that rule — an existing record never grows a link we did not receive,
 * and a reload keeps a token only for the session that created it.
 *
 * Nothing is published until the reader presses "创建公开链接": the panel
 * explains what a snapshot contains, then lists existing links so one can be
 * revoked instead of minting another.
 */

type AiSharePanelProps = {
  token: string
  chatId: string
  chatTitle: string
  onClose: () => void
}

type ShareRecord = {
  id: string
  createdAt: string
  messageCount?: number
  token?: string
}

const COPY_FEEDBACK_MS = 2_500
const URL_TOKEN = /^[A-Za-z0-9_-]+$/

/** Only the client knows the origin; the server returns a relative token. */
function publicUrl(token: string): string {
  const origin = typeof window === 'undefined' ? '' : window.location.origin
  return origin + '/shared/ai/' + token
}

function newestFirst(a: ShareRecord, b: ShareRecord): number {
  const left = Date.parse(a.createdAt)
  const right = Date.parse(b.createdAt)
  if (Number.isNaN(left) && Number.isNaN(right)) return 0
  if (Number.isNaN(left)) return 1
  if (Number.isNaN(right)) return -1
  return right - left
}

function messageText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : ''
}

function readShares(payload: unknown, known: Map<string, string>): ShareRecord[] {
  const list = payload && typeof payload === 'object' ? (payload as { shares?: unknown }).shares : null
  if (!Array.isArray(list)) return []
  const shares: ShareRecord[] = []
  for (const value of list) {
    if (!value || typeof value !== 'object') continue
    const item = value as Record<string, unknown>
    if (typeof item.id !== 'string' || !item.id) continue
    const record: ShareRecord = {
      id: item.id,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
    }
    if (typeof item.messageCount === 'number' && Number.isInteger(item.messageCount) && item.messageCount >= 0) {
      record.messageCount = item.messageCount
    }
    const token = known.get(item.id)
    if (token) record.token = token
    shares.push(record)
  }
  return shares.sort(newestFirst)
}

/** A created share must carry a usable token, or it is not worth showing. */
function readCreatedShare(payload: unknown): ShareRecord | null {
  const raw = payload && typeof payload === 'object' ? (payload as { share?: unknown }).share : null
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  if (typeof item.id !== 'string' || !item.id) return null
  if (typeof item.token !== 'string' || !URL_TOKEN.test(item.token)) return null
  return {
    id: item.id,
    token: item.token,
    createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : new Date().toISOString(),
  }
}

function createErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'SHARE_LIMIT_REACHED') return '这段对话的分享链接已达上限，请先撤销一个旧链接。'
  if (code === 'SNAPSHOT_INVALID') return '对话内容过多或格式异常，暂时无法生成快照。'
  const status = (error as { status?: unknown } | null)?.status
  if (status === 429) return '操作过于频繁，请稍后再试。'
  const message = messageText(error)
  return message ? '创建公开链接失败：' + message : '创建公开链接失败，请稍后重试。'
}

export default function AiSharePanel({ token, chatId, chatTitle, onClose }: AiSharePanelProps) {
  const titleId = useId()
  const descriptionId = useId()
  const generation = useRef(0)
  const mounted = useRef(true)
  /** id → plaintext token, for links minted during this panel's lifetime. */
  const knownTokens = useRef(new Map<string, string>())
  const copiedTimer = useRef<number | null>(null)
  const urlInputs = useRef(new Map<string, HTMLInputElement>())

  const [shares, setShares] = useState<ShareRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    mounted.current = true
    const inputs = urlInputs.current
    return () => {
      mounted.current = false
      generation.current += 1
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
      inputs.clear()
    }
  }, [])

  // A different conversation invalidates every in-flight response and every
  // token we could otherwise attribute to the wrong chat.
  useEffect(() => {
    generation.current += 1
    knownTokens.current = new Map()
    urlInputs.current.clear()
    setShares([])
    setLoading(Boolean(chatId && token))
    setCreating(false)
    setRevoking(null)
    setLoadError('')
    setActionError('')
    setCopiedId(null)
    setNotice('')
    setConfirmId(null)
  }, [chatId, token])

  useEffect(() => {
    if (!chatId || !token) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    const current = ++generation.current
    setLoading(true)
    setLoadError('')
    api.aiChatShares(token, chatId, controller.signal)
      .then((payload) => {
        if (!mounted.current || controller.signal.aborted || current !== generation.current) return
        setShares(readShares(payload, knownTokens.current))
      })
      .catch((error: unknown) => {
        if (!mounted.current || controller.signal.aborted || current !== generation.current) return
        setShares([])
        const message = messageText(error)
        setLoadError(message ? '分享链接加载失败：' + message : '分享链接加载失败，请检查网络后重试。')
      })
      .finally(() => {
        if (mounted.current && !controller.signal.aborted && current === generation.current) setLoading(false)
      })
    return () => controller.abort()
  }, [chatId, token, reloadKey])

  const forgetShare = useCallback((id: string) => {
    knownTokens.current.delete(id)
    urlInputs.current.delete(id)
    setShares((previous) => previous.filter((entry) => entry.id !== id))
    setCopiedId((value) => (value === id ? null : value))
  }, [])

  const createShare = useCallback(async () => {
    if (!chatId || !token || creating || loading || loadError || revoking !== null) return
    const current = generation.current
    setCreating(true)
    setActionError('')
    setNotice('')
    try {
      const payload = await api.createAiChatShare(token, chatId)
      if (!mounted.current || current !== generation.current) return
      const share = readCreatedShare(payload)
      if (!share || !share.token) throw new Error('服务器没有返回可用的链接，请重试。')
      knownTokens.current.set(share.id, share.token)
      setShares((previous) => [share, ...previous.filter((entry) => entry.id !== share.id)].sort(newestFirst))
      setNotice('新链接已创建。它只会在本次会话中显示，请现在复制或保存。')
    } catch (error) {
      if (mounted.current && current === generation.current) setActionError(createErrorText(error))
    } finally {
      if (mounted.current && current === generation.current) setCreating(false)
    }
  }, [chatId, token, creating, loading, loadError, revoking])

  const copyLink = useCallback(async (share: ShareRecord) => {
    if (!share.token) return
    const current = generation.current
    const copied = await copyText(publicUrl(share.token))
    if (!mounted.current || current !== generation.current) return
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
    if (copied) {
      setNotice('')
      setCopiedId(share.id)
      copiedTimer.current = window.setTimeout(() => {
        if (mounted.current) setCopiedId(null)
      }, COPY_FEEDBACK_MS)
      return
    }
    setCopiedId(null)
    setNotice('浏览器阻止了自动复制，请在链接框中手动选择并复制。')
    const field = urlInputs.current.get(share.id)
    field?.focus({ preventScroll: true })
    field?.select()
  }, [])

  /** The snapshot is a same-origin page, so a new tab is the honest preview. */
  const openPreview = useCallback((url: string) => {
    if (!url) return
    if (typeof window === 'undefined') return
    window.open(url, '_blank', 'noopener,noreferrer')
  }, [])

  const revokeShare = useCallback(async (id: string) => {
    if (!chatId || !token || revoking !== null) return
    const current = generation.current
    setRevoking(id)
    setActionError('')
    setConfirmId(null)
    setNotice('')
    try {
      await api.revokeAiChatShare(token, chatId, id)
      if (!mounted.current || current !== generation.current) return
      forgetShare(id)
      setNotice('链接已撤销，旧地址不再可用。')
    } catch (error) {
      if (!mounted.current || current !== generation.current) return
      const status = (error as { status?: unknown } | null)?.status
      if (status === 404) {
        // Already revoked elsewhere: the honest outcome is the same list state.
        forgetShare(id)
        setNotice('这个链接已不存在，已从列表中移除。')
      } else {
        setActionError('撤销链接失败：' + (messageText(error) || '请稍后重试。'))
      }
    } finally {
      if (mounted.current && current === generation.current) setRevoking(null)
    }
  }, [chatId, token, revoking, forgetShare])

  const busy = loading || creating || revoking !== null
  const blockedReason = !token
    ? '登录状态已失效，请重新登录后再分享。'
    : !chatId
      ? '这段对话还没有保存，保存后即可创建分享链接。'
      : ''
  const canCreate = Boolean(chatId && token) && !busy && !loadError
  const statusText = notice || (copiedId ? '链接已复制。' : '')
  const heading = chatTitle.trim() || '未命名对话'

  return <section className="ai-share-panel" aria-labelledby={titleId} aria-describedby={descriptionId} aria-busy={busy}>
    <header className="ai-share-header">
      <div className="ai-share-heading">
        <span className="ai-starter-icon" aria-hidden="true"><ArtIcon name="share" fallback={<Share2 size={16} />} /></span>
        <div>
          <h2 className="ai-share-title" id={titleId}>分享这段对话</h2>
          <p className="ai-share-subtitle" title={heading}>{heading}</p>
        </div>
      </div>
      <button type="button" className="icon-btn" aria-label="关闭分享面板" title="关闭" onClick={onClose}>
        <X size={17} aria-hidden="true" />
      </button>
    </header>

    <div className="share-link-section">
      <b>将要分享的内容</b>
      <p className="share-link-hint" id={descriptionId}>
        任何拿到链接的人都能阅读这段对话的只读快照，无需登录。快照在创建时固定，
        之后的新消息不会出现在已创建的链接里；附件文件、历史版本和其他对话不会被分享。
      </p>
      <div className="share-link-actions">
        <button
          type="button"
          className="primary-btn"
          disabled={!canCreate}
          aria-busy={creating}
          onClick={() => void createShare()}
        >
          {creating
            ? <Loader2 className="motion-breathe" size={15} aria-hidden="true" />
            : <Link2 size={15} aria-hidden="true" />}
          <span>{creating ? '正在创建链接…' : '创建公开链接'}</span>
        </button>
      </div>
      <p className="share-link-hint">只有点击上面的按钮才会生成链接，撤销后立即失效。</p>
      {blockedReason && <p className="share-link-hint">{blockedReason}</p>}
    </div>

    {statusText && <p className="ai-share-status" role="status" aria-live="polite">{statusText}</p>}

    {actionError && <div className="share-load-error" role="alert">
      <span>{actionError}</span>
    </div>}

    <section aria-label="已创建的分享链接">
      <div className="share-members-heading">
        <b>已创建的链接</b>
        <span>{loading ? '加载中…' : shares.length + ' 个'}</span>
      </div>

      {loadError ? <div className="share-load-error" role="alert">
        <p>{loadError}</p>
        <button type="button" className="secondary-btn" disabled={loading} onClick={() => setReloadKey((value) => value + 1)}>
          重新加载
        </button>
      </div> : loading ? <p className="share-empty" role="status">正在加载分享链接…</p> : shares.length === 0
        ? <p className="share-empty">还没有分享链接。创建后会在这里按时间列出，可随时撤销。</p>
        : <div className="share-link-list" role="list" aria-busy={loading}>
          {shares.map((share) => {
            const url = share.token ? publicUrl(share.token) : ''
            const created = formatDate(share.createdAt)
            const meta = [created || '创建时间未知', share.messageCount !== undefined ? share.messageCount + ' 条消息' : '']
              .filter(Boolean)
              .join(' · ')
            const confirming = confirmId === share.id
            const working = revoking === share.id
            return <div className="share-link-item" key={share.id} role="listitem">
              <div className="share-link-info">
                <b>{share.token ? '本次新建的链接' : '已有链接'}</b>
                <small>{meta}</small>
                {share.token ? <label className="share-link-copy">
                  公开链接
                  <input
                    ref={(node) => {
                      if (node) urlInputs.current.set(share.id, node)
                      else urlInputs.current.delete(share.id)
                    }}
                    readOnly
                    value={url}
                    aria-label="公开链接地址"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </label> : <small>出于安全考虑，旧链接不会再次显示。请使用之前保存的地址，或撤销后重新创建。</small>}
              </div>
              <div className="share-link-buttons">
                {share.token !== undefined && <button
                  type="button"
                  className="secondary-btn"
                  disabled={busy}
                  onClick={() => void copyLink(share)}
                >
                  {copiedId === share.id
                    ? <><Check size={14} aria-hidden="true" /><span>已复制</span></>
                    : <><Copy size={14} aria-hidden="true" /><span>复制链接</span></>}
                </button>}
                {share.token !== undefined && <button
                  type="button"
                  className="secondary-btn"
                  disabled={busy}
                  onClick={() => openPreview(url)}
                >预览</button>}
                {confirming ? <>
                  <span className="ai-share-confirm">撤销后链接立即失效。</span>
                  <button type="button" className="danger-btn" disabled={working} onClick={() => void revokeShare(share.id)}>
                    {working ? '撤销中…' : '确认撤销'}
                  </button>
                  <button type="button" className="secondary-btn" disabled={working} onClick={() => setConfirmId(null)}>
                    取消
                  </button>
                </> : <button
                  type="button"
                  className="danger-btn"
                  disabled={busy}
                  onClick={() => {
                    setConfirmId(share.id)
                    setActionError('')
                  }}
                >
                  撤销
                </button>}
              </div>
            </div>
          })}
        </div>}
    </section>

    {!loadError && <p className="share-link-hint">
      <AlertCircle size={12} aria-hidden="true" /> 链接持有者只能看到创建时保存的快照，不会获得继续提问或编辑的权限。
    </p>}
  </section>
}
