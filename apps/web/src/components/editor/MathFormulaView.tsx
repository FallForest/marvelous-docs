import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react'
import { formatMath, readBlockMath, readInlineMath, renderMath } from '@marvelous-docs/document-math'
import 'katex/dist/katex.min.css'
import { Dialog } from '../ui/Dialog'
import '../../styles/ai-math.css'

/**
 * A draft is accepted only when the canonical Markdown we serialize it to is
 * read back exactly by the same scanner the server uses. KaTeX alone would
 * accept a multi-line inline source that Markdown cannot reimport, which would
 * silently lose the formula on the next save.
 */
function inlineSourceError(latex: string): string | null {
  const canonical = formatMath(latex, false)
  const match = readInlineMath(canonical, 0)
  if (match && match.end === canonical.length && match.latex === latex) return null
  return '行内公式无法写入 Markdown：不能包含换行、反引号或多余的 \\) 结束符。'
}

function blockSourceError(latex: string): string | null {
  const canonical = formatMath(latex, true)
  const lines = canonical.split('\n')
  const match = readBlockMath(index => lines[index], 0, lines.length)
  if (match && match.endLine === lines.length && match.latex === latex) return null
  return '块级公式无法写入 Markdown：不能出现独占一行的 \\] 或代码围栏。'
}

/**
 * One node view for both math atoms.
 *
 * The schema, the `latex` attribute and the KaTeX safety settings all come from
 * `@marvelous-docs/document-math`; this component only decides how a formula
 * looks and how its source is edited. Valid markup uses the same
 * `.ai-math-inline` / `.ai-math-display` wrappers as an assistant answer, so a
 * document formula and a chat formula are sized by the same rules.
 *
 * The formula itself is the only visible control. Clicking it, or pressing
 * Enter/Space while it is focused, opens the app's native dialog with a compact
 * textarea. There is no second preview, no toolbar and no always-open editor.
 * Editing is hidden in a read-only editor: no role, tab stop or pointer cue.
 * The dialog writes through `updateAttributes`, so saving a formula is an
 * ordinary TipTap transaction and therefore autosave, undo and collaboration
 * see it exactly like any other edit.
 */
export default function MathFormulaView({ node, updateAttributes, editor, getPos }: NodeViewProps) {
  const display = node.type.name === 'mathBlock'
  const latex = typeof node.attrs.latex === 'string' ? node.attrs.latex : ''
  const editable = editor.isEditable

  // Safe by construction: the shared helper either returns KaTeX markup or
  // null. Legacy or hand-edited data that cannot render falls back to escaped
  // source text below, never to an HTML string.
  const html = useMemo(() => renderMath(latex, display), [latex, display])
  const fallback = useMemo(() => formatMath(latex, display), [latex, display])

  /* Inside the AI writing view this node lives inside a native <dialog>.
     Mount into that top layer instead of placing the formula dialog behind it.
     Keep the starting value with the session: the NodeView's props can already
     be showing someone else's edit while this writer still has the old draft. */
  const [session, setSession] = useState<{ host: HTMLElement; original: string } | null>(null)
  const host = session?.host ?? null
  const [draft, setDraft] = useState(latex)
  const source = useRef<HTMLTextAreaElement | null>(null)
  // False once this node view is gone, so a late confirm cannot write through
  // a detached node.
  const live = useRef(true)

  // Re-arm on setup: StrictMode runs setup-cleanup-setup on mount, so clearing
  // the flag only in cleanup would leave a live node view permanently dead.
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])

  // Locking the editor (or the surrounding modal) closes the editor, and the
  // unmount cleanup above keeps a detached node view from committing.
  useEffect(() => {
    if (!editable && host) setSession(null)
  }, [editable, host])

  // Dialog focuses its first control (the close button) on mount. The source
  // field is the task here, so it takes focus a tick later and selects the
  // existing formula, like the app's other prompt dialogs.
  useEffect(() => {
    if (!host) return
    const timer = window.setTimeout(() => {
      source.current?.focus()
      source.current?.select()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [host])

  const openEditor = (element: HTMLElement) => {
    if (!editable) return
    // Capture the formula as the return target for the dialog's focus restore.
    element.focus({ preventScroll: true })
    setDraft(latex)
    setSession({ host: element.closest<HTMLElement>('dialog[open]') ?? document.body, original: latex })
  }

  const save = () => {
    // The editor can lock or unmount while the dialog is open; re-check before
    // committing instead of writing through a stale node.
    if (!live.current || !session) return
    if (editor.isDestroyed || !editor.isEditable) { setSession(null); return }
    const next = draft.trim()
    if (!next) throw new Error('公式不能为空。')

    // The view's render can lag one transaction behind a click. Read the
    // node at its live position, not the latex prop captured by the button.
    const pos = getPos()
    const current = typeof pos === 'number' ? editor.state.doc.nodeAt(pos) : null
    if (!current || current.type !== node.type) throw new Error('这条公式已被移除，当前输入未写入。')
    const latest = typeof current.attrs.latex === 'string' ? current.attrs.latex : ''
    if (next === session.original.trim() || next === latest) {
      setSession(null)
      return
    }
    if (latest !== session.original) {
      throw new Error('这条公式已被更新，未覆盖最新版本。请先复制当前输入，再关闭并重新打开公式。')
    }
    if (renderMath(next, display) === null) {
      throw new Error('公式无法渲染，请检查 LaTeX 写法。')
    }
    const reason = display ? blockSourceError(next) : inlineSourceError(next)
    if (reason) throw new Error(reason)
    updateAttributes({ latex: next })
    setSession(null)
  }

  const body = html === null
    ? <span className="ai-math-fallback">{fallback}</span>
    : display
      ? <div className="ai-math-display" dangerouslySetInnerHTML={{ __html: html }} />
      : <span className="ai-math-inline" dangerouslySetInnerHTML={{ __html: html }} />

  return <>
    <NodeViewWrapper
      as={display ? 'div' : 'span'}
      className={'math-formula-node ' + (display ? 'math-formula-block' : 'math-formula-inline') + (editable ? ' is-editable' : '')}
      contentEditable={false}
      spellCheck={false}
      role={editable ? 'button' : undefined}
      tabIndex={editable ? 0 : undefined}
      aria-haspopup={editable ? 'dialog' : undefined}
      aria-label={editable ? (display ? '编辑块级公式' : '编辑行内公式') : undefined}
      title={editable ? '编辑公式源码' : undefined}
      onClick={(event: MouseEvent<HTMLElement>) => openEditor(event.currentTarget)}
      onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
        if (!editable || event.nativeEvent.isComposing) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        openEditor(event.currentTarget)
      }}
    >
      {body}
    </NodeViewWrapper>
    {/* A portal keeps the modal out of the paragraph's inline DOM, and its
        host is the enclosing native dialog when there is one so the editor is
        never stranded in the inert backdrop. It is a sibling here, so its
        clicks never re-enter the formula's own activation handler. */}
    {host && createPortal(<Dialog
      title="编辑公式"
      description={display ? '修改块级公式的 LaTeX 源码。' : '修改行内公式的 LaTeX 源码。'}
      confirmLabel="保存"
      cancelLabel="取消"
      onConfirm={save}
      onClose={() => setSession(null)}
    >
      <label className="dialog-field math-formula-field">
        <span>公式源码</span>
        <textarea
          ref={source}
          rows={3}
          value={draft}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
      </label>
    </Dialog>, host)}
  </>
}