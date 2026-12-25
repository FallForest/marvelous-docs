import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type SyntheticEvent,
} from 'react'
import { api } from '../../lib/endpoints'
import { createFocusReturn } from '../../lib/focus'
import {
  MAX_AI_MEMORY_CHARS,
  MAX_AI_PROJECT_MEMORIES,
  type AiProjectMemorySummary,
  type AiProjectSavedMemory,
} from '../../lib/ai/memory-command'
import type { AiProjectMemoryMode } from '../../lib/ai'
import '../../styles/ai-project-memory.css'

export type AiProjectMemoryDialogProps = {
  token: string
  project: { id: string; name: string }
  readOnly?: boolean
  onClose: () => void
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : dateFormatter.format(date)
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError'
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return '操作失败，请稍后重试。'
}

function sortProjectMemories(list: AiProjectSavedMemory[]): AiProjectSavedMemory[] {
  return [...list].sort((a, b) => {
    const aPinned = a.pinned ? 1 : 0
    const bPinned = b.pinned ? 1 : 0
    if (aPinned !== bPinned) return bPinned - aPinned
    const aTime = new Date(a.updatedAt).getTime()
    const bTime = new Date(b.updatedAt).getTime()
    return (Number.isNaN(bTime) ? 0 : bTime) - (Number.isNaN(aTime) ? 0 : aTime)
  })
}

function summaryNoteBody(text: string): string {
  const marker = '\n依据：'
  const idx = text.lastIndexOf(marker)
  return (idx >= 0 ? text.slice(0, idx) : text).trim().slice(0, MAX_AI_MEMORY_CHARS)
}

