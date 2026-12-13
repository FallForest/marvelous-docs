import { captureVisual } from '../ai/visual-snapshot'
import { parseVisualSpec } from '../../lib/ai/visual'

const VISUAL_FENCE_CLASS = 'class="language-ai-visual"'

export type VisualExportHtml = { html: string; fallback: boolean }

/**
 * Converts every valid document visual in `source` to an inline PNG figure.
 *
 * Invalid blocks are left as their original escaped code; a valid block whose
 * capture fails is also left in place and reported through `fallback`. The
 * document is only serialised when at least one replacement happened, so an
 * ordinary export keeps the server's bytes.
 */
export async function renderVisualExportHtml(source: string): Promise<VisualExportHtml> {
  if (!source.includes(VISUAL_FENCE_CLASS)) return { html: source, fallback: false }

  const parsed = new DOMParser().parseFromString(source, 'text/html')
  const article = parsed.querySelector('article')
  if (!article) return { html: source, fallback: false }

  let replaced = 0
  let fallbacks = 0

  for (const code of Array.from(article.querySelectorAll('pre > code.language-ai-visual'))) {
    const visual = parseVisualSpec(code.textContent ?? '')
    if (!visual) continue

    const pre = code.parentElement
    if (!pre) continue

    try {
      const png = await captureVisual(visual)
      const figure = parsed.createElement('figure')
      figure.className = 'document-visual-snapshot'
      figure.style.margin = '1rem 0'
      figure.style.breakInside = 'avoid'

      const image = parsed.createElement('img')
      image.src = png
      image.alt = visual.title.trim() ? '图解：' + visual.title.trim() : '图解'
      image.style.maxWidth = '100%'
      image.style.height = 'auto'
      image.style.display = 'block'
      figure.appendChild(image)

      // Replacing the fence in place keeps its blockquote/list nesting.
      pre.replaceWith(figure)
      replaced += 1
    } catch {
      fallbacks += 1
    }
  }

  if (!replaced) return { html: source, fallback: fallbacks > 0 }
  const doctype = parsed.doctype ? '<!doctype ' + parsed.doctype.name + '>\n' : ''
  return { html: doctype + parsed.documentElement.outerHTML, fallback: fallbacks > 0 }
}
