import { parseExplore } from './explore'
import type { AiVisual, AiVisualTreeNode } from './types'
import type { DocJson } from '../types'

/** A model can echo a large block; the schema is intentionally tiny. */
export const MAX_VISUAL_JSON_CHARS = 6_000
export const MAX_VISUAL_STEPS = 8
export const MAX_VISUAL_ITEMS = 8
/** A trend needs two points to mean anything and stays readable up to sixteen. */
export const MIN_VISUAL_LINE_ITEMS = 2
export const MAX_VISUAL_LINE_ITEMS = 16
/** A share needs two slices to be a split, and stays readable at eight. */
const MIN_VISUAL_PIE_ITEMS = 2
/** A scatter needs two points to show a relationship; beyond sixteen it turns to noise. */
const MIN_VISUAL_SCATTER_ITEMS = 2
const MAX_VISUAL_SCATTER_ITEMS = 16
const MAX_TITLE = 80
const MAX_LABEL = 48
const MAX_UNIT = 16
const MAX_VALUE = 1_000_000_000_000
/** A tree stays readable at four levels and twenty nodes; one fan-out is five. */
const MAX_TREE_DEPTH = 3
const MAX_TREE_NODES = 20
const MAX_TREE_CHILDREN = 5
const MAX_NOTE = 180
/** A tree is strict: only these keys survive, so nothing is ever echoed through. */
const TREE_KEYS = new Set(['type', 'title', 'root'])
const TREE_NODE_KEYS = new Set(['label', 'note', 'children'])

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function cleanText(value: unknown, max: number, required = false): string | null {
  if (typeof value !== 'string') return required ? null : ''
  const text = value.trim()
  if (required && !text) return null
  if (text.length > max) return null
  return text
}

/**
 * Validate one `{ label, value }` series shared by bar, line and pie.
 *
 * The only difference between them is the domain: bar and pie draw magnitudes so
 * a negative value cannot be rendered, while line shows movement so signed values
 * are meaningful. Everything else — bounded label, finite number, the existing
 * magnitude ceiling — is enforced once here.
 */
function parseItems(
  source: unknown,
  minCount: number,
  maxCount: number,
  allowNegative: boolean,
): Array<{ label: string; value: number }> | null {
  if (!Array.isArray(source) || source.length < minCount || source.length > maxCount) return null
  const items: Array<{ label: string; value: number }> = []
  for (const entry of source) {
    const item = record(entry)
    if (!item) return null
    const label = cleanText(item.label, MAX_LABEL, true)
    const value = item.value
    if (!label || typeof value !== 'number' || !Number.isFinite(value)) return null
    if (value > MAX_VALUE) return null
    if (!allowNegative && value < 0) return null
    if (value < -MAX_VALUE) return null
    items.push({ label, value })
  }
  return items
}

/**
 * A pie slice must be drawable, so the series also needs one positive value.
 *
 * An all-zero ring has no angle to split and would render as an empty circle, so
 * it is rejected rather than guessed at. Source order is preserved.
 */
function parsePieItems(
  source: unknown,
  minCount: number,
  maxCount: number,
): Array<{ label: string; value: number }> | null {
  const items = parseItems(source, minCount, maxCount, false)
  if (!items || !items.some((item) => item.value > 0)) return null
  return items
}

/**
 * Validate one `{ label, x, y }` point series for the scatter form.
 *
 * Both axes share the existing magnitude ceiling, and the label stays required so
 * the accessible reading never degrades to bare numbers. Points keep source order.
 */
function parsePoints(
  source: unknown,
  minCount: number,
  maxCount: number,
): Array<{ label: string; x: number; y: number }> | null {
  if (!Array.isArray(source) || source.length < minCount || source.length > maxCount) return null
  const points: Array<{ label: string; x: number; y: number }> = []
  for (const entry of source) {
    const item = record(entry)
    if (!item) return null
    const label = cleanText(item.label, MAX_LABEL, true)
    const x = item.x
    const y = item.y
    if (!label) return null
    if (typeof x !== 'number' || !Number.isFinite(x) || x > MAX_VALUE || x < -MAX_VALUE) return null
    if (typeof y !== 'number' || !Number.isFinite(y) || y > MAX_VALUE || y < -MAX_VALUE) return null
    points.push({ label, x, y })
  }
  return points
}

/**
 * Validate the optional `unit` suffix shared by bar, line and pie.
 *
 * `undefined` means omitted (also when the model sent only whitespace), `null`
 * means present but malformed. Callers therefore branch once and never echo a
 * pass-through key.
 */
function parseUnit(source: Record<string, unknown>): string | null | undefined {
  if (source.unit !== undefined && typeof source.unit !== 'string') return null
  const unit = cleanText(source.unit, MAX_UNIT)
  if (unit === null) return null
  return unit || undefined
}

/**
 * Bound a tree before recursing, in one linear pass over a work queue.
 *
 * Depth and node count are checked here rather than inside the recursive walk so
 * an oversized or over-deep graph is rejected before any stack growth, and so a
 * six-thousand-character document cannot smuggle in a wider tree. Key and text
 * validation follows in `parseTreeNode`; the two passes together mean a tree is
 * accepted whole or rejected whole, never partially drawn.
 */
function treeWithinLimits(root: Record<string, unknown>): boolean {
  const queue: Array<[unknown, number]> = [[root, 0]]
  let count = 0
  for (let index = 0; index < queue.length; index += 1) {
    const [entry, depth] = queue[index]
    const node = record(entry)
    if (!node) return false
    // The root is depth zero, so four levels means depth three at the deepest.
    if (depth > MAX_TREE_DEPTH) return false
    count += 1
    if (count > MAX_TREE_NODES) return false
    const children = node.children
    if (children === undefined) {
      // Only the root must branch; a leaf deeper down is the normal end.
      if (depth === 0) return false
      continue
    }
    if (!Array.isArray(children) || children.length < 1 || children.length > MAX_TREE_CHILDREN) return false
    for (const child of children) queue.push([child, depth + 1])
  }
  return true
}