export default function AiProjectMemoryDialog({
  token,
  project,
  readOnly = false,
  onClose,
}: AiProjectMemoryDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closedRef = useRef(false)
  const titleId = useId()
  const inputId = useId()

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [memoryMode, setMemoryMode] = useState<AiProjectMemoryMode>('project-only')
  const [writable, setWritable] = useState(!readOnly)
  const [memories, setMemories] = useState<AiProjectSavedMemory[]>([])
  const [summary, setSummary] = useState<AiProjectMemorySummary | null>(null)

  const [draft, setDraft] = useState('')
  const [adding, setAdding] = useState(false)
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [promotingIndex, setPromotingIndex] = useState<number | null>(null)
  const [syncing, setSyncing] = useState(false)

  const canWrite = writable && !readOnly
  const atLimit = memories.length >= MAX_AI_PROJECT_MEMORIES
  const busy = adding || updatingId !== null || deletingId !== null || promotingIndex !== null || syncing

  const close = useCallback(() => {
    if (closedRef.current) return
    const dialog = dialogRef.current
    if (!dialog?.open) return
    closedRef.current = true
    dialog.close()
    onClose()
  }, [onClose])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const focusReturn = createFocusReturn()
    focusReturn.record()
    closedRef.current = false
    if (!dialog.open) dialog.showModal()
    dialog.querySelector<HTMLElement>('.ai-project-memory__close')?.focus({ preventScroll: true })
    return () => {
      closedRef.current = true
      if (dialog.open) dialog.close()
      focusReturn.restore({ overlay: dialog })
    }
  }, [])

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      setLoadError(null)
      try {
        const data = await api.aiProjectMemories(token, project.id, signal)
        setMemoryMode(data.memoryMode)
        setWritable(data.writable)
        setMemories(sortProjectMemories(Array.isArray(data.memories) ? data.memories : []))
        setSummary(data.summary ?? null)
      } catch (caught) {
        if (isAbort(caught)) return
        setLoadError(messageOf(caught))
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [project.id, token],
  )

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault()
    event.stopPropagation()
    close()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    close()
  }

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!canWrite || !text || adding || atLimit) return
    setAdding(true)
    setError(null)
    setNotice(null)
    try {
      const data = await api.addAiProjectMemory(token, project.id, { text })
      setMemories((previous) => sortProjectMemories([data.memory, ...previous]))
      setDraft('')
      setNotice('已添加一条项目记忆。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setAdding(false)
    }
  }

  async function handleTogglePin(memory: AiProjectSavedMemory) {
    if (!canWrite || busy) return
    setUpdatingId(memory.id)
    setError(null)
    setNotice(null)
    try {
      const data = await api.updateAiProjectMemory(token, project.id, memory.id, { pinned: !memory.pinned })
      setMemories((previous) => sortProjectMemories(previous.map((item) => (item.id === memory.id ? data.memory : item))))
      setNotice(data.memory.pinned ? '已置顶该条项目记忆。' : '已取消置顶。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setUpdatingId(null)
    }
  }

  async function handleSaveEdit(memoryId: string) {
    const text = editDraft.trim()
    if (!canWrite || !text || updatingId !== null) return
    setUpdatingId(memoryId)
    setError(null)
    setNotice(null)
    try {
      const data = await api.updateAiProjectMemory(token, project.id, memoryId, { text })
      setMemories((previous) => sortProjectMemories(previous.map((item) => (item.id === memoryId ? data.memory : item))))
      setEditingId(null)
      setEditDraft('')
      setNotice('已更新该条项目记忆。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setUpdatingId(null)
    }
  }

  async function handleDelete(memoryId: string) {
    if (!canWrite || deletingId !== null) return
    setDeletingId(memoryId)
    setError(null)
    setNotice(null)
    try {
      await api.deleteAiProjectMemory(token, project.id, memoryId)
      setMemories((previous) => previous.filter((item) => item.id !== memoryId))
      setPendingDeleteId(null)
      setNotice('已删除该条项目记忆。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setDeletingId(null)
    }
  }

  async function handlePromoteSummary(noteText: string, index: number) {
    const text = summaryNoteBody(noteText)
    if (!canWrite || !text || busy || atLimit) return
    setPromotingIndex(index)
    setError(null)
    setNotice(null)
    try {
      const data = await api.addAiProjectMemory(token, project.id, { text })
      setMemories((previous) => sortProjectMemories([data.memory, ...previous]))
      setNotice('已将该条自动归纳固定为项目记忆。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setPromotingIndex(null)
    }
  }

  async function handleSyncFromHistory() {
    if (!canWrite || syncing || memoryMode === 'off') return
    setSyncing(true)
    setError(null)
    setNotice(null)
    try {
      const result = await api.syncAiProjectMemories(token, project.id)
      setMemories(sortProjectMemories(Array.isArray(result.memories) ? result.memories : []))
      if (!result.applied.length) {
        setNotice('已扫描项目历史对话，暂未发现需要新增或更新的新项目记忆。')
      } else {
        const added = result.applied.filter((item) => item.op === 'added').length
        const updated = result.applied.filter((item) => item.op === 'updated').length
        const parts: string[] = []
        if (added > 0) parts.push(`新增 ${added} 条`)
        if (updated > 0) parts.push(`更新 ${updated} 条`)
        setNotice(`已从历史对话自动提炼项目记忆：${parts.join('、') || `变更 ${result.applied.length} 条`}。`)
      }
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setSyncing(false)
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="ai-project-memory"
      aria-labelledby={titleId}
      aria-modal="true"
      aria-busy={loading || busy}
      onCancel={onCancel}
      onKeyDown={onKeyDown}
    >
      <header className="ai-project-memory__header">
        <div className="ai-project-memory__heading">
          <h2 id={titleId} className="ai-project-memory__title">项目记忆</h2>
          <p className="ai-project-memory__subtitle" title={project.name}>{project.name}</p>
        </div>
        <button type="button" className="ai-project-memory__close" onClick={close} aria-label="关闭">
          关闭
        </button>
      </header>

      <div className="ai-project-memory__body">
        {notice ? <p role="status" aria-live="polite" className="ai-project-memory__notice">{notice}</p> : null}
        {error ? <p role="alert" className="ai-project-memory__error">{error}</p> : null}

        {loading ? (
          <div role="status" aria-live="polite" className="ai-project-memory__state">
            正在加载项目记忆…
          </div>
        ) : loadError ? (
          <div className="ai-project-memory__state">
            <p role="alert" className="ai-project-memory__error">加载失败：{loadError}</p>
            <button type="button" className="ai-project-memory__secondary" onClick={() => void load()}>
              重试
            </button>
          </div>
        ) : (
          <>
            <div className={'ai-project-memory__banner' + (memoryMode === 'off' ? ' is-off' : '')}>
              {memoryMode === 'off'
                ? '当前项目的记忆范围已设为「关闭跨对话参考」，已保存的项目记忆暂不会在回答中生效。你可以在项目设置中调整记忆范围。'
                : memoryMode === 'default'
                  ? '当前项目使用「默认记忆」：对话会结合以下项目记忆（优先已置顶及与当前问题相关的条目，最多 10 条），并按全局设置参考账号记忆与历史。'
                  : '当前项目使用「仅项目记忆」：对话会结合以下项目记忆（优先已置顶及与当前问题相关的条目，最多 10 条），不会混入个人账号记忆。'}
            </div>

            <section className="ai-project-memory__section" aria-label="已保存的项目记忆">
              <div className="ai-project-memory__section-head">
                <h3 className="ai-project-memory__section-title">
                  已保存的项目记忆（{memories.length}/{MAX_AI_PROJECT_MEMORIES}）
                </h3>
                {canWrite && memoryMode !== 'off' ? (
                  <button
                    type="button"
                    className="ai-project-memory__secondary"
                    disabled={busy}
                    onClick={() => void handleSyncFromHistory()}
                  >
                    {syncing ? '提炼中…' : '从历史对话自动提炼'}
                  </button>
                ) : !canWrite ? (
                  <span className="ai-project-memory__section-meta">仅查看</span>
                ) : null}
              </div>

              {canWrite ? (
                <form className="ai-project-memory__form" onSubmit={(event) => void handleAdd(event)}>
                  <div className="ai-project-memory__input-row">
                    <input
                      id={inputId}
                      type="text"
                      className="ai-project-memory__input"
                      value={draft}
                      onChange={(event) => {
                        setDraft(event.target.value)
                        setNotice(null)
                      }}
                      maxLength={MAX_AI_MEMORY_CHARS}
                      disabled={adding || atLimit}
                      placeholder="例如：本项目后端使用 Fastify + PostgreSQL 16，接口统一返回驼峰字段。"
                      aria-label="新增项目记忆"
                    />
                    <button
                      type="submit"
                      className="ai-project-memory__primary"
                      disabled={adding || draft.trim().length === 0 || atLimit}
                    >
                      {adding ? '添加中…' : '添加记忆'}
                    </button>
                  </div>
                  <p className="ai-project-memory__count">
                    {draft.length} / {MAX_AI_MEMORY_CHARS} 字符
                  </p>
                </form>
              ) : null}

              {memories.length === 0 ? (
                <p className="ai-project-memory__empty">
                  {canWrite ? '还没有保存的项目记忆。添加项目共识、约束或关键背景，AI 会在项目对话中自动参考。' : '该项目暂无保存的记忆。'}
                </p>
              ) : (
                <ul className="ai-project-memory__list">
                  {memories.map((memory) => {
                    const editing = editingId === memory.id
                    const confirming = pendingDeleteId === memory.id
                    const itemBusy = updatingId === memory.id || deletingId === memory.id
                    return (
                      <li key={memory.id} className="ai-project-memory__row">
                        {editing ? (
                          <div className="ai-project-memory__row-body">
                            <input
                              type="text"
                              className="ai-project-memory__input"
                              value={editDraft}
                              onChange={(event) => setEditDraft(event.target.value)}
                              maxLength={MAX_AI_MEMORY_CHARS}
                              disabled={itemBusy}
                              aria-label="编辑项目记忆"
                              onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  void handleSaveEdit(memory.id)
                                } else if (event.key === 'Escape') {
                                  event.preventDefault()
                                  event.stopPropagation()
                                  setEditingId(null)
                                  setEditDraft('')
                                }
                              }}
                            />
                            <div className="ai-project-memory__row-actions">
                              <span className="ai-project-memory__count">
                                {editDraft.length} / {MAX_AI_MEMORY_CHARS} 字符
                              </span>
                              <button
                                type="button"
                                className="ai-project-memory__primary"
                                disabled={itemBusy || editDraft.trim().length === 0}
                                onClick={() => void handleSaveEdit(memory.id)}
                              >
                                {updatingId === memory.id ? '保存中…' : '保存'}
                              </button>
                              <button
                                type="button"
                                className="ai-project-memory__secondary"
                                disabled={itemBusy}
                                onClick={() => {
                                  setEditingId(null)
                                  setEditDraft('')
                                }}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="ai-project-memory__row-body">
                              <p className="ai-project-memory__row-text">{memory.text}</p>
                              <p className="ai-project-memory__row-meta">
                                {memory.pinned ? <span className="ai-project-memory__badge">已置顶</span> : null}
                                {memory.source === 'automatic' ? (
                                  <span className="ai-project-memory__section-meta">自动生成</span>
                                ) : null}
                                <span>{formatDate(memory.updatedAt)}</span>
                              </p>
                            </div>
                            {canWrite ? (
                              confirming ? (
                                <div className="ai-project-memory__row-actions">
                                  <span className="ai-project-memory__confirm-text">确认删除？</span>
                                  <button
                                    type="button"
                                    className="ai-project-memory__danger"
                                    disabled={deletingId === memory.id}
                                    onClick={() => void handleDelete(memory.id)}
                                  >
                                    {deletingId === memory.id ? '删除中…' : '确认删除'}
                                  </button>
                                  <button
                                    type="button"
                                    className="ai-project-memory__secondary"
                                    disabled={deletingId === memory.id}
                                    onClick={() => setPendingDeleteId(null)}
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <div className="ai-project-memory__row-actions">
                                  <button
                                    type="button"
                                    className="ai-project-memory__secondary"
                                    disabled={busy}
                                    aria-pressed={memory.pinned}
                                    onClick={() => void handleTogglePin(memory)}
                                  >
                                    {memory.pinned ? '取消置顶' : '置顶'}
                                  </button>
                                  <button
                                    type="button"
                                    className="ai-project-memory__secondary"
                                    disabled={busy}
                                    onClick={() => {
                                      setPendingDeleteId(null)
                                      setEditingId(memory.id)
                                      setEditDraft(memory.text)
                                    }}
                                  >
                                    编辑
                                  </button>
                                  <button
                                    type="button"
                                    className="ai-project-memory__secondary"
                                    disabled={busy}
                                    onClick={() => {
                                      setEditingId(null)
                                      setPendingDeleteId(memory.id)
                                    }}
                                  >
                                    删除
                                  </button>
                                </div>
                              )
                            ) : null}
                          </>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>

            {summary && summary.notes.length > 0 ? (
              <section className="ai-project-memory__section" aria-label="自动归纳的项目记忆">
                <div className="ai-project-memory__section-head">
                  <h3 className="ai-project-memory__section-title">最近自动归纳的记忆</h3>
                  <span className="ai-project-memory__section-meta">
                    更新于 {formatDate(summary.updatedAt)}
                  </span>
                </div>
                <ul className="ai-project-memory__list">
                  {summary.notes.map((note, index) => (
                    <li key={`${note.name}-${index}`} className="ai-project-memory__row">
                      <div className="ai-project-memory__row-body">
                        <p className="ai-project-memory__row-text">{note.text}</p>
                        <p className="ai-project-memory__row-meta">
                          <span>来源：{note.name}</span>
                        </p>
                      </div>
                      {canWrite ? (
                        <div className="ai-project-memory__row-actions">
                          <button
                            type="button"
                            className="ai-project-memory__secondary"
                            disabled={busy || atLimit}
                            onClick={() => void handlePromoteSummary(note.text, index)}
                          >
                            {promotingIndex === index ? '保存中…' : '固定为项目记忆'}
                          </button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        )}
      </div>
    </dialog>
  )
}
