import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react'
import { answerTableTsv } from '../../lib/ai/answer-table'
import { copyText } from '../../lib/clipboard'
import { createFocusReturn } from '../../lib/focus'
import '../../styles/ai-answer-table.css'

/** How long the dialog's copy button keeps its result face. */
const COPY_FEEDBACK_MS = 1800
const COPY_IDLE = '复制表格'
const COPY_COPIED = '已复制'
const COPY_FAILED = '重试'

export type AiAnswerTableDialogProps = {
  /** The real, already-sanitised table captured by the toolbar action. */
  table: HTMLTableElement
  onClose: () => void
}

/**
 * Full-size view of one answer table.
 *
 * The captured `HTMLTableElement` is the only input: raw Markdown never reaches
 * the dialog. Its child content is a deep clone made at mount, so links,
 * KaTeX spans, headers and semantics are exactly the rendered DOM rather than a
 * second Markdown interpretation; a streaming re-render that detaches the
 * original cannot blank the modal.
 *
 * Native <dialog> supplies the modal layer and its focus trap. Escape is handled
 * locally and stopped before the assistant's outer dialog sees it; focus returns
 * through `createFocusReturn`, and the cloned content and copy timer are cleared
 * on unmount.
 */
export default function AiAnswerTableDialog({ table, onClose }: AiAnswerTableDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const copyButtonRef = useRef<HTMLButtonElement>(null)
  const timerRef = useRef<number | null>(null)
  const closedRef = useRef(false)
  const [copyStatus, setCopyStatus] = useState('')

  const close = useCallback(() => {
    if (closedRef.current) return
    const dialog = dialogRef.current
    if (!dialog?.open) return
    closedRef.current = true
    dialog.close()
    // The parent unmounts this dialog on close, so the mount effect cleanup
    // owns focus restore; restoring here as well would hand focus back twice.
    onClose()
  }, [onClose])

  useEffect(() => {
    const dialog = dialogRef.current
    const body = bodyRef.current
    if (!dialog || !body) return
    const focusReturn = createFocusReturn()
    focusReturn.record()
    // Deep clone the sanitised DOM captured at the toolbar action. This is a DOM
    // node copy, not an HTML string built from model text.
    body.replaceChildren(table.cloneNode(true))
    if (!dialog.open) dialog.showModal()
    return () => {
      // Close the native dialog first: focus cannot be handed back while the
      // modal still holds the focus trap.
      if (dialog.open) dialog.close()
      focusReturn.restore({ overlay: dialog })
      body.replaceChildren()
    }
  }, [table])

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  const handleCopy = useCallback(async () => {
    const button = copyButtonRef.current
    if (!button) return

    // A previous success may still be counting down; a new result replaces it.
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }

    const text = answerTableTsv(table)
    const ok = text ? await copyText(text) : false
    if (!button.isConnected) return

    button.dataset.state = ok ? 'copied' : 'failed'
    button.textContent = ok ? COPY_COPIED : COPY_FAILED
    button.setAttribute('aria-label', ok ? '表格已复制到剪贴板' : '复制失败，重试')
    button.setAttribute('title', ok ? '已复制到剪贴板' : '复制失败，点击重试')
    setCopyStatus(ok
      ? '表格已复制到剪贴板'
      : text ? '复制失败，请手动选中表格内容复制' : '这个表格没有可复制的内容')

    if (!ok) return
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      if (!button.isConnected) return
      button.dataset.state = ''
      button.textContent = COPY_IDLE
      button.setAttribute('aria-label', COPY_IDLE)
      button.setAttribute('title', COPY_IDLE)
    }, COPY_FEEDBACK_MS)
  }, [table])

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault()
    event.stopPropagation()
    close()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Escape') return
    // The assistant dialog also closes on Escape. Consume this press here so one
    // key never tears down both the table view and the conversation behind it.
    event.preventDefault()
    event.stopPropagation()
    close()
  }

  return (
    <dialog
      ref={dialogRef}
      className="ai-answer-table-dialog"
      aria-labelledby="ai-answer-table-dialog-title"
      aria-modal="true"
      onCancel={onCancel}
      onKeyDown={onKeyDown}
    >
      <header className="ai-answer-table-dialog-header">
        <h2 id="ai-answer-table-dialog-title">表格详情</h2>
        <div className="ai-answer-table-dialog-actions">
          <button
            ref={copyButtonRef}
            type="button"
            aria-label={COPY_IDLE}
            title={COPY_IDLE}
            onClick={() => void handleCopy()}
          >
            {COPY_IDLE}
          </button>
          <span className="visually-hidden" role="status" aria-live="polite">{copyStatus}</span>
          <button type="button" onClick={close}>关闭</button>
        </div>
      </header>
      <div
        ref={bodyRef}
        className="ai-answer-table-scroll"
        aria-label="表格内容"
        role="region"
        tabIndex={0}
      />
    </dialog>
  )
}