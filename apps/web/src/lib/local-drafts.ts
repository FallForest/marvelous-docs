import { getSchema } from '@tiptap/core'
import type { Schema } from '@tiptap/pm/model'
import { buildEditorExtensions } from './editor'

/** Local safety copies are removed only when the same document has been saved. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
export type LocalDraft = { body: Record<string, unknown>; savedAt?: string; intentionalBlank?: true }

export const draftKey = (id: string) => 'mdocs-draft-' + id

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}

export function sameDraftBody(a: unknown, b: unknown, schema?: { nodeFromJSON: (value: unknown) => { toJSON: () => unknown } }): boolean {
  try {
    // Yjs omits unset attributes while editor JSON contains schema defaults.
    // Compare their parsed document meaning, not that serialization difference.
    return canonical(schema ? schema.nodeFromJSON(a).toJSON() : a) === canonical(schema ? schema.nodeFromJSON(b).toJSON() : b)
  } catch { return false }
}

/** Every text node of a Tiptap body, in document order. */
export function draftText(value: unknown): string {
  const collect = (node: unknown): string => {
    if (!node || typeof node !== 'object') return ''
    const typed = node as { type?: unknown; text?: unknown; content?: unknown }
    if (typed.type === 'hardBreak') return '\n'
    if (typeof typed.text === 'string') return typed.text
    return Array.isArray(typed.content) ? typed.content.map(collect).join('') : ''
  }
  return collect(value)
}

/**
 * Nodes that make a body worth keeping without carrying a single character.
 *
 * A body can be blank of text and still be a real edit: a pasted screenshot, a
 * dividing rule, a table of empty cells you just built. Only a body with none of
 * those and no text is a copy with nothing in it.
 */
const STANDALONE_NODES = new Set(['image', 'horizontalRule', 'table', 'mathInline', 'mathBlock'])

/**
 * True for a body with no text or standalone content. This describes only the
 * body, not how it got there. Recovery treats an unmarked blank as an old mount
 * placeholder; a verified local deletion can intentionally leave it blank.
 */
export function isBlankDraft(value: unknown): boolean {
  if (draftText(value).trim()) return false
  let found = false
  const visit = (node: unknown) => {
    if (found || !node || typeof node !== 'object') return
    const typed = node as { type?: unknown; content?: unknown }
    if (typeof typed.type === 'string' && STANDALONE_NODES.has(typed.type)) { found = true; return }
    if (Array.isArray(typed.content)) typed.content.forEach(visit)
  }
  visit(value)
  return !found
}

/**
 * How a body's words compare, ignoring what serialization adds around them.
 *
 * Every space is dropped, including paragraph breaks: two round trips of one page
 * disagree about trailing whitespace and about the empty paragraph the editor
 * keeps at the end, and neither disagreement is something a writer typed. What
 * survives is the text itself, which is exactly the question "are these the same
 * words?".
 */
const squeeze = (value: unknown) => draftText(value).replace(/\s+/gu, '')

/**
 * True when two bodies hold the same words.
 *
 * "Has this copy already been saved?" is not a serialization question. Two
 * representations of one page differ for reasons that have nothing to do with
 * the writing - attribute defaults the schema fills in, key order after a round
 * trip through PostgreSQL's jsonb, the room's own projection - and comparing
 * them byte for byte kept answering "different" for words the cloud had already
 * accepted. The consequence was that the safety copy was never cleared, so every
 * later visit offered to restore text that was already on the page.
 */
export function sameDraftText(a: unknown, b: unknown): boolean {
  const left = squeeze(a)
  return Boolean(left) && left === squeeze(b)
}

type JsonNode = Record<string, unknown>

function isRecord(value: unknown): value is JsonNode {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

let draftSchema: Schema | undefined

function withoutDefaults(value: unknown, defaults: Record<string, { default?: unknown }> = {}): unknown {
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).filter(([name, item]) => {
    const attr = defaults[name]
    return !attr || !Object.prototype.hasOwnProperty.call(attr, 'default') || canonical(item) !== canonical(attr.default)
  }))
}

/**
 * Match the saved document, not just its words: link destinations, equations,
 * indentation and styles all live on attributes, and a text-only comparison
 * may delete the only copy of an edit.
 *
 * The transport may omit schema defaults and split text runs with identical
 * marks. Retain unknown fields too: using nodeFromJSON here would silently drop
 * attributes the current schema doesn't recognize.
 */
