import { getMarkRange } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import type { EditorState, Transaction } from '@tiptap/pm/state'

export type LinkPrompt = { from: number; to: number; href?: string; text?: string; requestId: string; documentId: string }
export type LinkEditSession = { prompt: LinkPrompt; from: number; to: number; valid: boolean }

export function safeHttpHref(value: string): string | null {
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch { return null }
}

/** Normalizes bare hostnames (e.g. `example.com/path`) to https while rejecting unsafe schemes. */
export function normalizeHttpHref(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const direct = safeHttpHref(trimmed)
  if (direct) return direct
  if (/\s/.test(trimmed) || trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null
  }
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+([/:?#]|$)/.test(trimmed)) {
    return safeHttpHref('https://' + trimmed)
  }
  return null
}

/** Opens a validated http/https URL in a new tab with noopener,noreferrer. */
export function openSafeLink(href: string): boolean {
  const safe = safeHttpHref(href)
  if (!safe) return false
  window.open(safe, '_blank', 'noopener,noreferrer')
  return true
}

/** Returns the active link range and metadata when the caret is collapsed inside a valid link. */
export function activeLinkAt(state: EditorState): { from: number; to: number; href: string; text: string } | null {
  if (!state.selection.empty) return null
  const mark = state.schema.marks.link
  if (!mark) return null
  const range = getMarkRange(state.selection.$from, mark)
  if (!range) return null
  const rawHref = state.doc.resolve(range.from).nodeAfter?.marks.find((item) => item.type === mark)?.attrs.href as string | undefined
  const href = rawHref ? safeHttpHref(rawHref) : null
  if (!href) return null
  return { from: range.from, to: range.to, href, text: state.doc.textBetween(range.from, range.to) }
}

/** A caret inside an existing link edits that entire mark. */
export function startLinkEdit(state: EditorState, documentId: string, requestId: string): LinkEditSession {
  let { from, to } = state.selection
  const mark = state.schema.marks.link
  const range = mark && getMarkRange(state.selection.$from, mark)
  if (from === to && range) { from = range.from; to = range.to }
  const href = range && range.from <= from && range.to >= to
    ? state.doc.resolve(from).nodeAfter?.marks.find((item) => item.type === mark)?.attrs.href as string | undefined
    : undefined
  const text = from < to ? state.doc.textBetween(from, to) : undefined
  return { prompt: { from, to, href, text, documentId, requestId }, from, to, valid: true }
}

/** Never re-use a snapshot offset after another collaborator edits the page. */
export function mapLinkEdit(session: LinkEditSession, tr: Transaction): LinkEditSession {
  if (!session.valid || !tr.docChanged) return session
  const start = tr.mapping.mapResult(session.from, 1)
  const end = tr.mapping.mapResult(session.to, session.from === session.to ? 1 : -1)
  const valid = !start.deletedAcross && !end.deletedAcross && (session.from === session.to || end.pos > start.pos)
  return { ...session, from: start.pos, to: end.pos, valid }
}

/** null removes the link while preserving its text; a caret inserts a URL. */
export function linkEditTransaction(state: EditorState, session: LinkEditSession, href: string | null, label?: string): Transaction | null {
  const { from, to, valid } = session
  if (!valid || from < 0 || to > state.doc.content.size || from > to) return null
  const mark = state.schema.marks.link
  if (!mark || (href !== null && !safeHttpHref(href))) return null
  const tr = state.tr
  if (href === null) {
    if (from === to) return null
    tr.removeMark(from, to, mark)
  } else if (label !== undefined) {
    const nextHref = href.trim()
    const nextLabel = label.trim() || nextHref
    if (from === to || nextLabel !== state.doc.textBetween(from, to)) {
      tr.insertText(nextLabel, from, to).addMark(from, from + nextLabel.length, mark.create({ href: nextHref }))
      tr.setSelection(from === to
        ? TextSelection.create(tr.doc, from + nextLabel.length)
        : TextSelection.create(tr.doc, from, from + nextLabel.length))
    } else {
      tr.addMark(from, to, mark.create({ href: nextHref }))
      tr.setSelection(TextSelection.create(tr.doc, from, to))
    }
  } else if (from === to) {
    const text = href.trim()
    tr.insertText(text, from).addMark(from, from + text.length, mark.create({ href: text }))
    tr.setSelection(TextSelection.create(tr.doc, from + text.length))
  } else {
    tr.addMark(from, to, mark.create({ href: href.trim() }))
    tr.setSelection(TextSelection.create(tr.doc, from, to))
  }
  return tr.setStoredMarks(null).scrollIntoView()
}
