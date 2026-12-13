import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Link2, Loader2 } from 'lucide-react'
import { api, type ManagedAiChatShare } from '../../lib/endpoints'
import { formatDate } from '../../lib/format'
import ArtIcon from '../ui/ArtIcon'

type Props = { token: string }

export default function ManagedChatShares({ token }: Props) {
  const panelId = useId()
  const [open, setOpen] = useState(false)
  const [shares, setShares] = useState<ManagedAiChatShare[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [confirmAll, setConfirmAll] = useState(false)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [revokingAll, setRevokingAll] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const generation = useRef(0)
  const mounted = useRef(true)
  const abort = useRef<AbortController | null>(null)
  const firstRequestStarted = useRef(false)
  const revealOnFirstSettle = useRef(false)
  const panel = useRef<HTMLDivElement>(null)
  const disclosure = useRef<HTMLButtonElement>(null)
  const bulkButton = useRef<HTMLButtonElement>(null)
  const bulkConfirmButton = useRef<HTMLButtonElement>(null)
  const rowButtons = useRef(new Map<string, HTMLButtonElement>())
  const confirmButtons = useRef(new Map<string, HTMLButtonElement>())
  const focusAfterRender = useRef<string | 'bulk' | 'disclosure' | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      generation.current += 1
      abort.current?.abort()
      rowButtons.current.clear()
    }
  }, [])

  useEffect(() => {
    generation.current += 1
    abort.current?.abort()
    setShares([])
    setNextCursor(null)
    setLoading(false)
    setLoadingMore(false)
    setError('')
    setActionError('')
    setNotice('')
    setConfirmId(null)
    setConfirmAll(false)
    setRevoking(null)
    setRevokingAll(false)
  }, [token])

  useEffect(() => {
    if (!open || !token) return
    if (revealOnFirstSettle.current) firstRequestStarted.current = true
    const controller = new AbortController()
    abort.current = controller
    const current = ++generation.current
    setShares([])
    setNextCursor(null)
    setError('')
    setActionError('')
    setNotice('')
    setLoading(true)
    api.managedAiChatShares(token, undefined, controller.signal)
      .then(page => {
        if (!mounted.current || controller.signal.aborted || current !== generation.current) return
        setShares(page.shares)
        setNextCursor(page.nextCursor)
      })
      .catch((reason: unknown) => {
        if (!mounted.current || controller.signal.aborted || current !== generation.current) return
        setError(reason instanceof Error ? reason.message : '共享链接加载失败，请重试。')
      })
      .finally(() => {
        if (mounted.current && !controller.signal.aborted && current === generation.current) setLoading(false)
      })
    return () => controller.abort()
  }, [open, token, reloadKey])

  useLayoutEffect(() => {
    if (!open || loading || !revealOnFirstSettle.current || !firstRequestStarted.current) return
    revealOnFirstSettle.current = false
    firstRequestStarted.current = false
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    panel.current?.scrollIntoView({ block: 'start', behavior: reducedMotion ? 'instant' : 'smooth' })
  }, [open, loading, shares, error])

  useLayoutEffect(() => {
    if (confirmAll) {
      bulkConfirmButton.current?.focus({ preventScroll: true })
      return
    }
    if (confirmId) {
      confirmButtons.current.get(confirmId)?.focus({ preventScroll: true })
      return
    }
    const target = focusAfterRender.current
    if (!target) return
    focusAfterRender.current = null
    if (target === 'bulk') bulkButton.current?.focus({ preventScroll: true })
    else if (target === 'disclosure') disclosure.current?.focus({ preventScroll: true })
    else rowButtons.current.get(target)?.focus({ preventScroll: true })
  }, [shares, confirmId, confirmAll])

  async function loadMore() {
    if (!nextCursor || loadingMore || loading || revoking !== null || revokingAll || !token) return
    const current = generation.current
    const controller = new AbortController()
    abort.current = controller
    setLoadingMore(true)
    setError('')
    try {
      const page = await api.managedAiChatShares(token, nextCursor, controller.signal)
      if (!mounted.current || controller.signal.aborted || current !== generation.current) return
      setShares(previous => [...previous, ...page.shares.filter(item => !previous.some(old => old.id === item.id))])
      setNextCursor(page.nextCursor)
    } catch (reason) {
      if (mounted.current && !controller.signal.aborted && current === generation.current) {
        setError(reason instanceof Error ? reason.message : '更多共享链接加载失败，请重试。')
      }
    } finally {
      if (mounted.current && !controller.signal.aborted && current === generation.current) setLoadingMore(false)
    }
  }

  function reload() {
    if (revoking !== null || revokingAll) return
    generation.current += 1
    abort.current?.abort()
    setShares([])
    setNextCursor(null)
    setError('')
    setLoading(true)
    setLoadingMore(false)
    setReloadKey(value => value + 1)
  }

  async function revokeOne(share: ManagedAiChatShare) {
    if (revoking || revokingAll) return
    const index = shares.findIndex(item => item.id === share.id)
    const neighbor = shares[index + 1] ?? shares[index - 1]
    const current = generation.current
    setRevoking(share.id)
    setConfirmId(null)
    setActionError('')
    setNotice('')
    try {
      await api.revokeAiChatShare(token, share.chatId, share.id)
      if (!mounted.current || current !== generation.current) return
      focusAfterRender.current = neighbor?.id ?? 'disclosure'
      setShares(previous => previous.filter(item => item.id !== share.id))
      setNotice('共享链接已撤销；原对话仍保留在历史记录中。')
    } catch (reason) {
      if (!mounted.current || current !== generation.current) return
      if ((reason as { status?: number })?.status === 404) {
        focusAfterRender.current = neighbor?.id ?? 'disclosure'
        setShares(previous => previous.filter(item => item.id !== share.id))
        setNotice('该链接已不存在；原对话仍保留在历史记录中。')
      } else {
        focusAfterRender.current = share.id
        setActionError(reason instanceof Error ? reason.message : '撤销链接失败，请稍后重试。')
      }
    } finally {
      if (mounted.current && current === generation.current) setRevoking(null)
    }
  }

  async function revokeEverything() {
    if (revoking || revokingAll) return
    const current = generation.current
    setRevokingAll(true)
    setConfirmAll(false)
    setActionError('')
    setNotice('')
    try {
      const result = await api.revokeAllAiChatShares(token)
      if (!mounted.current || current !== generation.current) return
      setShares([])
      setNextCursor(null)
      focusAfterRender.current = 'disclosure'
      setNotice(`已撤销 ${result.revoked} 个共享链接；原对话仍保留在历史记录中。`)
    } catch (reason) {
      if (mounted.current && current === generation.current) {
        setActionError(reason instanceof Error ? reason.message : '撤销全部链接失败，请稍后重试。')
      }
    } finally {
      if (mounted.current && current === generation.current) setRevokingAll(false)
    }
  }

  const busy = loading || loadingMore || revoking !== null || revokingAll

  return <section className="app-settings-card app-settings-provider-card managed-chat-shares">
    <button
      ref={disclosure}
      type="button"
      className="app-settings-disclosure"
      disabled={revoking !== null || revokingAll}
      aria-expanded={open}
      aria-controls={panelId}
      onClick={() => {
        if (open) {
          revealOnFirstSettle.current = false
          firstRequestStarted.current = false
          abort.current?.abort()
          setShares([])
          setNextCursor(null)
          setError('')
          setLoading(false)
          setLoadingMore(false)
          setConfirmId(null)
          setConfirmAll(false)
          setOpen(false)
        } else {
          revealOnFirstSettle.current = true
          firstRequestStarted.current = false
          setOpen(true)
        }
      }}
    >
      <span className="app-settings-disclosure-copy">
        <b><ArtIcon name="share" fallback={<Link2 size={15} aria-hidden="true" />} />管理共享链接</b>
        <small>查看并撤销你创建的 AI 对话公开链接。</small>
      </span>
      <ChevronDown className="app-settings-disclosure-icon" size={18} aria-hidden="true" />
    </button>
    {open && <div ref={panel} id={panelId} className="managed-chat-shares-body" aria-busy={busy}>
      <p className="share-link-hint">这里列出你在当前工作区创建的公开链接。撤销后地址立即失效，原对话仍会保留。</p>
      <p className="share-link-hint">完整地址仅在创建链接时提供。</p>
      {notice && <p className="managed-chat-shares-status" role="status" aria-live="polite">{notice}</p>}
      {actionError && <p className="share-load-error" role="alert">{actionError}</p>}
      <div className="managed-chat-shares-toolbar">
        <b>共享链接</b>
        <div className="share-link-buttons">
          {confirmAll ? <>
            <span className="ai-share-confirm">撤销所有共享链接？原对话会保留。</span>
            <button ref={bulkConfirmButton} type="button" className="danger-btn" disabled={revokingAll || revoking !== null} onClick={() => void revokeEverything()}>{revokingAll ? '撤销中…' : '确认全部撤销'}</button>
            <button type="button" className="secondary-btn" onClick={() => { focusAfterRender.current = 'bulk'; setConfirmAll(false) }}>取消</button>
          </> : <button ref={bulkButton} type="button" className="danger-btn" disabled={busy || shares.length === 0} onClick={() => { setConfirmId(null); setConfirmAll(true); setActionError('') }}>撤销全部链接</button>}
        </div>
      </div>
      {loading ? <p className="share-empty" role="status">正在加载共享链接…</p>
        : error && shares.length === 0 ? <div className="share-load-error" role="alert"><p>{error}</p><button type="button" className="secondary-btn" disabled={revoking !== null || revokingAll} onClick={reload}>重新加载</button></div>
          : shares.length === 0 ? <p className="share-empty">还没有共享链接。</p>
            : <div className="share-link-list managed-chat-shares-list" role="list">
              {shares.map((share) => {
                const date = formatDate(share.createdAt) || '创建时间未知'
                const confirming = confirmId === share.id
                return <article className="share-link-item" role="listitem" key={share.id}>
                  <div className="share-link-info">
                    <b title={share.title}>{share.title.trim() || '未命名对话'}</b>
                    <small>{date}</small>
                  </div>
                  <div className="share-link-buttons">
                    {confirming ? <>
                      <span className="ai-share-confirm">撤销后公开地址立即失效。</span>
                      <button ref={node => { if (node) confirmButtons.current.set(share.id, node); else confirmButtons.current.delete(share.id) }} type="button" className="danger-btn" disabled={revoking !== null} onClick={() => void revokeOne(share)}>{revoking === share.id ? <><Loader2 size={14} className="motion-breathe" aria-hidden="true" />撤销中…</> : '确认撤销链接'}</button>
                      <button type="button" className="secondary-btn" disabled={revoking !== null} onClick={() => { focusAfterRender.current = share.id; setConfirmId(null) }}>取消</button>
                    </> : <button
                      ref={node => { if (node) rowButtons.current.set(share.id, node); else rowButtons.current.delete(share.id) }}
                      type="button"
                      className="danger-btn"
                      disabled={busy}
                      aria-label={`撤销“${share.title.trim() || '未命名对话'}”的共享链接`}
                      onClick={() => { setConfirmAll(false); setConfirmId(share.id); setActionError('') }}
                    >撤销链接</button>}
                  </div>
                </article>
              })}
            </div>}
      {error && shares.length > 0 && <div className="share-load-error" role="alert"><p>{error}</p><button type="button" className="secondary-btn" disabled={revoking !== null || revokingAll} onClick={() => void loadMore()}>重试</button></div>}
      {nextCursor && !error && <button type="button" className="secondary-btn managed-chat-shares-more" disabled={busy} onClick={() => void loadMore()}>{loadingMore ? '正在加载…' : '加载更多'}</button>}
    </div>}
  </section>
}
