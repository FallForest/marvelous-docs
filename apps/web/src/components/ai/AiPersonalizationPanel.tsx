import * as React from 'react'
import { api } from '../../lib/endpoints'
import { MAX_AI_MEMORY_CHARS, type AiPersonalizationState, type AiSavedMemory } from '../../lib/ai/memory-command'

/**
 * AI personalization settings: custom instructions, account memory controls,
 * and the saved memory list. Everything is scoped to the caller's account by
 * the server; this panel never invents defaults beyond an empty state.
 *
 * Contract (apps/server/src/routes/ai-personality.ts):
 *   GET    /ai/personality            -> { instructions, memoryEnabled, historyEnabled?, memories[] }
 *   PUT    /ai/personality            <- { instructions, memoryEnabled, historyEnabled }
 *   POST   /ai/personality/memories   <- { text }            -> { memory }
 *   DELETE /ai/personality/memories/:id                      -> 204
 */

type Props = {
  token: string
  /** Required by the modal presentation; omitted when the form is embedded. */
  onClose?: () => void
  /**
   * Renders the same live form as a flow section instead of a modal: no
   * backdrop, dialog role, aria-modal, header/title, close button, focus steal
   * or internal scroll container. The surrounding settings surface owns the
   * frame, the heading and the page scroll.
   */
  embedded?: boolean
}

const INSTRUCTIONS_LIMIT = 4000
const MEMORY_LIMIT = MAX_AI_MEMORY_CHARS
const MEMORY_MAX = 50

let panelSeq = 0

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return '网络异常，请稍后重试。'
}

