import { Extension, type Editor } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, TextSelection, type EditorState } from '@tiptap/pm/state'
import {
  canMoveBlock, continueAfterBlock, deleteBlock, duplicateBlock, ensureTrailingParagraph,
  insertParagraphAbove, moveBlock, topLevelBlockAt,
} from './blocks'

type TableBoundary = {
  tablePos: number
  tableNode: PMNode
  rowIndex: number
  cellDepth: number
  cellNode: PMNode
}

/** Resolve the enclosing top-level table, row index, and cell for the current caret. */
function tableBoundaryAt(state: EditorState): TableBoundary | null {
  const { $from } = state.selection
  let tableDepth = -1
  let cellDepth = -1
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const name = $from.node(depth).type.name
    if (cellDepth < 0 && (name === 'tableCell' || name === 'tableHeader')) cellDepth = depth
    if (name === 'table') {
      tableDepth = depth
      break
    }
  }
  if (tableDepth < 1 || cellDepth < 0) return null
  const tableNode = $from.node(tableDepth)
  const tablePos = $from.before(tableDepth)
  const rowIndex = $from.index(tableDepth)
  return {
    tablePos,
    tableNode,
    rowIndex,
    cellDepth,
    cellNode: $from.node(cellDepth),
  }
}

/** True when a collapsed caret sits at the top or bottom line of its table cell. */
function isAtCellEdge(editor: Editor, boundary: TableBoundary, direction: 'up' | 'down'): boolean {
  const { selection } = editor.state
  if (!(selection instanceof TextSelection) || !selection.empty) return false
  const { $from } = selection
  const childIndex = $from.index(boundary.cellDepth)
  if (direction === 'down' && childIndex < boundary.cellNode.childCount - 1) return false
  if (direction === 'up' && childIndex > 0) return false

  // When a live ProseMirror view is mounted, respect wrapped visual lines inside the cell.
  const view = editor.view as { endOfTextblock?: (dir: 'up' | 'down') => boolean; dom?: Element } | undefined
  if (view?.dom?.isConnected && typeof view.endOfTextblock === 'function') {
    try {
      return view.endOfTextblock(direction)
    } catch {
      // Fall through to structural offset check if geometry is unavailable.
    }
  }
  return direction === 'down'
    ? $from.parentOffset === $from.parent.content.size
    : $from.parentOffset === 0
}

/**
 * Block-level keyboard shortcuts and table-exit affordances.
 *
 * Every structural operation already existed in `blocks.ts` — the gutter handle and
 * the context menu have used them for a while — but they were reachable only with a
 * pointer. A writer who never touches the gutter had no way to move a paragraph
 * except cut and paste, which loses the cursor and creates two undo steps.
 *
 * The commands are the same functions the gutter calls, so an operation stays one
 * undo step in both ProseMirror history and Yjs. That isolation is the whole reason
 * this is a thin binding rather than a new implementation.
 *
 * Shortcuts follow the conventions the rest of the industry trained people on, with
 * one deliberate detour: formatting uses `Mod-Alt` rather than `Mod-Shift` for
 * headings, because `Mod-Shift-<digit>` is claimed by browser tab switching on most
 * platforms and a shortcut that fights the browser is not a shortcut.
 */
export const BlockShortcuts = Extension.create({
  name: 'blockShortcuts',
  // Above the default map so a block move wins over the paragraph's own handling of
  // the same chord, but below the code block (1100), which owns these keys while the
  // caret is inside a fence.
  priority: 900,

  addKeyboardShortcuts() {
    /** The top-level block that owns the caret, or null. */
    const target = () => {
      const editor = this.editor
      if (!editor.isEditable) return null
      const block = topLevelBlockAt(editor.state.doc, editor.state.selection.from)
      return block ? block.pos : null
    }

    return {
      'Mod-Shift-ArrowUp': () => {
        const pos = target()
        return pos !== null && canMoveBlock(this.editor, pos, -1) && moveBlock(this.editor, pos, -1)
      },
      'Mod-Shift-ArrowDown': () => {
        const pos = target()
        return pos !== null && canMoveBlock(this.editor, pos, 1) && moveBlock(this.editor, pos, 1)
      },
      'Mod-Shift-d': () => {
        const pos = target()
        return pos !== null && duplicateBlock(this.editor, pos)
      },
      'Mod-Shift-Backspace': () => {
        const pos = target()
        return pos !== null && deleteBlock(this.editor, pos)
      },
      // Exit a table into the paragraph below (or create one), matching CodeBlockBoundary.
      'Mod-Enter': () => {
        if (!this.editor.isEditable) return false
        const boundary = tableBoundaryAt(this.editor.state)
        if (!boundary) return false
        return continueAfterBlock(this.editor, boundary.tablePos)
      },
      // Stepping down past the last row of a trailing table (or before another non-textblock) creates a paragraph below.
      ArrowDown: () => {
        if (!this.editor.isEditable) return false
        const boundary = tableBoundaryAt(this.editor.state)
        if (!boundary || boundary.rowIndex !== boundary.tableNode.childCount - 1) return false
        if (!isAtCellEdge(this.editor, boundary, 'down')) return false
        const after = boundary.tablePos + boundary.tableNode.nodeSize
        const next = this.editor.state.doc.nodeAt(after)
        if (next && next.isTextblock) return false
        return continueAfterBlock(this.editor, boundary.tablePos)
      },
      // Stepping up past the first row of a leading table inserts a paragraph above.
      ArrowUp: () => {
        if (!this.editor.isEditable) return false
        const boundary = tableBoundaryAt(this.editor.state)
        if (!boundary || boundary.rowIndex !== 0 || boundary.tablePos !== 0) return false
        if (!isAtCellEdge(this.editor, boundary, 'up')) return false
        return insertParagraphAbove(this.editor, 0)
      },
      // Turn the block into a heading of a given level, or back into prose with 0.
      'Mod-Alt-1': () => turnInto(this.editor, 1),
      'Mod-Alt-2': () => turnInto(this.editor, 2),
      'Mod-Alt-3': () => turnInto(this.editor, 3),
      'Mod-Alt-0': () => turnInto(this.editor, 0),
    }
  },

  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            // Clicking the blank editor canvas below a trailing table / code / hr / image
            // appends a paragraph there instead of snapping the caret back inside the table.
            mousedown: (view, event) => {
              if (!view.editable || event.button !== 0) return false
              const last = view.state.doc.lastChild
              if (!last || last.type.name === 'paragraph') return false
              const lastPos = view.state.doc.content.size - last.nodeSize
              const dom = view.nodeDOM(lastPos)
              if (!(dom instanceof Element)) return false
              if (event.clientY <= dom.getBoundingClientRect().bottom + 2) return false
              event.preventDefault()
              return ensureTrailingParagraph(editor)
            },
          },
        },
      }),
    ]
  },
})

/** `0` is prose; anything else is a heading level. */
function turnInto(editor: Editor, level: 0 | 1 | 2 | 3) {
  const chain = editor.chain().focus()
  return level === 0 ? chain.setParagraph().run() : chain.setHeading({ level }).run()
}
