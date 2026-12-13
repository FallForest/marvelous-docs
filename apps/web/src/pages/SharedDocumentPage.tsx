// A shared document renders its formulas itself: no assistant surface mounts on
// this page, so the KaTeX faces and the ai-math scroll bounds must load here too.
import 'katex/dist/katex.min.css'
import '../styles/ai-math.css'
import { lazy, Suspense, useEffect, useMemo, useState, type MouseEvent } from 'react'
import { loadSharedDocument } from '../lib/shared-document'
import type { SharedDocument } from '../lib/shared-document'
import { renderDocPresentation } from '../lib/export/render-html'
import { AlertCircle, Sparkles } from 'lucide-react'
import ArtIcon from '../components/ui/ArtIcon'
import HtmlBlockSlots from '../components/ui/HtmlBlockSlots'
import ImageViewer from '../components/ui/ImageViewer'

/** Charts are only loaded when a shared document actually contains a visual. */
const AiVisualFigure = lazy(() => import('../components/ai/AiVisualFigure'))

/** Public, unauthenticated view of a document reached through a share link. */
export default function SharedDocumentPage({ token }: { token: string }) {
  const [result, setResult] = useState<{ token: string; doc: SharedDocument } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  /** The image whose shared viewer is open; a document may contain many. */
  const [preview, setPreview] = useState<{ src: string; alt: string } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    setResult(null)
    setPreview(null)
    loadSharedDocument(token, controller.signal)
      .then((doc) => { if (!controller.signal.aborted) setResult({ token, doc }) })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message || '无法加载文档') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [token, attempt])

  const doc = result?.token === token ? result.doc : null
  const pageTitle = doc ? doc.title + ' · Marvelous Docs' : '共享文档 · Marvelous Docs'
  useEffect(() => {
    const previous = document.title
    document.title = pageTitle
    return () => { document.title = previous }
  }, [pageTitle])

  // Hooks run before the loading/error returns below: the presentation is
  // derived once per loaded document rather than rebuilt on every render.
  const presentation = useMemo(
    () => (doc ? renderDocPresentation(doc.content.doc) : null),
    [doc],
  )

  /**
   * One delegated handler for the static document body.
   *
   * The renderer only emits the button around live-reader images, but the HTML
   * is still untrusted input: the click must land on a real button carrying the
   * fixed marker, inside this page's read-only body, and its direct child must
   * be the rendered image. The actual DOM src/alt are then read back, so a
   * multi-image document always opens the image that was clicked. Native
   * <button> semantics provide Enter/Space, touch and focus-return.
   */
  const openDocumentImage = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const button = target.closest('button[data-document-image-preview]')
    if (!(button instanceof HTMLButtonElement)) return
    if (button.type !== 'button' || !button.classList.contains('document-image-preview')) return
    if (!button.closest('.shared-readonly')) return
    const image = button.firstElementChild
    if (!(image instanceof HTMLImageElement) || image.parentElement !== button) return
    const src = image.getAttribute('src')
    if (!src) return
    setPreview({ src, alt: image.getAttribute('alt') || '' })
  }

  if (loading || (!error && !doc)) return <div className="shared-page" data-vt-scope="main"><div className="shared-header"><div className="shared-logo"><ArtIcon name="brand-spark" fallback={<Sparkles size={28} />} /></div><h1>Marvelous Docs</h1></div><p className="shared-state" role="status"><span className="login-spinner" aria-hidden="true" />正在加载文档…</p></div>
  if (error || !doc) return <div className="shared-page" data-vt-scope="main"><div className="shared-header"><div className="shared-logo"><ArtIcon name="brand-spark" fallback={<Sparkles size={28} />} /></div><h1>Marvelous Docs</h1></div><div className="shared-content"><p className="shared-state is-error" role="alert"><ArtIcon name="alert-note" fallback={<AlertCircle size={20} />} /><span>{error || '文档不存在或链接已过期'}</span></p><button type="button" className="secondary-btn" onClick={() => setAttempt((value) => value + 1)}>重新加载</button></div></div>

  return <div className="shared-page" data-vt-scope="main">
    <div className="shared-header">
      <div className="shared-logo"><ArtIcon name="brand-spark" fallback={<Sparkles size={28} />} /></div>
      <span className="shared-brand">Marvelous Docs</span>
      {/* The public page has no comment box, so it must not promise commenting:
          a "commenter" link still resolves to a read-only render here, and the
          badge says what the page can actually do. */}
      <span className="shared-badge">仅查看</span>
    </div>
    {/* Keyed on the token so a second share link replays the entry instead of
        silently swapping the text in place. */}
    <article className="shared-content motion-enter" key={token}>
      <h1 className="shared-document-title"><span>{doc.title || '未命名文档'}</span></h1>
      {/* Delegation lives outside the HTML host so the injected document never
          owns an event handler; only a generated preview button opens a viewer. */}
      <div className="shared-readonly-scope" onClick={openDocumentImage}>
        <HtmlBlockSlots
          html={presentation?.html ?? ''}
          blocks={presentation?.visuals}
          marker="data-document-visual"
          className="shared-readonly"
          // Each lazily loaded figure owns its own boundary: the surrounding
          // text is static HTML and paints immediately, while a chart's JS chunk
          // only withholds that chart's slot instead of the whole document.
          renderBlock={(visual) => (
            <Suspense fallback={null}>
              <AiVisualFigure visual={visual} />
            </Suspense>
          )}
        />
      </div>
    </article>
    <div className="shared-footer">由 Marvelous Docs 分享 · {new Date(doc.updatedAt).toLocaleDateString()}</div>
    {/* Public documents are read-only: no edit, annotate or selection actions
        are passed, and a missing onDownload keeps the viewer free of decorative
        controls. The shared native dialog owns its own styling. */}
    {preview ? <ImageViewer
      src={preview.src}
      alt={preview.alt}
      caption={preview.alt || undefined}
      onClose={() => setPreview(null)}
    /> : null}
  </div>
}