import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import html2canvas from 'html2canvas'
import { downloadAiImage } from '../../lib/ai/client'
import type { AiVisual } from '../../lib/ai/types'
import AiVisualFigure from './AiVisualFigure'

/**
 * Snapshot the same validated figure used by the assistant and editor.
 * Downloaded PNGs and document exports share this renderer.
 */
const RENDER_WIDTH = 730
/** A tall tree or table must not be allowed to allocate an unbounded bitmap. */
const MAX_CANVAS_PIXELS = 4_000_000
const FONT_TIMEOUT = 2500
const IMAGE_TIMEOUT = 4000

/**
 * html2canvas 1.4.1 cannot parse CSS Color 4 functions, and Chrome serialises
 * color-mix() results as oklab(...). Canvas2D uses the browser's colour
 * pipeline, so probing one pixel yields an sRGB value.
 */
const MODERN_COLOR = /\b(?:oklab|oklch|lab|lch|color)\([^()]*\)/gi
const COLOR_PROPERTIES = [
  'color',
  'background-color',
  'background-image',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'text-decoration-color',
  'text-shadow',
  'box-shadow',
  'caret-color',
  'column-rule-color',
  'fill',
  'stroke',
] as const

let probeContext: CanvasRenderingContext2D | null | undefined
const srgbCache = new Map<string, string>()

function toSrgbColor(value: string): string {
  const cached = srgbCache.get(value)
  if (cached !== undefined) return cached

  if (probeContext === undefined) {
    const probe = document.createElement('canvas')
    probe.width = 1
    probe.height = 1
    probeContext = probe.getContext('2d', { willReadFrequently: true })
  }

  let converted = value
  if (probeContext) {
    const context = probeContext
    // An unsupported value leaves fillStyle at the sentinel.
    context.fillStyle = '#010203'
    context.fillStyle = value
    if (context.fillStyle !== '#010203') {
      context.clearRect(0, 0, 1, 1)
      context.fillRect(0, 0, 1, 1)
      const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data
      converted = alpha === 255
        ? 'rgb(' + r + ', ' + g + ', ' + b + ')'
        : 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alpha / 255 + ')'
    }
  }

  srgbCache.set(value, converted)
  return converted
}

function normalizeColorText(value: string): string {
  if (!/(?:oklab|oklch|lab|lch|color)\(/i.test(value)) return value
  return value.replace(MODERN_COLOR, (token) => toSrgbColor(token))
}

/** Rewrites only the clone's inline styles. */
function normalizeCloneColors(clonedDocument: Document, clonedHost: HTMLElement): void {
  const view = clonedDocument.defaultView
  if (!view) return

  for (const element of [clonedHost, ...Array.from(clonedHost.querySelectorAll('*'))]) {
    const computed = view.getComputedStyle(element)
    for (const property of COLOR_PROPERTIES) {
      const value = computed.getPropertyValue(property)
      if (!value) continue
      const next = normalizeColorText(value)
      if (next !== value) (element as HTMLElement).style.setProperty(property, next)
    }
  }
}

/** Bounded because a document may block webfont loading indefinitely. */
async function settleFonts(): Promise<void> {
  if (!document.fonts?.ready) return
  await Promise.race([
    document.fonts.ready.catch(() => undefined),
    new Promise<void>((resolve) => window.setTimeout(resolve, FONT_TIMEOUT)),
  ])
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

function paperColor(host: HTMLElement): string {
  const figure = host.querySelector('.ai-visual')
  const background = figure ? getComputedStyle(figure).backgroundColor : ''
  return background && background !== 'rgba(0, 0, 0, 0)' ? background : '#ffffff'
}

function prepareStaticCopy(host: HTMLElement): void {
  // Open every tree branch and flatten the disclosure markers so html2canvas
  // paints the hierarchy cleanly in the portable copy.
  host.querySelectorAll<HTMLDetailsElement>('details.ai-tree-disclosure').forEach((details) => {
    details.open = true
    const summary = details.querySelector<HTMLElement>(':scope > summary')
    if (summary) summary.style.display = 'block'
  })

  // A newly mounted chart always starts in plot view. Hide its menu and the
  // interactive formula controls before measuring the picture.
  host
    .querySelectorAll<HTMLElement>('[data-ai-visual-control], button.ai-explore-reset, input.ai-explore-slider')
    .forEach((control) => {
      control.style.display = 'none'
    })
}

/** Mount one validated visual in isolation and return a PNG data URL. */
export async function captureVisual(visual: AiVisual): Promise<string> {
  const host = document.createElement('div')
  host.className = 'document-visual-block'
  host.setAttribute('aria-hidden', 'true')
  host.setAttribute('inert', '')
  // The renderer needs layout but must stay out of view and out of the way.
  host.style.cssText =
    'position:fixed;top:0;left:-20000px;width:' + RENDER_WIDTH + 'px;max-width:none;pointer-events:none;z-index:-1'

  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    flushSync(() => root.render(<AiVisualFigure visual={visual} />))
    prepareStaticCopy(host)

    await settleFonts()
    // Canvas-backed figures schedule their first paint from a render effect.
    await nextFrame()
    await nextFrame()

    const background = paperColor(host)
    host.style.backgroundColor = background

    const cssWidth = Math.max(1, Math.round(host.getBoundingClientRect().width))
    const cssHeight = Math.max(1, Math.round(host.scrollHeight))
    const scale = Math.min(2, Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)))
    const canvas = await html2canvas(host, {
      scale,
      backgroundColor: background,
      useCORS: true,
      logging: false,
      width: cssWidth,
      windowWidth: cssWidth,
      height: cssHeight,
      imageTimeout: IMAGE_TIMEOUT,
      onclone: normalizeCloneColors,
    })

    if (canvas.width < 1 || canvas.height < 1) throw new Error('图解截图为空')
    const png = canvas.toDataURL('image/png')
    if (!png.startsWith('data:image/png;base64,')) throw new Error('图解截图为空')
    return png
  } finally {
    try { root.unmount() } finally { host.remove() }
  }
}

export async function downloadAiVisualPng(visual: AiVisual): Promise<void> {
  const dataUrl = await captureVisual(visual)
  await downloadAiImage({ dataUrl, mimeType: 'image/png' }, visual.title.trim() || '图表')
}
