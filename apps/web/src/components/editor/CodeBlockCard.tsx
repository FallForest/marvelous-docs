import { useEffect, useMemo, useRef, useState } from 'react'
import type { ElementType, MouseEvent, ReactNode } from 'react'
import { NodeViewWrapper } from '@tiptap/react'
import { Check, Copy, MoreHorizontal, WrapText } from 'lucide-react'
import { copyText } from '../../lib/clipboard'
import { lowlight, safeGrammar } from '../../lib/editor/highlight'
import { languageLabel } from '../../lib/editor/languages'
import ArtIcon from '../ui/ArtIcon'
import LanguagePicker from './LanguagePicker'

/**
 * The one code-block surface, shared by the TipTap editor and read-only chat.
 *
 * Everything that makes a code block feel like the editor's (the paper card,
 * the overlay strip, copy/wrap, the block menu coordinates) lives here. The
 * editor adapter only maps node props onto `editorControls` and passes its
 * `NodeViewContent` as `children`, so the two clients cannot drift apart.
 */
export type CodeBlockCardControls = {
  /** Called with the picker id when the language changes. */
  onLanguageChange: (language: string) => void
  /** Opens the editor's block menu; only rendered for an editable block. */
  onBlockMenu?: (event: MouseEvent<HTMLButtonElement>) => void
}

export type CodeBlockCardProps = {
  /** Exact source. This is what gets copied, never the highlighted DOM. */
  text: string
  /** Language token as stored (canonical id, alias, or unknown fence name). */
  language?: string
  /**
   * Present only for the editor. Its presence switches the wrapper to
   * `NodeViewWrapper` and turns on editing-only chrome (picker, body hint,
   * block menu).
   */
  editorControls?: CodeBlockCardControls
  /**
   * Word-processor code blocks already have a `NodeViewWrapper` from
   * `CodeBlockView`, so the shared card must render its own wrapper as a div.
   * Read-only clients use a div too; only a standalone editor card owns the
   * NodeView root.
   */
  embedded?: boolean
  /** Rendered figure for an `ai-visual` block; presence enables visual layout. */
  visualPreview?: ReactNode
  /**
   * The figure/source switch button. The card owns the surrounding
   * `.document-visual-actions` row so the toggle and the block-menu button stay
   * siblings in every mode; the row is what CSS paints.
   */
  visualActions?: ReactNode
  /** Hides the source host without unmounting `NodeViewContent`. */
  sourceHidden?: boolean
  /** Editor `NodeViewContent`; when absent the card renders highlighted text. */
  children?: ReactNode
}

/** Above this size, rendering thousands of token spans costs more than it helps. */
const MAX_HIGHLIGHT_CHARS = 20_000
const MAX_HIGHLIGHT_LINES = 1_000

type HastNode = {
  type: string
  value?: string
  tagName?: string
  properties?: { className?: unknown }
  children?: HastNode[]
}

/**
 * Lowlight emits only text and `span.hljs-*`. Walk exactly those two shapes and
 * let React escape every string, so pasted model output can never become HTML.
 */
function renderHast(nodes: HastNode[], path = '0'): ReactNode[] {
  return nodes.map((node, index) => {
    const key = path + '-' + index
    if (node.type === 'text') return node.value ?? ''
    if (node.type !== 'element' || node.tagName !== 'span') return null
    const classes = Array.isArray(node.properties?.className)
      ? node.properties.className.filter((name): name is string => typeof name === 'string')
      : []
    return <span key={key} className={classes.join(' ') || undefined}>{renderHast(node.children ?? [], key)}</span>
  })
}

