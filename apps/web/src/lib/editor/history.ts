import type { Editor } from '@tiptap/core'
import type { Transaction } from '@tiptap/pm/state'
import { closeHistory } from '@tiptap/pm/history'
import { yUndoPluginKey } from 'y-prosemirror'

/**
 * Dispatch one structured edit as its own undo step.
 *
 * Formatted ranges, Rewrite previews, Find/Replace and assistant insertions all
 * edit the document in place, so they share the same history handling: close
 * the capture window around the change, then insert a content-free boundary so
 * the next keystroke is not absorbed into the edit. Live collaboration replaces
 * ProseMirror history with a Yjs UndoManager, which needs the same boundaries.
 *
 * The transaction is dispatched as given: scrolling is the caller's decision,
 * so a caller that wants the viewport moved passes `tr.scrollIntoView()`. This
 * helper never adds it.
 */
export function dispatchIsolatedEdit(editor: Editor, tr: Transaction): boolean {
  if (!editor.isEditable || !tr.docChanged) return false
  const undoManager = yUndoPluginKey.getState(editor.state)?.undoManager
  undoManager?.stopCapturing()
  editor.view.dispatch(closeHistory(tr))
  editor.view.dispatch(closeHistory(editor.state.tr).setMeta('addToHistory', false))
  undoManager?.stopCapturing()
  return true
}