/**
 * Renders stored Tiptap JSON to static HTML for the public share page.
 *
 * Any URL in the document is untrusted: the page is rendered anonymously and
 * injected with dangerouslySetInnerHTML, so a `javascript:` href would execute.
 * Link URLs therefore go through safeHref, which allows only http(s), mailto,
 * tel and relative references. Image sources go through the shared
 * safeDocumentImageSource, which additionally accepts raster data URLs but
 * never SVG.
 *
 * This is intentionally a small, closed renderer: it only understands the node
 * types the server schema allows, and escapes every text value, so a shared
 * document cannot inject markup.
 */

import { formatMath, renderMath } from '@marvelous-docs/document-math'
import { parseVisualSpec } from '../ai/visual'
import { safeDocumentImageSource } from '../url'
import type { AiVisual } from '../ai/types'

/** The only URL shapes a document may contain, mirroring the server export path. */
function safeHref(value: unknown): string {
  const href = typeof value === 'string' ? value.trim() : ''
  if (!href) return ''
  if (/^(https?:|mailto:|tel:|#|\/|\.\/|\.\.\/|\?)/i.test(href)) return href
  // Anything with another scheme (javascript:, data:, vbscript:) is dropped.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return ''
  return href
}

/**
 * Heading levels are untrusted document data. Truncate and clamp so the
 * value is always an integer 1..6; the raw value never reaches tag markup.
 */
function headingLevel(value: unknown): number {
  const level = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 1
  return Math.min(6, Math.max(1, level))
}

/**
 * Serialise meaningful native editor spans within the HTML table limits.
 * Default spans are omitted; zero has a different meaning in native HTML.
 */
function tableCellSpans(attrs: Record<string, unknown>): string {
  const span = (name: 'colspan' | 'rowspan', max: number) => {
    const value = attrs[name]
    return typeof value === 'number' && Number.isInteger(value) && value > 1 && value <= max
      ? ' ' + name + '="' + value + '"'
      : ''
  }
  return span('colspan', 1000) + span('rowspan', 65534)
}

/**
 * Image width is author data, never CSS. The editor offers three presets; older
 * documents may carry a plain pixel width. Anything else (a percentage outside
 * the presets, a CSS expression, a negative value) falls back to intrinsic size.
 */
const IMAGE_WIDTH_PRESETS = new Set(['35%', '60%', '100%'])
const MAX_IMAGE_PIXELS = 10_000

type ImageWidth =
  | { kind: 'percent'; percent: '35%' | '60%' | '100%'; data: '35' | '60' | '100' }
  | { kind: 'pixels'; pixels: number }

function imageWidth(value: unknown): ImageWidth | null {
  const raw = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string'
      ? value.trim()
      : ''
  if (!raw) return null
  if (IMAGE_WIDTH_PRESETS.has(raw)) {
    const percent = raw as '35%' | '60%' | '100%'
    return { kind: 'percent', percent, data: percent.slice(0, -1) as '35' | '60' | '100' }
  }
  // `350` and `350px` are both the old pixel form; decimals and other units are
  // not accepted, so the numeric value can only ever become a fixed px length.
  const match = /^([1-9][0-9]{0,4})(?:px)?$/.exec(raw)
  if (!match) return null
  const pixels = Number(match[1])
  if (!Number.isSafeInteger(pixels) || pixels < 1 || pixels > MAX_IMAGE_PIXELS) return null
  return { kind: 'pixels', pixels }
}

/** Alignment is a closed set, matching the editor's image toolbar. */
type ImageAlignment = 'left' | 'center' | 'right'

function imageAlignment(value: unknown): ImageAlignment | null {
  return value === 'left' || value === 'center' || value === 'right' ? value : null
}

/**
 * One image node, in either output mode.
 *
 * `renderDocHTML` is static HTML: the image stays a bare `<img>` with the safe
 * width/alignment attributes, never a button. The live public reader
 * (`renderDocPresentation`) wraps it in an ordinary button carrying the fixed
 * `data-document-image-preview` marker, so the page can delegate clicks to the
 * shared image viewer without putting the source or alt text in JavaScript.
 */
function renderImage(attrs: Record<string, unknown>, preview: boolean): string {
  const src = safeDocumentImageSource(attrs.src)
  if (!src) return ''
  const alt = typeof attrs.alt === 'string' ? attrs.alt : ''
  const width = imageWidth(attrs.width)
  const align = imageAlignment(attrs.textAlign)
  const srcAttr = escapeHtml(src)
  const altAttr = escapeHtml(alt)

  if (!preview) {
    const widthAttr = width
      ? ' width="' + (width.kind === 'percent' ? width.percent : String(width.pixels)) + '"'
      : ''
    const alignAttr = align ? ' data-align="' + align + '"' : ''
    return '<img src="' + srcAttr + '" alt="' + altAttr + '"' + widthAttr + alignAttr + ' loading="lazy">'
  }

  // The button's accessible name repeats the alt text because the image itself
  // is no longer the outer interactive element.
  const label = escapeHtml(alt ? '查看大图：' + alt : '查看大图')
  const widthData = width?.kind === 'percent'
    ? ' data-width="' + width.data + '"'
    : width?.kind === 'pixels'
      ? ' data-width-px="' + String(width.pixels) + '"'
      : ''
  // Only a validated integer reaches this inline length; max-width:100% still
  // caps it against the reader column.
  const widthStyle = width?.kind === 'pixels' ? ' style="width:' + width.pixels + 'px"' : ''
  const alignAttr = align ? ' data-align="' + align + '"' : ''
  return '<button type="button" class="document-image-preview" data-document-image-preview'
    + widthData + widthStyle + alignAttr
    + ' aria-haspopup="dialog" aria-label="' + label + '">'
    + '<img src="' + srcAttr + '" alt="' + altAttr + '" loading="lazy" decoding="async">'
    + '</button>'
}

/**
 * Wraps the shared renderer's KaTeX markup in the public math wrapper.
 *
 * A stored `latex` attribute is document data, never markup: it is handed to
 * the shared helper, which owns KaTeX's strict parsing and trusted output. Only
 * the returned string reaches the page, inside a fixed class wrapper. When the
 * helper refuses the formula (`null`), the original source is shown as escaped
 * text through the same formatter the editor uses, carrying the shared
 * `.ai-math-fallback` marker, so a broken formula stays readable and can never
 * become HTML.
 *
 * Exported because the PDF path needs the exact same wrapper for the server's
 * MathML placeholders; it only asks for the HTML-only KaTeX output there.
 */
export function renderMathMarkup(
  latex: unknown,
  display: boolean,
  output: 'htmlAndMathml' | 'mathml' | 'html' = 'htmlAndMathml',
): string {
  const tag = display ? 'div' : 'span'
  const className = display ? 'ai-math-display' : 'ai-math-inline'
  let markup: string | null = null
  try {
    markup = renderMath(latex, display, output)
  } catch {
    // A renderer that throws is the same case as one that refuses: show source.
    markup = null
  }
  if (markup) return '<' + tag + ' class="' + className + '">' + markup + '</' + tag + '>'
  const source = typeof latex === 'string' ? latex : ''
  // The editor marks unrenderable source with `.ai-math-fallback`; a shared
  // document says the same thing rather than passing escaped text off as math.
  return '<' + tag + ' class="' + className + '"><span class="ai-math-fallback">' + escapeHtml(formatMath(source, display)) + '</span></' + tag + '>'
}

function renderNode(node: Record<string, unknown>, visuals: AiVisual[] | null): string {
  const type = node.type as string
  const content = ((node.content || []) as Record<string, unknown>[])
  const attrs = (node.attrs || {}) as Record<string, unknown>
  if (type === 'doc') {
    // Render children exactly once: collecting a nested visual twice would both
    // duplicate slots and desynchronise their numeric indexes from `visuals`.
    return content.map((child) => renderNode(child, visuals)).join('')
  }
  const text = (n: Record<string, unknown>): string => {
    if (n.type === 'text') {
      let t = escapeHtml(n.text as string || '')
      const marks = (n.marks || []) as Record<string, unknown>[]
      for (const m of marks) {
        if (m.type === 'bold') t = '<strong>' + t + '</strong>'
        else if (m.type === 'italic') t = '<em>' + t + '</em>'
        else if (m.type === 'underline') t = '<u>' + t + '</u>'
        else if (m.type === 'strike') t = '<s>' + t + '</s>'
        else if (m.type === 'code') t = '<code>' + t + '</code>'
        else if (m.type === 'link') {
          const href = safeHref((m.attrs as Record<string, unknown>)?.href)
          t = href
            ? '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer nofollow">' + t + '</a>'
            : t
        }
      }
      return t
    }
    return ((n.content || []) as Record<string, unknown>[]).map(text).join('')
  }
  const inner: string = content.map((child) => {
    if (child.type === 'text') return text(child)
    return renderNode(child, visuals)
  }).join('')

  switch (type) {
    case 'paragraph': return '<p>' + (inner || '<br>') + '</p>'
    case 'heading': {
      const level = headingLevel(attrs.level)
      return '<h' + level + '>' + inner + '</h' + level + '>'
    }
    case 'codeBlock': {
      // A share page renders a validated visual as an inert, numeric slot; the
      // typed spec travels out of band so no document value lands in markup.
      // An invalid spec stays exactly what it was: escaped code.
      if (visuals && attrs.language === 'ai-visual') {
        const source = content.map((c: Record<string, unknown>) => (c.text as string) || '').join('')
        const visual = parseVisualSpec(source)
        if (visual) {
          const slot = visuals.length
          visuals.push(visual)
          return '<div data-document-visual="' + slot + '"></div>'
        }
      }
      return '<pre><code>' + escapeHtml(content.map((c: Record<string, unknown>) => (c.text as string) || '').join('')) + '</code></pre>'
    }
    case 'blockquote': return '<blockquote>' + inner + '</blockquote>'
    case 'bulletList': return '<ul>' + inner + '</ul>'
    case 'orderedList': return '<ol>' + inner + '</ol>'
    case 'listItem': return '<li>' + inner + '</li>'
    case 'taskList': return '<ul class="task-list">' + inner + '</ul>'
    case 'taskItem': {
      // A static document keeps the stored completion state without exposing an
      // editor. Only a real boolean may create the checked attribute; arbitrary
      // node attributes never become HTML or event handlers.
      const checked = attrs.checked === true
      return '<li class="task-item" data-checked="' + String(checked) + '"><input type="checkbox" disabled' + (checked ? ' checked' : '') + ' aria-label="任务完成状态"><div class="task-item-content">' + inner + '</div></li>'
    }
    case 'horizontalRule': return '<hr>'
    case 'mathInline': return renderMathMarkup(attrs.latex, false)
    case 'mathBlock': return renderMathMarkup(attrs.latex, true)
    case 'image': return renderImage(attrs, visuals !== null)
    case 'table': {
      const table = '<table>' + inner + '</table>'
      // A live share link may fit only part of a table. Keep the table's native
      // semantics and make the surrounding scroll area reachable by keyboard.
      // Static HTML, PDF and print keep their original, unwrapped table.
      return visuals === null ? table
        : '<div class="shared-table-scroll" role="region" aria-label="文档表格" tabindex="0">' + table + '</div>'
    }
    case 'tableRow': return '<tr>' + inner + '</tr>'
    case 'tableHeader': return '<th' + tableCellSpans(attrs) + '>' + inner + '</th>'
    case 'tableCell': return '<td' + tableCellSpans(attrs) + '>' + inner + '</td>'
    default: return inner
  }
}

export function renderDocHTML(node: Record<string, unknown> | undefined): string {
  if (!node) return '<p>（空文档）</p>'
  return renderNode(node, null)
}

/**
 * Render a document plus the validated `ai-visual` specs it references.
 *
 * `html` contains one empty `<div data-document-visual="N">` per collected
 * visual, in traversal order (nesting included). The page replaces those slots
 * with React figures, so only the numeric slot index — never a title, label or
 * value — is interpolated into HTML.
 */
export function renderDocPresentation(node: Record<string, unknown> | undefined): { html: string; visuals: AiVisual[] } {
  if (!node) return { html: '<p>（空文档）</p>', visuals: [] }
  const visuals: AiVisual[] = []
  return { html: renderNode(node, visuals), visuals }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}