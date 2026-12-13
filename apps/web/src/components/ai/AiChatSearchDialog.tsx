import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent, SyntheticEvent } from 'react'
import { Search, X } from 'lucide-react'
import ArtIcon from '../ui/ArtIcon'
import { api } from '../../lib/endpoints'
import { createFocusReturn } from '../../lib/focus'
import { relativeTime } from '../../lib/format'
import type { AiChatSearchHit } from '../../lib/ai/types'
import '../../styles/ai-chat-search.css'

export type AiChatSearchDialogProps = {
  token: string
  onClose: () => void
  onSelect: (hit: AiChatSearchHit) => Promise<boolean>
  selectionBlockedReason?: string
}

function Highlight({ value, query }: { value: string; query: string }) {
  const needle = query.trim()
  const start = needle ? value.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase()) : -1
  if (start < 0) return <>{value}</>
  return <>{value.slice(0, start)}<mark>{value.slice(start, start + needle.length)}</mark>{value.slice(start + needle.length)}</>
}

export default function AiChatSearchDialog({ token, onClose, onSelect, selectionBlockedReason }: AiChatSearchDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const closedRef = useRef(false)
  const selectingRef = useRef(false)
  const activeAbortRef = useRef<AbortController | null>(null)
  const titleId = useId()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<AiChatSearchHit[]>([])
  const [resultQuery, setResultQuery] = useState<string | null>(null)
  const [active, setActive] = useState(-1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selecting, setSelecting] = useState(false)
  const [retry, setRetry] = useState(0)

  const close = () => {
    if (closedRef.current) return
    const dialog = dialogRef.current
    if (!dialog?.open) return
    closedRef.current = true
    activeAbortRef.current?.abort()
    dialog.close()
    onClose()
  }

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const focusReturn = createFocusReturn()
    focusReturn.record()
    closedRef.current = false
    if (!dialog.open) dialog.showModal()
    inputRef.current?.focus({ preventScroll: true })
    return () => {
      closedRef.current = true
      if (dialog.open) dialog.close()
      focusReturn.restore({ overlay: dialog })
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    activeAbortRef.current = controller
    setLoading(true)
    setError('')
    setResultQuery(null)
    setHits([])
    setActive(-1)
    const timer = window.setTimeout(() => {
      void api.searchAiChats(token, query.trim(), controller.signal).then(({ hits: next }) => {
        if (controller.signal.aborted) return
        setHits(next)
        setResultQuery(query.trim())
      }).catch(() => {
        if (controller.signal.aborted) return
        setError('搜索未能完成。请检查网络后重试。')
        setResultQuery(query.trim())
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    }, query.trim() ? 180 : 0)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      if (activeAbortRef.current === controller) activeAbortRef.current = null
    }
  }, [query, retry, token])

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault()
    event.stopPropagation()
    close()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === 'Escape') {
      if (event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.nativeEvent.isComposing || event.target !== inputRef.current || selectionBlockedReason || selecting || !shown.length) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const nextIndex = active < 0 ? (event.key === 'ArrowUp' ? shown.length - 1 : 0) : (active + delta + shown.length) % shown.length
      setActive(nextIndex)
      const targetIndex = nextIndex
      requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`${listId}-${targetIndex}`)}`)?.scrollIntoView({ block: 'nearest' }))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      void choose(shown[active >= 0 ? active : 0])
    }
  }

  async function choose(hit: AiChatSearchHit) {
    if (selectionBlockedReason || selectingRef.current) return
    selectingRef.current = true
    activeAbortRef.current?.abort()
    setSelecting(true)
    setError('')
    try {
      if (await onSelect(hit)) close()
      else setError('未能打开这段对话。请重试，或先关闭当前生成任务。')
    } catch {
      setError('未能打开这段对话。请检查网络后重试。')
    } finally {
      selectingRef.current = false
      if (!closedRef.current) setSelecting(false)
    }
  }

  const shown = resultQuery === query.trim() ? hits : []

  return <dialog ref={dialogRef} className="ai-chat-search" aria-labelledby={titleId} aria-modal="true" onCancel={onCancel} onKeyDown={handleKeyDown}>
    <header className="ai-chat-search__header">
      <div className="ai-chat-search__heading"><ArtIcon name="search" fallback={<Search size={18} aria-hidden="true" />} /><h2 id={titleId}>搜索对话</h2></div>
      <button type="button" className="ai-chat-search__close" aria-label="关闭搜索" onClick={close}><X size={18} /></button>
    </header>
    <div className="ai-chat-search__field">
      <ArtIcon name="search" fallback={<Search size={17} aria-hidden="true" />} />
      <input ref={inputRef} role="combobox" aria-expanded="true" aria-autocomplete="list" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索对话标题或内容" aria-label="搜索对话标题或内容" aria-controls={listId} aria-activedescendant={active >= 0 && shown[active] ? `${listId}-${active}` : undefined} />
      {query && <button type="button" aria-label="清除搜索" onClick={() => { setQuery(''); inputRef.current?.focus() }}><X size={15} /></button>}
    </div>
    {selectionBlockedReason && <p className="ai-chat-search__notice">{selectionBlockedReason}</p>}
    <div id={listId} className="ai-chat-search__results" role="listbox" aria-label="对话搜索结果" aria-busy={loading}>
      {loading && <p className="ai-chat-search__status">正在搜索…</p>}
      {!loading && error && <p className="ai-chat-search__status" role="alert">{error} <button type="button" onClick={() => setRetry((value) => value + 1)}>重试</button></p>}
      {!loading && !error && shown.length === 0 && <p className="ai-chat-search__status">{query.trim() ? '没有找到匹配的对话。' : '暂无最近对话。'}</p>}
      {shown.map((hit, index) => <div key={hit.id} id={`${listId}-${index}`} role="option" aria-selected={active === index} aria-disabled={!!selectionBlockedReason || selecting} className={'ai-chat-search__hit' + (active === index ? ' is-active' : '')} onMouseEnter={() => setActive(index)} onClick={() => void choose(hit)}>
        <span className="ai-chat-search__title"><span className="ai-chat-search__title-text"><Highlight value={hit.title || '未命名对话'} query={query} /></span>{hit.archived && <span className="ai-chat-search__badge">已归档</span>}</span>
        <span className="ai-chat-search__caption">{hit.projectName ? `项目 · ${hit.projectName}` : '个人对话'} · {relativeTime(hit.updatedAt)}</span>
        {hit.match && <span className="ai-chat-search__snippet">{hit.match.before}<mark>{hit.match.text}</mark>{hit.match.after}</span>}
      </div>)}
    </div>
    <footer className="ai-chat-search__footer"><span>↑↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span></footer>
  </dialog>
}