function normalizedBody(value: JsonNode, schema: Schema): JsonNode {
  const normalize = (node: unknown, kind: 'node' | 'mark' = 'node'): unknown => {
    if (!isRecord(node)) return node
    const { attrs, marks, content, ...rest } = node
    const spec = typeof node.type === 'string'
      ? (kind === 'node' ? schema.nodes[node.type]?.spec : schema.marks[node.type]?.spec)
      : undefined
    const cleanAttrs = withoutDefaults(attrs, spec?.attrs)
    if (cleanAttrs !== undefined && (!isRecord(cleanAttrs) || Object.keys(cleanAttrs).length)) rest.attrs = cleanAttrs
    if (Array.isArray(marks) && marks.length) {
      rest.marks = marks.map(mark => normalize(mark, 'mark'))
        .sort((left, right) => canonical(left).localeCompare(canonical(right)))
    } else if (marks !== undefined && !Array.isArray(marks)) {
      rest.marks = marks
    }
    if (Array.isArray(content)) {
      const children: unknown[] = []
      for (const child of content.map(item => normalize(item))) {
        const previous = children[children.length - 1]
        if (isRecord(child) && isRecord(previous) && child.type === 'text' && previous.type === 'text' &&
            typeof child.text === 'string' && typeof previous.text === 'string') {
          const { text: nextText, ...nextStyle } = child
          const { text: previousText, ...previousStyle } = previous
          if (canonical(nextStyle) === canonical(previousStyle)) {
            previous.text = String(previousText) + String(nextText)
            continue
          }
        }
        children.push(child)
      }
      if (children.length) rest.content = children
    } else if (content !== undefined) {
      rest.content = content
    }
    return rest
  }

  const root = normalize(value) as JsonNode
  if (!Array.isArray(root.content)) return root
  // Keep the padding tolerated by old editor round trips at the *document*
  // tail only. Spaces inside paragraphs and indentation in code are edits.
  const blocks = root.content
  const lastBlock = blocks[blocks.length - 1]
  if (isRecord(lastBlock) && lastBlock.type === 'paragraph' && Object.keys(lastBlock).length === 1) {
    blocks.pop()
  }
  const lastProse = blocks[blocks.length - 1]
  if (isRecord(lastProse) && lastProse.type === 'paragraph' && Array.isArray(lastProse.content)) {
    const lastText = lastProse.content[lastProse.content.length - 1]
    if (isRecord(lastText) && lastText.type === 'text' && typeof lastText.text === 'string' && !lastText.marks) {
      const withoutPadding = lastText.text.replace(/ +$/, '')
      if (withoutPadding) lastText.text = withoutPadding
    }
  }
  if (!blocks.length) delete root.content
  return root
}

export function sameDraftContent(a: unknown, b: unknown, schema?: Schema): boolean {
  if (!isRecord(a) || !isRecord(b) || a.type !== 'doc' || b.type !== 'doc') return false
  if (sameDraftBody(a, b)) return true
  const activeSchema = schema ?? (draftSchema ??= getSchema(buildEditorExtensions()))
  return canonical(normalizedBody(a, activeSchema)) === canonical(normalizedBody(b, activeSchema))
}

export function readDraft(storage: DraftStorage, id: string, userId: string): LocalDraft | null {
  try {
    const raw = storage.getItem(draftKey(id))
    if (!raw) return null
    const value = JSON.parse(raw)
    // Older releases stored a bare Tiptap document. It can still be recovered.
    if (value?.type === 'doc' && Array.isArray(value.content)) return { body: value }
    if (value?.format !== 1 || value.userId !== userId || value.documentId !== id) return null
    if (value.body?.type !== 'doc' || !Array.isArray(value.body.content)) return null
    return {
      body: value.body,
      savedAt: typeof value.savedAt === 'string' ? value.savedAt : undefined,
      ...(value.intentionalBlank === true ? { intentionalBlank: true } : {}),
    }
  } catch { return null }
}

export function writeDraft(storage: DraftStorage, id: string, userId: string, body: Record<string, unknown>, options: { intentionalBlank?: boolean } = {}): boolean {
  try {
    storage.setItem(draftKey(id), JSON.stringify({
      format: 1, documentId: id, userId, body, savedAt: new Date().toISOString(),
      ...(options.intentionalBlank ? { intentionalBlank: true } : {}),
    }))
    return true
  } catch { return false }
}

/**
 * Removes the copy regardless of what it holds.
 *
 * Used for an obsolete copy - an unmarked blank placeholder or a matching
 * cloud body - and when a recovery succeeded. Unlike
 * `clearSavedDraft` it does not compare bodies first, because the caller has
 * already decided: the body it is replacing is the one that must go.
 */
export function discardDraft(storage: DraftStorage, id: string): void {
  try { storage.removeItem(draftKey(id)) } catch { /* private mode */ }
}

/**
 * Removes the copy once `savedBody` proves it is no longer needed.
 *
 * The comparison is `sameDraftContent`, not byte equality: see its comment for
 * which transport-only differences are ignored. A later change to text,
 * formatting, or any other document attributes must keep its own copy.
 */
export function clearSavedDraft(storage: DraftStorage, id: string, userId: string, savedBody: unknown): void {
  const current = readDraft(storage, id, userId)
  if (!current || !sameDraftContent(current.body, savedBody)) return
  try { storage.removeItem(draftKey(id)) } catch { /* private mode */ }
}
