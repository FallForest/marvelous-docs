import { useCallback, useState } from 'react'
import type { MutableRefObject } from 'react'
import { api } from '../lib/endpoints'
import {
  downloadTextFile,
  EXPORT_MIME,
  prepareExportHtml,
  printHtmlDocument,
  type VisualExportModule,
} from '../lib/export/download'
import { pdfFilename } from '../lib/export/pdf-pages'
import type { Doc, ExportTarget } from '../lib/types'

type Options = {
  token: string
  /** The open document, read through a ref so the callback stays stable. */
  activeRef: MutableRefObject<Doc | null>
  notify: (message: string) => void
  closeMenu: () => void
  /**
   * The editor's visual renderer, injected by the shell.
   *
   * A hook may only reach into lib/, so it cannot import the component that
   * mounts and rasterises a figure. The caller owns the lazy import and the
   * chunk stays out of the editor's first paint.
   */
  loadVisualExport: () => Promise<VisualExportModule>
}

/** One toast for the whole export; the renderer does not report a reliable count. */
function fallbackSuffix(fallback: boolean): string {
  return fallback ? '（部分图解未能嵌入，已保留源码）' : ''
}

/**
 * The export menu's work: markdown/html/json download, print, and PDF.
 *
 * PDF and print share the server's `html` export — one rendering, two
 * destinations — and the rasteriser is a dynamic import, so the editor's first
 * paint never pays for jsPDF and html2canvas. It lives in a hook because the
 * progress value is real UI state, but nothing else in the shell needs to know
 * how an export is produced.
 */
export function useDocumentExport({ token, activeRef, notify, closeMenu, loadVisualExport }: Options) {
  /** 0..1 while a PDF renders; null when idle. */
  const [pdfProgress, setPdfProgress] = useState<number | null>(null)

  const exportActive = useCallback(async (format: ExportTarget) => {
    closeMenu()
    const doc = activeRef.current
    if (!doc || doc.kind === 'folder') { notify('请先打开一个文档'); return }

    if (format === 'print') {
      try {
        const result = await api.exportDocument(token, doc.id, 'html')
        const prepared = await prepareExportHtml(result.content, loadVisualExport)
        printHtmlDocument(prepared.html)
        if (prepared.fallback) notify('部分图解未能嵌入，已保留源码')
      } catch (error) {
        notify('打印失败：' + (error as Error).message)
      }
      return
    }

    if (format === 'pdf') {
      // A text PDF with Chinese content would need a multi-megabyte font in the
      // bundle, so the browser rasterises the HTML export instead.
      setPdfProgress(0)
      try {
        const [result, pdf] = await Promise.all([
          api.exportDocument(token, doc.id, 'html'),
          import('../lib/export/pdf'),
        ])
        const prepared = await prepareExportHtml(result.content, loadVisualExport)
        const blob = await pdf.htmlToPdf(prepared.html, {
          // An export blocks long enough to need a determinate bar, not a spinner.
          onProgress: setPdfProgress,
        })
        const filename = pdfFilename(doc.title || result.filename || 'document')
        pdf.downloadBlob(filename, blob)
        notify('已导出 ' + filename + fallbackSuffix(prepared.fallback))
      } catch (error) {
        notify('PDF 导出失败：' + (error as Error).message)
      } finally {
        setPdfProgress(null)
      }
      return
    }

    try {
      const result = await api.exportDocument(token, doc.id, format)
      const prepared = format === 'html'
        ? await prepareExportHtml(result.content, loadVisualExport)
        : { html: result.content, fallback: false }
      const filename = result.filename || (doc.title || 'document') + '.' + EXPORT_MIME[format].ext
      downloadTextFile(filename, prepared.html, EXPORT_MIME[format].type)
      notify('已导出 ' + filename + fallbackSuffix(prepared.fallback))
    } catch (error) {
      notify('导出失败：' + (error as Error).message)
    }
  }, [token, activeRef, notify, closeMenu, loadVisualExport])

  return { pdfProgress, exportActive }
}