/** Validate one node whose depth, size and child count `treeWithinLimits` already bounded. */
function parseTreeNode(node: Record<string, unknown>): AiVisualTreeNode | null {
  if (!Object.keys(node).every((key) => TREE_NODE_KEYS.has(key))) return null
  const label = cleanText(node.label, MAX_LABEL, true)
  if (!label) return null

  let note: string | undefined
  if (node.note !== undefined) {
    // A present note must be text; a blank one is trimmed away rather than kept.
    if (typeof node.note !== 'string') return null
    const text = cleanText(node.note, MAX_NOTE)
    if (text === null) return null
    note = text || undefined
  }

  const parsed: AiVisualTreeNode = { label }
  if (note) parsed.note = note
  if (node.children !== undefined) {
    const source = node.children
    if (!Array.isArray(source)) return null
    const children: AiVisualTreeNode[] = []
    for (const entry of source) {
      const child = record(entry)
      if (!child) return null
      const parsedChild = parseTreeNode(child)
      if (!parsedChild) return null
      children.push(parsedChild)
    }
    parsed.children = children
  }
  return parsed
}

/**
 * Validate the small visual grammar the system prompt describes.
 *
 * This function is the trust boundary between model output and React: only the
 * seven declared shapes, only bounded strings and numbers, and no pass-through of
 * unknown keys. Invalid output returns `null`; the renderer then shows the raw
 * fence as a code block instead of guessing at a partial chart.
 */
export function parseVisualSpec(source: string): AiVisual | null {
  if (!source || source.length > MAX_VISUAL_JSON_CHARS) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(source) as unknown
  } catch {
    return null
  }
  const object = record(parsed)
  if (!object) return null
  const type = object.type
  if (object.title !== undefined && typeof object.title !== 'string') return null
  const title = cleanText(object.title, MAX_TITLE)
  if (title === null) return null

  if (type === 'tree') {
    // Strict envelope: an unknown key, an absent root or an invalid node rejects
    // the whole diagram, so the renderer never draws half a tree.
    if (!Object.keys(object).every((key) => TREE_KEYS.has(key))) return null
    const root = record(object.root)
    if (!root) return null
    if (!treeWithinLimits(root)) return null
    const parsedRoot = parseTreeNode(root)
    if (!parsedRoot) return null
    // A missing or blank title falls back to the root label, already bounded.
    return { type: 'tree', title: title || parsedRoot.label, root: parsedRoot }
  }

  if (type === 'explore') {
    // The topic table and its stricter envelope live in `explore.ts`; this
    // parser still owns the JSON size, title and invalid-fence behaviour.
    return parseExplore(object, title)
  }

  if (type === 'flow') {
    if (!Array.isArray(object.steps) || object.steps.length < 1 || object.steps.length > MAX_VISUAL_STEPS) return null
    const steps: string[] = []
    for (const entry of object.steps) {
      const value = typeof entry === 'string'
        ? cleanText(entry, MAX_LABEL, true)
        : record(entry) ? cleanText(record(entry)?.label, MAX_LABEL, true) : null
      if (!value) return null
      steps.push(value)
    }
    return { type: 'flow', title, steps }
  }

  if (type === 'bar') {
    const items = parseItems(object.items, 1, MAX_VISUAL_ITEMS, false)
    if (!items) return null
    // Bar keeps its historical magnitudes and gains the same optional unit.
    const unit = parseUnit(object)
    if (unit === null) return null
    return unit ? { type: 'bar', title, items, unit } : { type: 'bar', title, items }
  }

  if (type === 'line') {
    const items = parseItems(object.items, MIN_VISUAL_LINE_ITEMS, MAX_VISUAL_LINE_ITEMS, true)
    if (!items) return null
    // Order is meaning here: points stay exactly as supplied, never sorted.
    const unit = parseUnit(object)
    if (unit === null) return null
    return unit ? { type: 'line', title, items, unit } : { type: 'line', title, items }
  }

  if (type === 'pie') {
    const items = parsePieItems(object.items, MIN_VISUAL_PIE_ITEMS, MAX_VISUAL_ITEMS)
    if (!items) return null
    const unit = parseUnit(object)
    if (unit === null) return null
    return unit ? { type: 'pie', title, items, unit } : { type: 'pie', title, items }
  }

  if (type === 'scatter') {
    // Axis labels are required: an unlabelled scatter cannot be read safely.
    const xLabel = cleanText(object.xLabel, MAX_LABEL, true)
    const yLabel = cleanText(object.yLabel, MAX_LABEL, true)
    if (!xLabel || !yLabel) return null
    const items = parsePoints(object.items, MIN_VISUAL_SCATTER_ITEMS, MAX_VISUAL_SCATTER_ITEMS)
    if (!items) return null
    return { type: 'scatter', title, xLabel, yLabel, items }
  }

  return null
}

/** Wrap one validated visual in the document's ordinary editable code block. */
export function visualDocumentContent(visual: AiVisual): DocJson {
  return {
    schemaVersion: 1,
    doc: {
      type: 'doc',
      content: [{
        type: 'codeBlock',
        attrs: { language: 'ai-visual' },
        content: [{ type: 'text', text: JSON.stringify(visual) }],
      }],
    },
  }
}
