import { closeHistory } from '@tiptap/pm/history';
import type { Mark, Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorState, Transaction } from '@tiptap/pm/state';

/**
 * A captured, replaceable writing selection.
 *
 * `doc` keeps the identity of the document the coordinates were taken from, so
 * a stale selection can never be applied after an intervening edit (ProseMirror
 * documents are immutable, so identity is an exact freshness check).
 */
export type WritingSelection = {
  doc: ProseMirrorNode;
  from: number;
  to: number;
  text: string;
};

/** True when the range lives inside one textblock that is not a code block. */
function isWritingTextblock(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if ($from.parent !== $to.parent) return false;
  const parent = $from.parent;
  if (!parent.isTextblock) return false;
  // `code: true` marks code blocks; anything else is a plain writing surface.
  const spec = parent.type.spec as { code?: boolean } | undefined;
  if (spec?.code) return false;
  return true;
}

/** True when the range touches an inline non-text node (atom or hard break). */
function hasBlockingInline(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): boolean {
  let blocked = false;
  doc.nodesBetween(from, to, (node) => {
    if (blocked) return false;
    // Text nodes are also inline leaves/atoms, so exclude them explicitly.
    if (node.isInline && !node.isText) {
      blocked = true;
      return false;
    }
    return undefined;
  });
  return blocked;
}

/**
 * Capture the current nonempty `TextSelection` as a literal-text target.
 *
 * Returns `null` for non-text selections, collapsed selections, selections that
 * span blocks, code blocks, or ranges containing inline atoms / hard breaks.
 */
export function captureWritingSelection(
  state: EditorState,
): WritingSelection | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection)) return null;
  if (selection.empty || selection.to <= selection.from) return null;

  const from = selection.from;
  const to = selection.to;
  if (!isWritingTextblock(state.doc, from, to)) return null;
  if (hasBlockingInline(state.doc, from, to)) return null;

  // Original coordinates; same textblock, so no separators are introduced.
  const text = state.doc.textBetween(from, to);
  if (!text.trim()) return null;

  return { doc: state.doc, from, to, text };
}

/**
 * Build a transaction replacing the captured selection with literal text.
 *
 * Returns `null` unless the target still belongs to the very document being
 * edited and the replacement is nonblank single-line text. The returned
 * transaction is history-closed so it can be undone as its own step.
 */
export function replaceWritingSelection(
  state: EditorState,
  target: WritingSelection,
  replacement: string,
): Transaction | null {
  // Identity guard: an intervening edit produced a new doc and invalidates this.
  if (state.doc !== target.doc) return null;
  if (typeof replacement !== 'string') return null;
  if (replacement.trim().length === 0) return null;
  if (/[\r\n]/.test(replacement)) return null;

  const { from, to } = target;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 0 || to > state.doc.content.size || from >= to) return null;

  if (!isWritingTextblock(state.doc, from, to)) return null;
  if (hasBlockingInline(state.doc, from, to)) return null;

  let sharedMarks: readonly Mark[] | undefined;
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return;
    sharedMarks = sharedMarks
      ? sharedMarks.filter((mark) => mark.isInSet(node.marks))
      : node.marks;
  });
  const tr = state.tr.replaceWith(from, to, state.schema.text(replacement, sharedMarks));
  return closeHistory(tr);
}

/**
 * Validate that `from`/`to` in `doc` still address exactly the captured text.
 *
 * Returns the target re-based onto `doc` when the range is integral and in
 * bounds, stays inside one replaceable textblock with no inline atoms, and
 * covers byte-identical content; otherwise `null`. No text is searched for.
 */
export function resolveWritingSelection(
  target: WritingSelection,
  doc: ProseMirrorNode,
  from: number,
  to: number,
): WritingSelection | null {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 0 || to > doc.content.size || from >= to) return null;

  if (!isWritingTextblock(doc, from, to)) return null;
  if (hasBlockingInline(doc, from, to)) return null;

  // Only moved coordinates are acceptable; the covered content must be equal.
  if (!doc.slice(from, to).eq(target.doc.slice(target.from, target.to))) {
    return null;
  }

  return { ...target, doc, from, to };
}

/**
 * Carry a captured selection across a transaction that did not touch it.
 *
 * Returns the target unchanged when the transaction left the document alone,
 * and `null` when the target belongs to another document, when any step's map
 * overlaps the range (an edit inside or across it), when the mapped range is
 * invalid or no longer a plain writing textblock, or when formatting inside the
 * range changed. The mapped result keeps the original text.
 */
export function mapWritingSelection(
  target: WritingSelection,
  tr: Transaction,
): WritingSelection | null {
  // Identity guard: the coordinates are only meaningful for this document.
  if (tr.before !== target.doc) return null;
  if (tr.doc === target.doc) return target;

  let { from, to } = target;

  for (const map of tr.mapping.maps) {
    let overlapped = false;
    map.forEach((start, end) => {
      if (overlapped) return;
      if (start === end) {
        // Insertion: only a strictly interior position disturbs the range.
        if (start > from && start < to) overlapped = true;
        return;
      }
      // Replacement/deletion: any intersection with the range disturbs it.
      if (start < to && end > from) overlapped = true;
    });
    if (overlapped) return null;

    // Start sticks to text after an insertion, end sticks to text before it.
    from = map.map(from, 1);
    to = map.map(to, -1);

    if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
    if (from < 0 || to > tr.doc.content.size || from >= to) return null;
  }

  return resolveWritingSelection(target, tr.doc, from, to);
}