function isAbort(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError'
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

const S: Record<string, React.CSSProperties> = {
  overlay: {
    position: 'fixed',
    inset: 0,
    zIndex: 1000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
    backgroundColor: 'var(--scrim)',
  },
  panel: {
    display: 'flex',
    flexDirection: 'column',
    gap: 16,
    width: '100%',
    maxWidth: 640,
    maxHeight: '85vh',
    overflowY: 'auto',
    padding: 20,
    borderRadius: 14,
    border: '1px solid var(--border)',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
    boxShadow: 'var(--shadow-modal)',
    outline: 'none',
    fontFamily: 'inherit',
    fontSize: 14,
    lineHeight: 1.5,
  },
  /*
   * Embedded layout: only the form flow. No width cap, elevation, backdrop,
   * scroll container or focus outline — the settings page decides those, so
   * this never becomes a second modal nested inside the page.
   */
  embedded: {
    display: 'flex',
    flexDirection: 'column',
    gap: 16,
    width: '100%',
    minWidth: 0,
    color: 'var(--text)',
    fontFamily: 'inherit',
    fontSize: 14,
    lineHeight: 1.5,
  },
  header: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  title: { margin: 0, fontSize: 18, fontWeight: 600 },
  subtitle: { margin: '4px 0 0', fontSize: 13, color: 'var(--text-muted)' },
  closeButton: {
    flexShrink: 0,
    padding: '2px 8px',
    border: 'none',
    borderRadius: 8,
    background: 'transparent',
    color: 'var(--text-secondary)',
    fontSize: 22,
    lineHeight: 1.2,
    cursor: 'pointer',
  },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    padding: 14,
    border: '1px solid var(--border)',
    borderRadius: 10,
  },
  sectionTitle: { margin: 0, fontSize: 15, fontWeight: 600 },
  label: { fontSize: 13, fontWeight: 500, color: 'var(--text-secondary)' },
  hint: { margin: 0, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 },
  textarea: {
    width: '100%',
    minHeight: 96,
    padding: '10px 12px',
    borderRadius: 8,
    border: '1px solid var(--border-strong)',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
    fontFamily: 'inherit',
    fontSize: 14,
    lineHeight: 1.6,
    resize: 'vertical',
    boxSizing: 'border-box',
  },
  textInput: {
    flex: 1,
    minWidth: 0,
    padding: '9px 12px',
    borderRadius: 8,
    border: '1px solid var(--border-strong)',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
    fontFamily: 'inherit',
    fontSize: 14,
    boxSizing: 'border-box',
  },
  counter: { margin: 0, fontSize: 12, color: 'var(--text-soft)', textAlign: 'right' },
  addForm: { display: 'flex', flexDirection: 'column', gap: 6, margin: 0 },
  addRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  checkboxRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    fontSize: 14,
    color: 'var(--text)',
    cursor: 'pointer',
    accentColor: 'var(--accent)',
  },
  saveRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  primaryButton: {
    flexShrink: 0,
    padding: '9px 16px',
    border: 'none',
    borderRadius: 8,
    backgroundColor: 'var(--accent)',
    color: 'var(--text-on-accent)',
    fontSize: 14,
    fontWeight: 600,
    cursor: 'pointer',
  },
  secondaryButton: {
    flexShrink: 0,
    padding: '7px 12px',
    border: '1px solid var(--border-strong)',
    borderRadius: 8,
    backgroundColor: 'var(--surface-soft)',
    color: 'var(--text-secondary)',
    fontSize: 13,
    cursor: 'pointer',
  },
  dangerButton: {
    flexShrink: 0,
    padding: '7px 12px',
    border: 'none',
    borderRadius: 8,
    backgroundColor: 'var(--danger)',
    color: 'var(--text-on-accent)',
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
  },
  dirtyBadge: {
    padding: '3px 10px',
    borderRadius: 999,
    backgroundColor: 'var(--warning-soft)',
    color: 'var(--warning)',
    fontSize: 12,
  },
  stateBox: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 12,
    padding: '28px 16px',
    color: 'var(--text-muted)',
    fontSize: 14,
    textAlign: 'center',
  },
  notice: {
    margin: 0,
    padding: '9px 12px',
    borderRadius: 8,
    backgroundColor: 'var(--success-soft)',
    color: 'var(--success)',
    fontSize: 13,
  },
  error: {
    margin: 0,
    padding: '9px 12px',
    borderRadius: 8,
    backgroundColor: 'var(--danger-soft)',
    color: 'var(--danger)',
    fontSize: 13,
    wordBreak: 'break-word',
  },
  empty: {
    margin: 0,
    padding: 14,
    borderRadius: 8,
    backgroundColor: 'var(--surface-soft)',
    color: 'var(--text-muted)',
    fontSize: 13,
    textAlign: 'center',
  },
  memoryList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  memoryItem: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    padding: '10px 12px',
    border: '1px solid var(--border)',
    borderRadius: 8,
    backgroundColor: 'var(--surface-soft)',
  },
  memoryBody: { flex: 1, minWidth: 0 },
  memoryText: {
    margin: 0,
    fontSize: 13,
    lineHeight: 1.55,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  memoryMeta: { margin: '4px 0 0', fontSize: 11, color: 'var(--text-soft)' },
  confirmRow: { display: 'flex', flexWrap: 'wrap', flexShrink: 0, alignItems: 'center', gap: 8 },
  confirmText: { fontSize: 12, color: 'var(--danger)' },
}

