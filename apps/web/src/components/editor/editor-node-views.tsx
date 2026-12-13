import type { NodeViewRenderer } from '@tiptap/core'
import { ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import CodeBlockView from './CodeBlockView'
import MathFormulaView from './MathFormulaView'

export type EditorNodeViewOptions = {
  /**
   * Whether a code fence keeps its block menu. The menu dispatches the
   * document editor's `mdoc-open-block-menu` event, so surfaces that do not
   * host that menu (the AI writing dialog) opt out.
   */
  showBlockMenu?: boolean
}

/**
 * Wrapper for surfaces without block menus: the card renders the block-menu
 * button whenever `editorControls.onBlockMenu` exists, so the adapter has to be
 * told that this editor cannot open one.
 */
function CodeBlockViewWithoutBlockMenu(props: NodeViewProps) {
  return <CodeBlockView {...props} showBlockMenu={false} />
}

/**
 * The single mapping from the app's React node views to TipTap renderers.
 *
 * `buildEditorExtensions` accepts one renderer per node type, so every caller
 * has to agree on which component paints a code fence or a formula. Keeping
 * that mapping here means the document editor and the AI writing dialog get
 * the same views, and the dialog only changes one flag instead of forking
 * `CodeBlockView`.
 */
export function createEditorNodeViews({ showBlockMenu = true }: EditorNodeViewOptions = {}): {
  codeBlockNodeView: NodeViewRenderer
  mathNodeView: NodeViewRenderer
} {
  return {
    codeBlockNodeView: ReactNodeViewRenderer(showBlockMenu ? CodeBlockView : CodeBlockViewWithoutBlockMenu),
    // Inline and block formulas share one view; the node decides the layout.
    mathNodeView: ReactNodeViewRenderer(MathFormulaView),
  }
}