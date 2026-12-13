import { getSchema } from '@tiptap/core'
import { DOMParser as ProseMirrorDOMParser } from '@tiptap/pm/model'
import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { buildEditorExtensions } from '../../lib/editor'
import { MAX_WRITING_DRAFT_CHARS, type AiWritingDraft } from '../../lib/ai/writing-draft'
import type { DocJson } from '../../lib/types'
import { MAX_AI_REPLY_QUOTE_CHARS } from '../../lib/ai'
import { getPopoverPosition } from '../ui/Popover'

type Props = {
  transcriptRef: RefObject<HTMLElement | null>
  dialogRef: RefObject<HTMLDialogElement | null>
  onStart: (messageId: string, selectionKey: string, draft: AiWritingDraft) => void
}

type SelectionAction = {
  messageId: string
  selectionKey: string
  text: string
  canWrite: boolean
  canQuote: boolean
  top: number
  left: number
}

const MESSAGE_SELECTOR = '.ai-message-text[data-ai-writing-reply]'
const UI_SELECTOR = 'button, input, textarea, select, [contenteditable="true"], [role="button"], [data-ai-ui], svg, canvas, .ai-visual-figure, [data-ai-figure]'
const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, th, div'
const SAFE_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE', 'TD', 'TH', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'CODE', 'A', 'SUB', 'SUP', 'MARK'])
let cachedParser: ProseMirrorDOMParser | null = null

function titleFrom(text: string): string {
  return Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 80).join('') || '选段'
}

function textDraft(text: string): DocJson {
  const paragraphs = text.split(/\r\n|\r|\n/).map((line) => ({
    type: 'paragraph',
    ...(line ? { content: [{ type: 'text', text: line }] } : {}),
  }))
  return { schemaVersion: 1, doc: { type: 'doc', content: paragraphs } }
}

function parser(): ProseMirrorDOMParser {
  if (!cachedParser) cachedParser = ProseMirrorDOMParser.fromSchema(getSchema(buildEditorExtensions()))
  return cachedParser
}

function cleanFragment(range: Range): DocumentFragment {
  const fragment = range.cloneContents()
  fragment.querySelectorAll(UI_SELECTOR + ', script, style, iframe, object, embed').forEach((node) => node.remove())
  const common = range.commonAncestorContainer
  let node: Element | null = common instanceof Element ? common : common.parentElement
  const chain: Element[] = []
  while (node) {
    if (BLOCK_SELECTOR.split(', ').includes(node.tagName.toLowerCase())) {
      if (SAFE_TAGS.has(node.tagName)) chain.push(node)
      break
    }
    if (SAFE_TAGS.has(node.tagName)) chain.push(node)
    node = node.parentElement
  }
  let wrapped: Node = fragment
  for (const ancestor of chain) {
    const shell = document.createElement(ancestor.tagName.toLowerCase())
    if (ancestor.tagName === 'A') {
      const href = ancestor.getAttribute('href')
      if (href && /^(https?:|mailto:)/i.test(href)) shell.setAttribute('href', href)
    }
    shell.append(wrapped)
    wrapped = shell
  }
  if (wrapped instanceof DocumentFragment) return wrapped
  const result = document.createDocumentFragment()
  result.append(wrapped)
  return result
}

function selectionDraft(range: Range, text: string): AiWritingDraft {
  const fragment = cleanFragment(range)
  try {
    const doc = parser().parse(fragment, { preserveWhitespace: true })
    const value = { schemaVersion: 1 as const, doc: doc.toJSON() as Record<string, unknown> }
    if (JSON.stringify(value).length <= MAX_WRITING_DRAFT_CHARS) {
      return { title: titleFrom(text), content: value }
    }
  } catch {
    // Unsupported reply markup uses the literal selected text below.
  }
  return { title: titleFrom(text), content: textDraft(text) }
}

