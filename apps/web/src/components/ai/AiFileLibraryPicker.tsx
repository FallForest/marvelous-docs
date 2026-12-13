import { useEffect, useId, useRef, useState } from 'react'
import type { AiFileMetadata } from '../../lib/ai'
import { api } from '../../lib/endpoints'
import { isAiRasterMime } from '../../lib/ai/assets'
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_FILES, MAX_ATTACHMENT_TOTAL_BYTES } from '../../lib/ai/limits'
import { formatFileSize, relativeTime } from '../../lib/format'
import { Dialog } from '../ui/Dialog'
import '../../styles/ai-project-document-picker.css'

export type AiFileLibraryPickerProps = {
  token: string
  stagedFileIds: readonly string[]
  stagedCount: number
  stagedBytes: number
  imageOnly?: boolean
  sharedProject?: boolean
  onConfirm: (files: readonly AiFileMetadata[]) => void
  onClose: () => void
}

/** Metadata-only, paged chooser for the signed-in user's saved attachments. */
export default function AiFileLibraryPicker({
  token, stagedFileIds, stagedCount, stagedBytes, imageOnly = false, sharedProject = false, onConfirm, onClose,
}: AiFileLibraryPickerProps) {
  const inputId = useId()
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [files, setFiles] = useState<Array<AiFileMetadata & { createdAt: string }>>([])
  const [selected, setSelected] = useState<Map<string, AiFileMetadata>>(new Map())
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const abortRef = useRef<AbortController | null>(null)
  const staged = new Set(stagedFileIds)
  const searching = loading || query !== debouncedQuery

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 250)
    return () => window.clearTimeout(timer)
  }, [query])

  useEffect(() => {
    const controller = new AbortController()
    abortRef.current?.abort()
    abortRef.current = controller
    setLoading(true)
    setLoadingMore(false)
    setError('')
    setFiles([])
    setNextCursor(null)
    void api.aiFileLibrary(token, debouncedQuery, null, controller.signal).then((page) => {
      if (controller.signal.aborted) return
      setFiles(page.files)
      setNextCursor(page.nextCursor)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error && cause.message ? cause.message : '无法加载附件库，请重试。')
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
      if (abortRef.current === controller) abortRef.current = null
    })
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [token, debouncedQuery, retry])

  const cap = imageOnly ? 1 : Math.max(0, MAX_ATTACHMENT_FILES - stagedCount)
  const alreadyBytes = imageOnly ? 0 : stagedBytes
  const selectedBytes = [...selected.values()].reduce((sum, file) => sum + file.size, 0)
  const canSelect = (file: AiFileMetadata) => !staged.has(file.id)
    && (selected.has(file.id) || selected.size < cap)
    && file.size <= MAX_ATTACHMENT_BYTES
    && (imageOnly || alreadyBytes + selectedBytes + file.size <= MAX_ATTACHMENT_TOTAL_BYTES)

  function toggle(file: AiFileMetadata) {
    setSelected((current) => {
      const next = new Map(current)
      if (next.has(file.id)) next.delete(file.id)
      else if (canSelect(file)) {
        const { id, name, mimeType, size } = file
        next.set(id, { id, name, mimeType, size })
      }
      return next
    })
  }

  async function loadNext() {
    if (!nextCursor || searching || abortRef.current) return
    const cursor = nextCursor
    const controller = new AbortController()
    abortRef.current = controller
    setLoadingMore(true)
    setError('')
    try {
      const page = await api.aiFileLibrary(token, debouncedQuery, cursor, controller.signal)
      if (!controller.signal.aborted) {
        setFiles((current) => [...current, ...page.files.filter((file) => !current.some((entry) => entry.id === file.id))])
        setNextCursor(page.nextCursor)
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error && cause.message ? cause.message : '无法加载更多附件，请重试。')
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false)
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  const visible = imageOnly ? files.filter((file) => isAiRasterMime(file.mimeType)) : files
  const available = cap - selected.size
  const privacyHint = sharedProject
    ? '所选附件会随消息提供给项目成员；这不会授予他们访问你的附件库或其他文件的权限。'
    : '附件仅作为本次对话的输入。'

  return <Dialog title="从附件库添加" description={privacyHint} onClose={onClose}>
    <div className="ai-project-document-picker-body ai-chat-document-picker ai-file-library-picker">
      <label htmlFor={inputId}>搜索附件名称</label>
      <input id={inputId} className="ai-project-sources__input" type="search" maxLength={255} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="输入名称搜索" autoFocus />
      {stagedCount > 0 && <p role="status">当前已有 {stagedCount} 个附件（{formatFileSize(stagedBytes)}）。已添加到对话的文件不能重复选择。</p>}
      {searching && <p role="status">正在加载附件库…</p>}
      {!searching && error && <div className="ai-project-document-picker-error" role="alert">{error} <button className="ai-project-sources__button" type="button" onClick={() => nextCursor ? void loadNext() : setRetry((value) => value + 1)}>重试</button></div>}
      {!searching && !error && files.length === 0 && <p>附件库中没有匹配的文件。</p>}
      {!searching && files.length > 0 && <div className="ai-project-document-picker-list" role="group" aria-label="个人附件">
        {visible.map((file) => {
          const checked = selected.has(file.id)
          const isStaged = staged.has(file.id)
          const tooLarge = file.size > MAX_ATTACHMENT_BYTES
          const disabled = !checked && (!canSelect(file) || isStaged)
          return <label key={file.id} className={'ai-chat-document-picker-row' + (checked ? ' is-selected' : '')}>
            <input type="checkbox" checked={checked} disabled={disabled} onChange={() => toggle(file)} />
            <span className="ai-project-document-picker-title" title={file.name}>{file.name}</span>
            <span className="ai-project-document-picker-state">{isStaged ? '已在对话中' : tooLarge ? '超过 8 MiB' : [formatFileSize(file.size), relativeTime(file.createdAt)].filter(Boolean).join(' · ')}</span>
          </label>
        })}
        {visible.length === 0 && <p>{nextCursor ? '本页没有可用图片。' : '附件库中没有可用于此模式的图片。'}</p>}
      </div>}
      {nextCursor && !searching && <button className="ai-project-sources__button" type="button" disabled={loadingMore} onClick={() => void loadNext()}>{loadingMore ? '正在加载…' : '加载更多'}</button>}
      <p role="status">已选择 {selected.size} 个（{formatFileSize(selectedBytes)}），还可添加 {available} 个。单个附件最多 8 MiB，总计最多 16 MiB。</p>
      <div className="ai-chat-document-picker-actions">
        <button className="secondary-btn" type="button" onClick={onClose}>取消</button>
        <button className="primary-btn" type="button" disabled={selected.size === 0} onClick={() => { onConfirm([...selected.values()]); onClose() }}>添加到对话</button>
      </div>
    </div>
  </Dialog>
}
