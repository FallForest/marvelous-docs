import { useCallback, useEffect, useRef, useState } from 'react'
import { Download } from 'lucide-react'
import ArtIcon from '../ui/ArtIcon'
import { sanitizeHttpsImageUrl } from '../../lib/ai'
import type { AiImage } from '../../lib/ai'
import ImageViewer from '../ui/ImageViewer'
import type { ImageViewerAction } from '../ui/ImageViewer'

type AiImageResultProps = {
  image: AiImage
  prompt: string
  loadAsset: (image: AiImage, signal: AbortSignal) => Promise<Blob>
  onDownload: () => void
  onEdit?: () => void
  onSelectArea?: () => void
  onAnnotate?: () => void
}

/**
 * One generated image. A live data URL is shown immediately. A saved result has
 * no bytes in the message: it uses a normalized HTTPS URL directly when one is
 * available, and otherwise fetches the protected asset blob with the bearer
 * token. If the remote URL fails, the asset is the fallback. Every transient
 * object URL is revoked on replacement and unmount.
 */
export default function AiImageResult({ image, prompt, loadAsset, onDownload, onEdit, onSelectArea, onAnnotate }: AiImageResultProps) {
  const direct = image.dataUrl || sanitizeHttpsImageUrl(image.url) || ''
  const [src, setSrc] = useState(direct)
  const [loading, setLoading] = useState(!direct && !!image.assetId)
  const [failed, setFailed] = useState(!direct && !image.assetId)
  const [viewerOpen, setViewerOpen] = useState(false)
  const objectUrlRef = useRef<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const requestRef = useRef(0)

  const revokeObjectUrl = useCallback(() => {
    if (!objectUrlRef.current) return
    URL.revokeObjectURL(objectUrlRef.current)
    objectUrlRef.current = null
  }, [])

  const loadAssetSource = useCallback(async () => {
    if (!image.assetId) {
      setFailed(true)
      return
    }
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const request = requestRef.current + 1
    requestRef.current = request
    setLoading(true)
    setFailed(false)
    setSrc('')
    try {
      const blob = await loadAsset(image, controller.signal)
      if (requestRef.current !== request || controller.signal.aborted) return
      revokeObjectUrl()
      const objectUrl = URL.createObjectURL(blob)
      objectUrlRef.current = objectUrl
      setSrc(objectUrl)
    } catch {
      if (requestRef.current === request) setFailed(true)
    } finally {
      if (requestRef.current === request) setLoading(false)
    }
  }, [image, loadAsset, revokeObjectUrl])

  useEffect(() => {
    requestRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    revokeObjectUrl()
    const source = image.dataUrl || sanitizeHttpsImageUrl(image.url) || ''
    setSrc(source)
    setFailed(!source && !image.assetId)
    setLoading(!source && !!image.assetId)
    if (!source && image.assetId) void loadAssetSource()
  }, [image.dataUrl, image.url, image.assetId, loadAssetSource, revokeObjectUrl])

  useEffect(() => () => {
    requestRef.current += 1
    abortRef.current?.abort()
    revokeObjectUrl()
  }, [revokeObjectUrl])

  // A cleared, failed or replaced source must never leave a stale lightbox
  // over the figure. The viewer itself never loads or revokes the source.
  useEffect(() => {
    setViewerOpen(false)
  }, [src, failed])

  const handleError = () => {
    if (image.assetId && !objectUrlRef.current) {
      void loadAssetSource()
      return
    }
    setFailed(true)
  }

  const alt = 'AI 生成的插图：' + (prompt || '未命名插图')
  // The AI-specific callbacks become the viewer's generic progressive-disclosure
  // actions. Their labels stay exactly the ones the standalone toolbar showed.
  const viewerActions: ImageViewerAction[] = []
  if (onEdit) viewerActions.push({ label: '编辑此图', run: onEdit })
  if (onSelectArea) viewerActions.push({ label: '圈选编辑', run: onSelectArea })
  if (onAnnotate) viewerActions.push({ label: '标注编辑', run: onAnnotate })

  return <>
    <figure className="ai-image-result" aria-busy={loading}>
      {failed
        ? <div className="ai-image-fallback" role="status">插图暂时无法显示。</div>
        : src
          ? <button
            type="button"
            className="ai-image-viewer-trigger"
            aria-label="查看大图"
            aria-haspopup="dialog"
            onClick={() => setViewerOpen(true)}
          >
            <img
              src={src}
              alt={alt}
              loading="eager"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={handleError}
            />
          </button>
          : <div className="ai-image-fallback" role="status">{loading ? '正在载入插图…' : '插图暂时无法显示。'}</div>}
      <figcaption>
        <span>{prompt || '根据你的描述生成'}</span>
        <span className="ai-image-actions">
          {/*
            Editing and area selection live in the shared viewer's 更多图片操作
            menu, so the caption does not repeat them. The download shortcut
            stays here: it must remain reachable even when the thumbnail failed
            and there is nothing to open in the viewer.
          */}
          <button type="button" onClick={onDownload}><ArtIcon name="download" fallback={<Download size={14} />} />下载图片</button>
        </span>
      </figcaption>
    </figure>
    {viewerOpen && src && !failed && <ImageViewer
      src={src}
      alt={alt}
      caption={prompt}
      onClose={() => setViewerOpen(false)}
      onDownload={onDownload}
      actions={viewerActions}
    />}
  </>
}