function isVisible(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function readSelection(transcript: HTMLElement, dialog: HTMLDialogElement): SelectionAction | null {
  if (!dialog.open || !transcript.isConnected) return null
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null
  const range = selection.getRangeAt(0)
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  const end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement
  if (!start || !end) return null
  const message = start.closest<HTMLElement>(MESSAGE_SELECTOR)
  if (!message || !message.contains(end) || !transcript.contains(message) || !isVisible(message)) return null
  for (const control of message.querySelectorAll(UI_SELECTOR)) {
    if (range.intersectsNode(control)) return null
  }
  const messageId = message.getAttribute('data-ai-writing-reply')?.trim()
  const text = selection.toString()
  const canWrite = text.length <= MAX_WRITING_DRAFT_CHARS
  const canQuote = text.length <= MAX_AI_REPLY_QUOTE_CHARS
  if (!messageId || !text.trim() || (!canWrite && !canQuote)) return null
  const dialogRect = dialog.getBoundingClientRect()
  const rect = range.getBoundingClientRect()
  if (!rect.width && !rect.height) return null
  const visual = window.visualViewport
  const vv = { left: visual?.offsetLeft || 0, top: visual?.offsetTop || 0, right: (visual?.offsetLeft || 0) + (visual?.width || window.innerWidth), bottom: (visual?.offsetTop || 0) + (visual?.height || window.innerHeight) }
  const transcriptRect = transcript.getBoundingClientRect()
  const bounds = { left: Math.max(vv.left, dialogRect.left, transcriptRect.left), top: Math.max(vv.top, dialogRect.top, transcriptRect.top), right: Math.min(vv.right, dialogRect.right, transcriptRect.right), bottom: Math.min(vv.bottom, dialogRect.bottom, transcriptRect.bottom) }
  const rects = Array.from(range.getClientRects())
  if (!rects.length || rects.some((part) => part.top < bounds.top || part.bottom > bounds.bottom || part.left < bounds.left || part.right > bounds.right)) return null
  const positionViewport = { left: bounds.left, top: bounds.top, width: Math.max(0, bounds.right - bounds.left), height: Math.max(0, bounds.bottom - bounds.top) }
  const anchor = { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: Math.max(32, rect.width) }
  const panelWidth = canWrite && canQuote ? 230 : 130
  const position = getPopoverPosition({ anchor, panel: { width: panelWidth, height: 40 }, viewport: positionViewport, align: 'left' })
  const prefix = document.createRange()
  prefix.selectNodeContents(message)
  prefix.setEnd(range.startContainer, range.startOffset)
  const endPrefix = document.createRange()
  endPrefix.selectNodeContents(message)
  endPrefix.setEnd(range.endContainer, range.endOffset)
  const selectionKey = `${messageId}:${prefix.toString().length}:${endPrefix.toString().length}:${text}`
  return { messageId, selectionKey, text, canWrite, canQuote, top: position.top, left: position.left }
}

export default function AiReplySelectionAction({ transcriptRef, dialogRef, onStart, onQuote, allowWriting = true }: Props & { onQuote: (quote: { messageId: string; text: string }) => void; allowWriting?: boolean }) {
  const [action, setAction] = useState<SelectionAction | null>(null)
  const dismissedSelectionKey = useRef<string | null>(null)

  useEffect(() => {
    let frame = 0
    const update = () => {
      frame = 0
      const transcript = transcriptRef.current
      const dialog = dialogRef.current
      const next = transcript && dialog ? readSelection(transcript, dialog) : null
      setAction(next && next.selectionKey !== dismissedSelectionKey.current ? next : null)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
    document.addEventListener('selectionchange', schedule)
    document.addEventListener('pointerup', schedule, true)
    document.addEventListener('keyup', schedule, true)
    const allowFreshSelection = (event: Event) => {
      const transcript = transcriptRef.current
      if (transcript && event.target instanceof Node && transcript.contains(event.target)) dismissedSelectionKey.current = null
    }
    document.addEventListener('pointerdown', allowFreshSelection, true)
    document.addEventListener('keydown', allowFreshSelection, true)
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', schedule)
      document.removeEventListener('pointerup', schedule, true)
      document.removeEventListener('keyup', schedule, true)
      document.removeEventListener('pointerdown', allowFreshSelection, true)
      document.removeEventListener('keydown', allowFreshSelection, true)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
    }
  }, [transcriptRef, dialogRef])

  if (!action || !dialogRef.current?.open || (!action.canQuote && !(allowWriting && action.canWrite))) return null
  return (
    <div
      className="bubble-toolbar ai-reply-selection-action"
      role="group"
      aria-label="选段操作"
      style={{ top: action.top, left: action.left }}
      onPointerDown={(event) => event.preventDefault()}
    >
      {action.canWrite && allowWriting && <button
        type="button"
        className="bubble-btn"
        onClick={() => {
          const latest = transcriptRef.current && dialogRef.current ? readSelection(transcriptRef.current, dialogRef.current) : null
          const selection = window.getSelection()
          if (latest?.selectionKey === action.selectionKey && selection?.rangeCount === 1) onStart(latest.messageId, latest.selectionKey, selectionDraft(selection.getRangeAt(0), selection.toString()))
          setAction(null)
        }}
      >选段继续写作</button>}
      {action.canQuote && <button
        type="button"
        className="bubble-btn"
        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.currentTarget.click() } }}
        onClick={() => {
          const latest = transcriptRef.current && dialogRef.current ? readSelection(transcriptRef.current, dialogRef.current) : null
          if (latest?.selectionKey === action.selectionKey) {
            dismissedSelectionKey.current = latest.selectionKey
            onQuote({ messageId: latest.messageId, text: latest.text })
          }
          setAction(null)
        }}
      >引用并追问</button>}
    </div>
  )
}
