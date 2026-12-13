import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from '@tiptap/react'
import { Code, Eye } from 'lucide-react'
import { parseVisualSpec } from '../../lib/ai/visual'
import { grammarFor } from '../../lib/editor/highlight'
import ArtIcon from '../ui/ArtIcon'
import CodeBlockCard from './CodeBlockCard'

const AiVisualFigure = lazy(() => import('../ai/AiVisualFigure'))

export type CodeBlockViewProps = NodeViewProps & {
  /**
   * Whether the block-menu button may open the document's block menu. Defaults
   * to true, so the document editor keeps its menu untouched. Draft surfaces
   * (the AI writing dialog) pass false: they have no block menu host, and the
   * global `mdoc-open-block-menu` event would fire into the document editor.
   */
  showBlockMenu?: boolean
}

/**
 * TipTap adapter for the shared code-block card.
 *
 * The node view owns exactly one `NodeViewWrapper`; the shared card renders a
 * plain `div` inside it (`embedded`) so both wrappers never nest. The editable
 * `NodeViewContent` is always mounted, even for `ai-visual` blocks: switching
 * between the rendered figure and its JSON only toggles `hidden`, so the user's
 * text and its contentDOM survive every toggle.
 *
 * Read-only instances keep every non-destructive control (copy, wrap, the
 * figure/source switch) but get no `editorControls`: that is what removes the
 * language picker and the edit-only block menu, and it keeps the label and the
 * toggle wording honest for a viewer.
 */
export default function CodeBlockView({ node, updateAttributes, editor, getPos, showBlockMenu = true }: CodeBlockViewProps) {
  const editable = editor.isEditable
  const openBlockMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!showBlockMenu) return
    const pos = getPos()
    if (typeof pos !== 'number') return
    const rect = event.currentTarget.getBoundingClientRect()
    window.dispatchEvent(new CustomEvent('mdoc-open-block-menu', { detail: { pos, left: rect.right - 208, top: rect.bottom + 4 } }))
  }

  const language = String(node.attrs.language || '')
  const visual = language.trim().toLowerCase() === 'ai-visual'
  // Validation is the trust boundary: null means the fence stays editable source.
  const spec = useMemo(() => (visual ? parseVisualSpec(node.textContent) : null), [visual, node.textContent])

  // Start on the preview only when the stored JSON is already valid. An invalid
  // fence opens on its source so it can be repaired without the toggle fighting
  // the edit.
  const [sourceOpen, setSourceOpen] = useState(() => (visual ? !spec : false))
  useEffect(() => {
    if (visual && !spec) setSourceOpen(true)
  }, [visual, spec])

  const sourceVisible = visual ? sourceOpen || !spec : false

  // "Edit" is a lie for a read-only block, and so is the repair hint: a viewer
  // can only look at the JSON, not fix it. Both labels follow `editable`.
  const sourceLabel = sourceVisible ? '显示图解' : editable ? '编辑图解数据' : '查看图解数据'
  const sourceTitle = sourceVisible
    ? (spec ? '显示渲染后的图解' : editable ? '图解数据不是有效的 JSON，修正后才能显示图解' : '图解数据不是有效的 JSON，无法显示图解')
    : (editable ? '编辑图解 JSON 数据' : '查看图解 JSON 数据')

  // The card owns the `.document-visual-actions` row, so this is the button
  // alone: it stays the first control in that row in both modes, next to the
  // block menu, and never remounts while the source/preview switch flips.
  const toggle = <button
    type="button"
    className="document-visual-toggle"
    aria-label={sourceLabel}
    title={sourceTitle}
    disabled={sourceVisible && !spec}
    onMouseDown={(event) => event.preventDefault()}
    onClick={() => setSourceOpen((value) => !value)}
  >
    {sourceVisible
      ? <ArtIcon name="document-assistant" fallback={<Eye size={16} />} />
      : <ArtIcon name="code" fallback={<Code size={16} />} />}
    <span>{sourceLabel}</span>
  </button>

  const preview = <div className="document-visual-block" contentEditable={false} hidden={sourceVisible}>
    {spec && <Suspense fallback={null}><AiVisualFigure visual={spec} /></Suspense>}
  </div>

  return <NodeViewWrapper>
    <CodeBlockCard
      embedded
      text={node.textContent}
      language={language}
      editorControls={editable ? {
        onLanguageChange: (next) => updateAttributes({ language: grammarFor(next) }),
        // Read-only instances get no editorControls at all, and a draft surface
        // withholds the menu too: no handler means no menu button, so nothing
        // can dispatch the document-level event from a dialog.
        ...(showBlockMenu ? { onBlockMenu: openBlockMenu } : {}),
      } : undefined}
      visualActions={visual ? toggle : undefined}
      visualPreview={visual ? preview : undefined}
      sourceHidden={visual ? !sourceVisible : undefined}
    >
      <NodeViewContent
        as="code"
        // TipTap defaults this node to inline pre-wrap, which bypasses the
        // code card's CSS and makes the Wrap button lie before it is toggled.
        style={{ whiteSpace: undefined }}
        className={node.attrs.language ? 'language-' + String(node.attrs.language) : undefined}
        spellCheck={false}
      />
    </CodeBlockCard>
  </NodeViewWrapper>
}