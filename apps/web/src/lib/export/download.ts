/**
 * Browser-side file delivery for document exports.
 *
 * Kept free of React so the export path stays unit-testable and every caller
 * (menu, keyboard shortcut, editor toolbar) shares one implementation.
 */

export const EXPORT_MIME: Record<'markdown' | 'html' | 'json', { ext: string; type: string }> = {
  markdown: { ext: 'md', type: 'text/markdown;charset=utf-8' },
  html: { ext: 'html', type: 'text/html;charset=utf-8' },
  json: { ext: 'json', type: 'application/json' },
}

export type PreparedHtml = { html: string; fallback: boolean }

/**
 * The renderer's structural shape. `renderVisualExportHtml` resolves to this
 * module's own `PreparedHtml`, so the injection needs no UI type import.
 */
export interface VisualExportModule {
  renderVisualExportHtml: (source: string) => Promise<PreparedHtml>
}

/**
 * Replaces valid `ai-visual` fences with portable snapshots before a server HTML
 * export leaves the app. The check is cheap and exact: an ordinary document
 * pays one string search and no dynamic import or download.
 */
export async function prepareExportHtml(
  html: string,
  loadVisualExport: () => Promise<VisualExportModule>,
): Promise<PreparedHtml> {
  if (!html.includes('class="language-ai-visual"')) return { html, fallback: false }
  try {
    const { renderVisualExportHtml } = await loadVisualExport()
    return await renderVisualExportHtml(html)
  } catch {
    // Rendering is an enhancement, not a new failure mode: keep the server's
    // original HTML if the browser cannot run the visual renderer.
    return { html, fallback: true }
  }
}

export function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Waits for printable images, but never blocks the print dialog for long. */
async function settleImages(doc: Document, timeout: number): Promise<void> {
  const pending = Array.from(doc.images).filter((image) => !image.complete)
  if (!pending.length) return
  await Promise.race([
    Promise.all(pending.map((image) => new Promise<void>((resolve) => {
      image.addEventListener('load', () => resolve(), { once: true })
      image.addEventListener('error', () => resolve(), { once: true })
    }))),
    new Promise<void>((resolve) => window.setTimeout(resolve, timeout)),
  ])
}

export function printHtmlDocument(html: string) {
  const frame = document.createElement('iframe')
  frame.setAttribute('aria-hidden', 'true')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;opacity:0;pointer-events:none'
  document.body.appendChild(frame)
  const fallback = () => {
    frame.remove()
    const popup = window.open('', '_blank')
    if (!popup) {
      window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '浏览器阻止了打印窗口，请允许弹窗后重试' }))
      return
    }
    popup.document.write(html)
    popup.document.close()
    popup.focus()
    popup.print()
  }
  const frameDocument = frame.contentDocument
  if (!frameDocument) { fallback(); return }
  try {
    frameDocument.open()
    frameDocument.write(html)
    frameDocument.close()
  } catch {
    fallback()
    return
  }
  window.setTimeout(async () => {
    // Embedded snapshots are data URLs, but decoding still races the dialog.
    await settleImages(frameDocument, 1500)
    try {
      frame.contentWindow?.focus()
      frame.contentWindow?.print()
    } catch {
      fallback()
      return
    }
    window.setTimeout(() => frame.remove(), 4000)
  }, 150)
}
