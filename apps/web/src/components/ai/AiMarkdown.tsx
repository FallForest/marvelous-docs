import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import 'katex/dist/katex.min.css'
import { MoreHorizontal, MoveRight } from 'lucide-react'
import { parseAssistantMarkdown } from '../../lib/ai'
import type { AiVisual } from '../../lib/ai'
import { answerTableTsv } from '../../lib/ai/answer-table'
import { copyText } from '../../lib/clipboard'
import CodeBlockCard from '../editor/CodeBlockCard'
import HtmlBlockSlots from '../ui/HtmlBlockSlots'
import AiAnswerTableDialog from './AiAnswerTableDialog'
import AiStudyQuiz from './AiStudyQuiz'
import AiVisualFigure from './AiVisualFigure'
import ArtIcon from '../ui/ArtIcon'
import Popover from '../ui/Popover'
import type { AiExploreVisual } from '../../lib/ai/explore'
import '../../styles/ai-math.css'

/** How long a copy button keeps its "copied"/"failed" face before reverting. */
const COPY_FEEDBACK_MS = 1800

function AssistantVisualBlock({
  visual,
  onInsert,
  onSave,
  hasSources,
  inserting,
  insertionPending,
}: {
  visual: AiVisual
  onInsert?: (visual: AiVisual, includeSources: boolean) => void
  onSave?: (visual: AiVisual, includeSources: boolean) => void
  hasSources?: boolean
  inserting?: boolean
  insertionPending?: boolean
}) {
  // Keep the latest parameters beside this specific figure. Markdown streaming
  // can mount several figures, and each one must retain its own slider state.
  const visualIdentity = JSON.stringify(visual)
  const currentVisual = useRef({ identity: visualIdentity, visual })
  const [menuOpen, setMenuOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const portalContainer = menuOpen ? anchor.current?.closest<HTMLElement>('dialog[open]') : undefined
  const captureExplore = useCallback((snapshot: AiExploreVisual) => {
    currentVisual.current = { identity: visualIdentity, visual: snapshot }
  }, [visualIdentity])
  const selectedVisual = () => {
    const captured = currentVisual.current
    return captured.identity === visualIdentity ? captured.visual : visual
  }
  const saveVisual = (includeSources: boolean) => {
    if (!onSave || insertionPending) return
    setMenuOpen(false)
    onSave(selectedVisual(), includeSources)
  }

  return <div className="ai-answer-visual" onKeyDownCapture={(event) => {
    if (!menuOpen || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    setMenuOpen(false)
  }}>
    <AiVisualFigure visual={visual} onExploreChange={captureExplore} />
    {(onInsert || onSave) ? <div className="document-visual-actions ai-assistant-visual-actions">
      {onInsert && <button
        type="button"
        className="ai-assistant-visual-insert"
        aria-label="插入图解到文档"
        title="插入图解到文档"
        disabled={insertionPending}
        onClick={() => onInsert(selectedVisual(), false)}
      ><ArtIcon name="document-assistant" fallback={<MoveRight size={14} aria-hidden="true" />} />
        <span>{inserting ? '插入中…' : '插入图解到文档'}</span>
      </button>}
      {onSave && (
        <span className="ai-assistant-visual-options-anchor">
          <button
            ref={anchor}
            type="button"
            className="ai-visual-options-trigger"
            aria-label="图解文档操作"
            title="图解文档操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={insertionPending}
            onClick={(event) => {
              if (!menuOpen) event.currentTarget.focus({ preventScroll: true })
              setMenuOpen(!menuOpen)
            }}
          ><MoreHorizontal size={15} aria-hidden="true" /></button>
          <Popover open={menuOpen} onClose={() => setMenuOpen(false)} label="图解文档操作" className="ai-visual-document-options" portalContainer={portalContainer}>
            <button className="menu-item" role="menuitem" type="button" disabled={insertionPending} onClick={() => saveVisual(false)}>另存此图解为文档</button>
            {hasSources && <button className="menu-item" role="menuitem" type="button" disabled={insertionPending} onClick={() => saveVisual(true)}>另存图解并附上回复引用</button>}
            {onInsert && hasSources && <button className="menu-item" role="menuitem" type="button" disabled={insertionPending} onClick={() => {
              setMenuOpen(false)
              onInsert(selectedVisual(), true)
            }}>插入图解并附上回复引用</button>}
          </Popover>
        </span>
      )}
    </div> : null}
  </div>
}

/** One code block the renderer lifted out of a Markdown chunk. */
type AssistantCodeBlock = {
  text: string
  language: string
}

/** The Markdown segment shape, including the renderer's optional code metadata. */
type AssistantMarkdownSegment = {
  kind: 'markdown'
  html: string
  codeBlocks?: readonly AssistantCodeBlock[]
}

/** Everything a copy button needs to paint its transient and resting states. */
type CopyLabels = {
  idle: string
  idleAria: string
  copied: string
  copiedAria: string
  copiedTitle: string
  failed: string
  failedAria: string
  failedTitle: string
}

const TABLE_COPY_LABELS: CopyLabels = {
  idle: '复制表格',
  idleAria: '复制表格',
  copied: '已复制',
  copiedAria: '表格已复制到剪贴板',
  copiedTitle: '已复制到剪贴板',
  failed: '重试',
  failedAria: '复制失败，重试',
  failedTitle: '复制失败，点击重试',
}

function paintCopyResult(button: HTMLButtonElement, ok: boolean, labels: CopyLabels): void {
  button.dataset.state = ok ? 'copied' : 'failed'
  button.textContent = ok ? labels.copied : labels.failed
  button.setAttribute('aria-label', ok ? labels.copiedAria : labels.failedAria)
  button.setAttribute('title', ok ? labels.copiedTitle : labels.failedTitle)
}

function paintCopyIdle(button: HTMLButtonElement, labels: CopyLabels): void {
  button.dataset.state = ''
  button.textContent = labels.idle
  button.setAttribute('aria-label', labels.idleAria)
  button.setAttribute('title', labels.idleAria)
}

/**
 * Render assistant text.
 *
 * The HTML comes only from `lib/ai/markdown.ts`, which disables raw HTML and
 * drops Markdown images. Valid `ai-visual` fences become React/CSS figures;
 * valid `ai-quiz` fences become native-radio practice cards; invalid ones remain
 * escaped code blocks. There is no `innerHTML` path from model text directly.
 *
 * Fenced code blocks are lifted out of that HTML as typed `codeBlocks` data and
 * mounted through the same `CodeBlockCard` the document editor uses; the
 * renderer leaves an inert numeric slot behind, so the answer never carries a
 * second toolbar or a parallel code implementation. `HtmlBlockSlots` owns the
 * portal mechanics and is marker-agnostic, so documents use the same utility.
 *
 * Markdown tables still arrive fully styled from the renderer, and their
 * behaviour is wired here with one delegated click handler. It re-reads the
 * table DOM and lets `answerTableTsv` serialise it, so only rendered cells are
 * copied and no attribute is treated as payload. Feedback is per-button
 * (已复制/重试) and shared through one polite live region per answer. Expand
 * captures the real `HTMLTableElement`; the dialog clones it on mount, so
 * streaming that later replaces the original cannot leave the modal with a raw
 * Markdown or detached shell.
 */
export default function AiMarkdown({
  content,
  onInsertVisual,
  onSaveVisual,
  hasVisualSources = false,
  insertingVisual = false,
  insertionPending = false,
}: {
  content: string
  onInsertVisual?: (visual: AiVisual, includeSources: boolean) => void
  onSaveVisual?: (visual: AiVisual, includeSources: boolean) => void
  hasVisualSources?: boolean
  insertingVisual?: boolean
  insertionPending?: boolean
}) {
  const segments = useMemo(() => parseAssistantMarkdown(content), [content])
  const [copyStatus, setCopyStatus] = useState('')
  const [tableDialog, setTableDialog] = useState<HTMLTableElement | null>(null)
  // Browsers do not cancel a pending timeout on an unmounted node, so the ids
  // live in a ref that the cleanup effect can drain.
  const timers = useRef(new Map<HTMLButtonElement, number>())

  useEffect(() => {
    // Captured in the effect body: the cleanup must not re-read `.current`, which
    // may already point somewhere else (or be null) by the time it runs.
    const pending = timers.current
    return () => {
      for (const id of pending.values()) window.clearTimeout(id)
      pending.clear()
    }
  }, [])

  const clearReset = useCallback((button: HTMLButtonElement) => {
    const previous = timers.current.get(button)
    if (previous !== undefined) window.clearTimeout(previous)
    timers.current.delete(button)
  }, [])

  const scheduleReset = useCallback((button: HTMLButtonElement, labels: CopyLabels) => {
    const previous = timers.current.get(button)
    if (previous !== undefined) window.clearTimeout(previous)
    const id = window.setTimeout(() => {
      timers.current.delete(button)
      // The answer may have re-rendered (streaming deltas) and detached the node.
      if (!button.isConnected) return
      paintCopyIdle(button, labels)
    }, COPY_FEEDBACK_MS)
    timers.current.set(button, id)
  }, [])

  const closeTableDialog = useCallback(() => setTableDialog(null), [])

  const handleClick = useCallback(async (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target
    if (!(target instanceof Element)) return

    // The marker is only a selector hint. The button must sit in the toolbar of
    // a figure that is itself inside this answer, and the payload is the real
    // table under that figure — never the attribute value.
    const tableButton = target.closest('button[data-ai-table-action]')
    if (!(tableButton instanceof HTMLButtonElement)) return
    const action = tableButton.getAttribute('data-ai-table-action')
    if (action !== 'copy' && action !== 'expand') return

    const toolbar = tableButton.closest('.ai-answer-table-toolbar')
    if (!toolbar) return
    const figure = toolbar.closest('figure.ai-answer-table')
    if (!figure || !event.currentTarget.contains(figure)) return
    const table = figure.querySelector<HTMLTableElement>('.ai-answer-table-scroll > table')
    if (!(table instanceof HTMLTableElement)) return

    if (action === 'expand') {
      setTableDialog(table)
      return
    }

    clearReset(tableButton)
    const text = answerTableTsv(table)
    const ok = text ? await copyText(text) : false
    if (!tableButton.isConnected) return

    paintCopyResult(tableButton, ok, TABLE_COPY_LABELS)
    setCopyStatus(ok
      ? '表格已复制到剪贴板'
      : text ? '复制失败，请手动选中表格内容复制' : '这个表格没有可复制的内容')
    if (ok) scheduleReset(tableButton, TABLE_COPY_LABELS)
  }, [clearReset, scheduleReset])

  if (!segments.length) return null
  return <div className="ai-markdown" onClick={(event) => void handleClick(event)}>
    {segments.map((segment, index) => {
      if (segment.kind === 'visual') {
        return <AssistantVisualBlock
          key={'visual-' + index}
          visual={segment.visual}
          onInsert={onInsertVisual}
          onSave={onSaveVisual}
          hasSources={hasVisualSources}
          inserting={insertingVisual}
          insertionPending={insertionPending}
        />
      }
      if (segment.kind === 'quiz') {
        return <AiStudyQuiz key={'quiz-' + index} quiz={segment.quiz} />
      }
      const markdown = segment as AssistantMarkdownSegment
      return <HtmlBlockSlots
        key={'markdown-' + index}
        html={markdown.html}
        blocks={markdown.codeBlocks}
        marker="data-assistant-code-block"
        renderBlock={(block: AssistantCodeBlock) => (
          <CodeBlockCard text={block.text} language={block.language || undefined} />
        )}
      />
    })}
    {tableDialog ? <AiAnswerTableDialog table={tableDialog} onClose={closeTableDialog} /> : null}
    <span className="visually-hidden" role="status" aria-live="polite">{copyStatus}</span>
  </div>
}