export default function CodeBlockCard({ text, language, editorControls, embedded, visualPreview, visualActions, sourceHidden, children }: CodeBlockCardProps) {
  const [wrap, setWrap] = useState(false)
  const [copied, setCopied] = useState<boolean | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; window.clearTimeout(timer.current) } }, [])

  const editable = Boolean(editorControls)
  const label = languageLabel(language)
  // Highlighting is derived from `text`; `children` already owns the editor's
  // live DOM and must never be replaced by a parallel render.
  const highlighted = useMemo(() => {
    if (children != null || !text) return null
    if (text.length > MAX_HIGHLIGHT_CHARS || text.split('\n').length > MAX_HIGHLIGHT_LINES) return null
    try {
      return renderHast(lowlight.highlight(safeGrammar(language || ''), text).children as unknown as HastNode[])
    } catch {
      return null
    }
  }, [children, text, language])

  const copy = async () => {
    const ok = await copyText(text)
    if (!mounted.current) return
    setCopied(ok)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(null), 1800)
    if (!ok) window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '浏览器阻止了自动复制，请手动选中代码复制。' }))
  }

  // An `ai-visual` fence is still a code node, but its preview must not look
  // like one: the compact action row plus the figure's own frame replace the
  // code toolbar and the outer card, so a rendered diagram is never nested in a
  // second frame with unrelated code controls. `document-visual-card` is stable
  // in both modes so the wrapper never changes identity while toggling.
  const visual = visualPreview != null
  const previewing = visual && Boolean(sourceHidden)

  // A NodeViewWrapper has to be the NodeView root; `embedded` and read-only
  // clients use a plain div instead. The card is otherwise identical.
  const Wrapper = (!embedded && editable ? NodeViewWrapper : 'div') as ElementType

  const source = <pre spellCheck={false}>
    {children != null
      ? children
      : <code
        className={(language ? 'language-' + language : '') + (editable ? '' : ' code-block-code')}
        tabIndex={editable ? undefined : 0}
        aria-label={label + ' 代码，可用方向键滚动'}
      >{highlighted ?? text}</code>}
  </pre>

  // One block-menu button definition, used by the code toolbar or by the
  // visual row. Both call the editor's existing menu handler.
  const blockMenu = editorControls?.onBlockMenu
    ? <button
      type="button"
      className={visual ? 'document-visual-menu' : 'code-overlay-icon'}
      aria-label={visual ? '图解操作' : '代码块操作'}
      title={visual ? '图解操作' : '代码块操作'}
      onMouseDown={(event) => event.preventDefault()}
      onClick={editorControls.onBlockMenu}
    ><MoreHorizontal size={16} /></button>
    : null

  return <Wrapper className={'code-block-card' + (visual ? ' document-visual-card' : '') + (previewing ? ' is-visual-preview' : '') + (wrap ? ' is-wrapped' : '')}>
    {!previewing && <div className="code-overlay code-block-toolbar" contentEditable={false}>
      {visual
        // `ai-visual` is not a grammar, so the picker would only show a raw
        // unknown token. The static label names the fence instead.
        ? <span className="code-overlay-language lang-picker-label" title="图解数据">图解数据</span>
        : editorControls
          ? <LanguagePicker value={String(language || '')} onChange={editorControls.onLanguageChange} />
          : <span className="code-overlay-language lang-picker-label" title={label}>{label}</span>}
      {editorControls && <span className="code-key-hint" title="Enter 换行 · Tab / Shift+Tab 缩进 · Ctrl/⌘+Enter 或末尾连续三次 Enter 继续正文">Ctrl/⌘+Enter 继续正文</span>}
      <span className="code-overlay-actions">
        <button type="button" className="code-overlay-icon" aria-label="代码自动换行" aria-pressed={wrap} title={wrap ? '关闭自动换行' : '自动换行'} onMouseDown={(event) => event.preventDefault()} onClick={() => setWrap((value) => !value)}>
          <ArtIcon name="code-wrap" fallback={<WrapText size={16} />} />
        </button>
        <button type="button" className={'code-overlay-copy' + (copied === null ? '' : copied ? ' copied' : ' failed')} aria-label="复制代码" title="复制代码" onMouseDown={(event) => event.preventDefault()} onClick={() => void copy()}>
          {copied ? <Check size={16} /> : <ArtIcon name="copy" fallback={<Copy size={16} />} />}<span>{copied === null ? '复制' : copied ? '已复制' : '重试'}</span>
        </button>
        {!visual && blockMenu}
      </span>
      <span className="visually-hidden" role="status" aria-live="polite">{copied === null ? '' : copied ? '代码已复制到剪贴板' : '复制失败，请重试'}</span>
    </div>}
    {visual && <div className="document-visual-actions" contentEditable={false}>
      {visualActions}
      {blockMenu}
    </div>}
    {visualPreview}
    {visual
      // The wrapper is always present in visual mode; `hidden` only switches the
      // view, so the NodeViewContent host inside never remounts.
      ? <div className="document-visual-source" hidden={sourceHidden}>{source}</div>
      : source}
  </Wrapper>
}