export default function AiPersonalizationPanel({ token, onClose, embedded = false }: Props) {
  const [ids] = React.useState(() => {
    panelSeq += 1
    return {
      title: `ai-personalization-title-${panelSeq}`,
      description: `ai-personalization-description-${panelSeq}`,
      instructions: `ai-personalization-instructions-${panelSeq}`,
      instructionsCount: `ai-personalization-instructions-count-${panelSeq}`,
      memoryToggle: `ai-personalization-memory-toggle-${panelSeq}`,
      historyToggle: `ai-personalization-history-toggle-${panelSeq}`,
      autoMemoryToggle: `ai-personalization-auto-memory-toggle-${panelSeq}`,
      memoryInput: `ai-personalization-memory-input-${panelSeq}`,
      memoryCount: `ai-personalization-memory-count-${panelSeq}`,
      memories: `ai-personalization-memories-${panelSeq}`,
    }
  })

  const panelRef = React.useRef<HTMLDivElement | null>(null)

  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)

  const [instructions, setInstructions] = React.useState('')
  const [savedInstructions, setSavedInstructions] = React.useState('')
  const [memoryEnabled, setMemoryEnabled] = React.useState(false)
  const [savedMemoryEnabled, setSavedMemoryEnabled] = React.useState(false)
  const [autoMemoryEnabled, setAutoMemoryEnabled] = React.useState(false)
  const [savedAutoMemoryEnabled, setSavedAutoMemoryEnabled] = React.useState(false)
  const [historyEnabled, setHistoryEnabled] = React.useState(false)
  const [savedHistoryEnabled, setSavedHistoryEnabled] = React.useState(false)
  const [memories, setMemories] = React.useState<AiSavedMemory[]>([])

  const [saving, setSaving] = React.useState(false)
  const [adding, setAdding] = React.useState(false)
  const [deletingId, setDeletingId] = React.useState<string | null>(null)
  const [pendingDeleteId, setPendingDeleteId] = React.useState<string | null>(null)
  const [memoryDraft, setMemoryDraft] = React.useState('')

  const applyState = React.useCallback((data: AiPersonalizationState) => {
    const nextInstructions = typeof data.instructions === 'string' ? data.instructions : ''
    const nextEnabled = Boolean(data.memoryEnabled)
    const nextHistoryEnabled = nextEnabled && data.historyEnabled === true
    const nextAutoMemoryEnabled = nextEnabled && data.autoMemoryEnabled === true
    setInstructions(nextInstructions)
    setSavedInstructions(nextInstructions)
    setMemoryEnabled(nextEnabled)
    setSavedMemoryEnabled(nextEnabled)
    setAutoMemoryEnabled(nextAutoMemoryEnabled)
    setSavedAutoMemoryEnabled(nextAutoMemoryEnabled)
    setHistoryEnabled(nextHistoryEnabled)
    setSavedHistoryEnabled(nextHistoryEnabled)
    setMemories(Array.isArray(data.memories) ? data.memories : [])
  }, [])

  const load = React.useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      setLoadError(null)
      try {
        const data = await api.aiPersonality(token, signal)
        applyState(data)
      } catch (caught) {
        if (isAbort(caught)) return
        setLoadError(messageOf(caught))
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [applyState, token],
  )

  React.useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  React.useEffect(() => {
    // The modal owns focus while it is open. Embedded, the settings page owns
    // it: focusing this form on mount would yank focus out of the page nav.
    if (!embedded) panelRef.current?.focus()
  }, [embedded])

  const dirty =
    instructions.trim() !== savedInstructions ||
    memoryEnabled !== savedMemoryEnabled ||
    autoMemoryEnabled !== savedAutoMemoryEnabled ||
    historyEnabled !== savedHistoryEnabled
  const atMemoryLimit = memories.length >= MEMORY_MAX
  const busy = saving || adding || deletingId !== null

  async function handleSave() {
    if (saving) return
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      const data = await api.updateAiPersonality(token, {
        instructions: instructions.trim(),
        memoryEnabled,
        autoMemoryEnabled: memoryEnabled && autoMemoryEnabled,
        historyEnabled: memoryEnabled && historyEnabled,
      })
      applyState(data)
      setNotice('设置已保存。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setSaving(false)
    }
  }

  async function handleAddMemory() {
    const text = memoryDraft.trim()
    if (!text || adding) return
    setAdding(true)
    setError(null)
    setNotice(null)
    try {
      const data = await api.addAiPersonalityMemory(token, text)
      setMemories((previous) => [data.memory, ...previous])
      setMemoryDraft('')
      setNotice('已添加一条记忆。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setAdding(false)
    }
  }

  async function handleDelete(id: string) {
    if (deletingId !== null) return
    setDeletingId(id)
    setError(null)
    setNotice(null)
    try {
      await api.deleteAiPersonalityMemory(token, id)
      setMemories((previous) => previous.filter((memory) => memory.id !== id))
      setPendingDeleteId(null)
      setNotice('已删除该条记忆。')
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setDeletingId(null)
    }
  }

  const close = () => {
    onClose?.()
  }

  const feedback = (
    <>
      {notice ? (
        <p role="status" aria-live="polite" style={S.notice}>
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" style={S.error}>
          {error}
        </p>
      ) : null}
    </>
  )

  const content = loading ? (
    <div role="status" aria-live="polite" style={S.stateBox}>
      正在加载个性化设置…
    </div>
  ) : loadError ? (
    <div style={S.stateBox}>
      <p role="alert" style={S.error}>
        加载失败：{loadError}
      </p>
      <button type="button" onClick={() => void load()} style={S.secondaryButton}>
        重试
      </button>
    </div>
  ) : (
    <>
      <section style={S.section} aria-labelledby={`${ids.instructions}-heading`}>
        <h3 id={`${ids.instructions}-heading`} style={S.sectionTitle}>
          自定义指令
        </h3>
        <p style={S.hint}>告诉 AI 你希望它如何回答，例如语气、格式或语言偏好。</p>
        <label htmlFor={ids.instructions} style={S.label}>
          指令内容
        </label>
        <textarea
          id={ids.instructions}
          value={instructions}
          onChange={(event) => {
            setInstructions(event.target.value)
            setNotice(null)
          }}
          rows={4}
          maxLength={INSTRUCTIONS_LIMIT}
          disabled={saving}
          placeholder="例如：回答时先给出结论，再补充要点。"
          aria-describedby={ids.instructionsCount}
          style={S.textarea}
        />
        <p id={ids.instructionsCount} style={S.counter}>
          {instructions.length} / {INSTRUCTIONS_LIMIT} 字符
        </p>
      </section>

      <section style={S.section}>
        <h3 style={S.sectionTitle}>全局记忆</h3>
        <label style={S.checkboxRow} htmlFor={ids.memoryToggle}>
          <input
            id={ids.memoryToggle}
            type="checkbox"
            checked={memoryEnabled}
            disabled={saving}
            onChange={(event) => {
              setMemoryEnabled(event.target.checked)
              if (!event.target.checked) setHistoryEnabled(false)
              setNotice(null)
            }}
          />
          <span>参考我保存的记忆</span>
        </label>
        <p style={S.hint}>已保存的记忆仅本账号可见。关闭此项会同时停用已保存记忆和历史对话的引用。</p>
        <label style={S.checkboxRow} htmlFor={ids.autoMemoryToggle}>
          <input
            id={ids.autoMemoryToggle}
            type="checkbox"
            checked={autoMemoryEnabled}
            disabled={saving || !memoryEnabled}
            onChange={(event) => {
              setAutoMemoryEnabled(event.target.checked)
              setNotice(null)
            }}
          />
          <span>自动记住长期偏好</span>
        </label>
        <p style={S.hint}>在普通对话中自动保存明确的长期偏好。保存后可在下方查看和删除。</p>
        <label style={S.checkboxRow} htmlFor={ids.historyToggle}>
          <input
            id={ids.historyToggle}
            type="checkbox"
            checked={historyEnabled}
            disabled={saving || !memoryEnabled}
            onChange={(event) => {
              setHistoryEnabled(event.target.checked)
              setNotice(null)
            }}
          />
          <span>参考历史对话</span>
        </label>
        <p style={S.hint}>开启后，可按项目的记忆范围参考本工作区内相关的历史对话。跨对话参考需要同时开启“参考我保存的记忆”和此项。共享项目只参考本项目内的对话。</p>
      </section>

      <div style={S.saveRow}>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving || !dirty}
          style={S.primaryButton}
        >
          {saving ? '保存中…' : '保存设置'}
        </button>
        {dirty ? <span style={S.dirtyBadge}>有未保存的更改</span> : null}
      </div>

      <section style={S.section} aria-labelledby={ids.memories}>
        <h3 id={ids.memories} style={S.sectionTitle}>
          已保存的记忆（{memories.length}/{MEMORY_MAX}）
        </h3>
        <p style={S.hint}>也可以在对话中发送「记住：内容」。用「忘记：」加上该条记忆的原文即可删除。</p>
        <form
          style={S.addForm}
          onSubmit={(event) => {
            event.preventDefault()
            void handleAddMemory()
          }}
        >
          <label htmlFor={ids.memoryInput} style={S.label}>
            新增记忆
          </label>
          <div style={S.addRow}>
            <input
              id={ids.memoryInput}
              type="text"
              value={memoryDraft}
              onChange={(event) => {
                setMemoryDraft(event.target.value)
                setNotice(null)
              }}
              maxLength={MEMORY_LIMIT}
              disabled={adding}
              placeholder="例如：我偏好用要点列表回答技术问题。"
              aria-describedby={ids.memoryCount}
              style={S.textInput}
            />
            <button
              type="submit"
              disabled={adding || memoryDraft.trim().length === 0 || atMemoryLimit}
              style={S.primaryButton}
            >
              {adding ? '添加中…' : '添加记忆'}
            </button>
          </div>
          <p id={ids.memoryCount} style={S.counter}>
            {memoryDraft.length} / {MEMORY_LIMIT} 字符
          </p>
          {atMemoryLimit ? (
            <p style={S.hint}>已达到 {MEMORY_MAX} 条记忆上限，删除旧记忆后才能继续添加。</p>
          ) : null}
        </form>

        {memories.length === 0 ? (
          <p style={S.empty}>还没有保存的记忆。添加后，AI 才有内容可以参考。</p>
        ) : (
          <ul style={S.memoryList} aria-label="已保存的记忆列表">
            {memories.map((memory) => {
              const confirming = pendingDeleteId === memory.id
              return (
                <li key={memory.id} style={S.memoryItem}>
                  <div style={S.memoryBody}>
                    <p style={S.memoryText}>{memory.text}</p>
                    <p style={S.memoryMeta}>
                      {memory.kind === 'automatic' ? <span style={{ marginRight: 6, color: 'var(--muted)' }}>自动记忆</span> : null}
                      {formatDate(memory.kind === 'automatic' && memory.updatedAt ? memory.updatedAt : memory.createdAt)}
                    </p>
                  </div>
                  {confirming ? (
                    <div style={S.confirmRow}>
                      <span style={S.confirmText}>确认删除？</span>
                      <button
                        type="button"
                        onClick={() => void handleDelete(memory.id)}
                        disabled={deletingId === memory.id}
                        style={S.dangerButton}
                      >
                        {deletingId === memory.id ? '删除中…' : '确认删除'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingDeleteId(null)}
                        disabled={deletingId === memory.id}
                        style={S.secondaryButton}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setPendingDeleteId(memory.id)}
                      disabled={deletingId !== null}
                      style={S.secondaryButton}
                      aria-label={`删除记忆：${memory.text}`}
                    >
                      删除
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </>
  )

  if (embedded) {
    // Same form, feedback and requests as the modal; only the chrome differs.
    // The settings page supplies the heading, paper frame and page scroll, so
    // this root stays a plain flow section with no dialog semantics and no
    // focus movement of its own.
    return (
      <div
        className="ai-personalization ai-personalization-embedded"
        data-embedded="true"
        aria-busy={loading || busy}
        style={S.embedded}
      >
        {feedback}
        {content}
      </div>
    )
  }

  return (
    <div style={S.overlay}>
      <div
        ref={panelRef}
        className="ai-personalization"
        role="dialog"
        aria-modal="true"
        aria-labelledby={ids.title}
        aria-describedby={ids.description}
        aria-busy={loading || busy}
        tabIndex={-1}
        style={S.panel}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && onClose) {
            event.stopPropagation()
            close()
          }
        }}
      >
        <header style={S.header}>
          <div>
            <h2 id={ids.title} style={S.title}>
              AI 个性化设置
            </h2>
            <p id={ids.description} style={S.subtitle}>
              这里的设置只对当前账号生效，不会共享给其他成员。
            </p>
          </div>
          {onClose ? (
            <button
              type="button"
              onClick={close}
              style={S.closeButton}
              aria-label="关闭个性化设置"
              title="关闭"
            >
              ×
            </button>
          ) : null}
        </header>

        {feedback}
        {content}
      </div>
    </div>
  )
}
