import type { Node as PMNode } from '@tiptap/pm/model'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/core'
import { dispatchIsolatedEdit } from './history'
import { isComposingEvent } from './ime'

export type TextMatch = { from: number; to: number }

/** Only the document body and its own panel claim browser Find. */
export function isFindShortcut(event: KeyboardEvent): boolean {
  return !event.defaultPrevented && !isComposingEvent(event) && !event.altKey && !event.shiftKey &&
    (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f'
}

/** Never turn a multi-block selection, an atom, or a whole long paragraph into a search query. */
export function selectedSearchText(state: EditorState): string {
  const { from, to, empty, $from, $to } = state.selection
  if (empty || to - from > 256 || !$from.sameParent($to) || !$from.parent.isTextblock) return ''
  const text = state.doc.textBetween(from, to, '\n', '\n')
  return text.trim() && !/[\r\n]/.test(text) ? text : ''
}

/**
 * Search text blocks in document coordinates. Formatting can split a word into
 * several text nodes, while lists/tables add structural positions that do not
 * exist in textBetween(). Inline atoms and block boundaries are never searched
 * through, so replacing a word cannot delete an image or merge table cells.
 */
export function findTextMatches(doc: PMNode, query: string, caseSensitive = false): TextMatch[] {
  if (!query) return []
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu')
  const matches: TextMatch[] = []
  doc.descendants((block, pos) => {
    if (!block.isTextblock) return true
    let text = ''
    let start = pos + 1
    const collect = () => {
      pattern.lastIndex = 0
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        matches.push({ from: start + match.index, to: start + match.index + match[0].length })
      }
      text = ''
    }
    block.forEach((child, offset) => {
      if (child.isText) text += child.text!
      else if (child.type.name === 'hardBreak') text += '\n'
      else { collect(); start = pos + 1 + offset + child.nodeSize }
    })
    collect()
    return false
  })
  return matches
}

/** One transaction, plain text, applied backwards to keep every range valid. */
export function replaceTextMatches(state: EditorState, matches: TextMatch[], replacement: string): Transaction {
  // Stored marks describe future typing at the cursor, not the last result
  // in the document. Let each range supply its own formatting instead.
  const tr = state.tr.setStoredMarks(null)
  for (const match of matches.slice().sort((a, b) => b.from - a.from)) {
    // A case-insensitive Replace All may include already-correct occurrences.
    // Re-inserting those would flatten mixed formatting and pollute undo.
    if (match.to - match.from === replacement.length &&
        state.doc.textBetween(match.from, match.to, '', '\n') === replacement) continue
    tr.insertText(replacement, match.from, match.to)
  }
  return tr
}

/** Keep Replace All separate from adjacent typing in both history engines. */
export function applyTextReplacement(editor: Editor, matches: TextMatch[], replacement: string): boolean {
  if (!editor.isEditable || !matches.length) return false
  return dispatchIsolatedEdit(editor, replaceTextMatches(editor.state, matches, replacement))
}
