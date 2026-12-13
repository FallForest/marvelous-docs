import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type SyntheticEvent,
} from 'react'
import { MoreHorizontal } from 'lucide-react'
import { createFocusReturn } from '../../lib/focus'
import Popover from './Popover'
import '../../styles/ai-image-viewer.css'

export type ImageViewerAction = {
  label: string
  run: () => void
}

export type ImageViewerProps = {
  /**
   * An already-authorized display source: a relative public path, a protected
   * blob URL, a safe data URL, or a validated remote URL. This component never
   * fetches, signs, or rewrites it.
   */
  src: string
  alt: string
  caption?: string
  onClose: () => void
  onDownload?: () => void
  /**
   * Secondary actions disclosed through the toolbar's single more menu. They
   * are deliberately not buttons of their own: the standing toolbar keeps only
   * viewing, downloading and closing, so it stays readable on a phone.
   */
  actions?: readonly ImageViewerAction[]
}

/**
 * Full-size native <dialog> preview shared by chat, gallery and share views.
 *
 * The caller owns the source. Fit mode is the default; native mode gives the
 * image its real pixel size inside a scrollable stage, so inspecting detail
 * never resamples the bitmap and no CSS transform is involved.
 *
 * Native <dialog> supplies the top layer and focus trap. Escape is handled
 * locally and stopped before the assistant or gallery dialog behind it sees it;
 * focus returns through `createFocusReturn` on unmount. Secondary actions live
 * in one progressive-disclosure menu, itself a Popover portalled into this
 * dialog so it can take focus and clicks inside the modal top layer.
 */
export default function ImageViewer({
  src,
  alt,
  caption,
  onClose,
  onDownload,
  actions,
}: ImageViewerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closedRef = useRef(false)
  const [isNative, setIsNative] = useState(false)
  const [failed, setFailed] = useState(!src)
  const [menuOpen, setMenuOpen] = useState(false)
  const titleId = useId()
  const captionText = caption?.trim() ?? ''
  const actionCount = actions?.length ?? 0

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    setMenuOpen(false)
    const dialog = dialogRef.current
    if (dialog?.open) dialog.close()
    // The parent unmounts this viewer on close, so the mount effect cleanup
    // owns focus return; restoring here as well would hand focus back twice.
    onClose()
  }, [onClose])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const focusReturn = createFocusReturn()
    focusReturn.record()
    if (!dialog.open) dialog.showModal()
    return () => {
      // Close the native dialog first: focus cannot be handed back while the
      // modal still holds the focus trap.
      if (dialog.open) dialog.close()
      focusReturn.restore({ overlay: dialog })
    }
  }, [])

  // A viewer can be reused for another source in place. Neither a failure, a
  // zoom mode nor an open action menu belonging to the old image applies to
  // the new one.
  useEffect(() => {
    setFailed(!src)
    setIsNative(false)
    setMenuOpen(false)
  }, [src])

  const closeThen = (action: () => void) => {
    close()
    action()
  }

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault()
    event.stopPropagation()
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    close()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Escape') return
    // The assistant and gallery dialogs also close on Escape. Consume this
    // press here so one key never tears down the image and the surface behind
    // it. When the action menu is open it owns the first press; the viewer
    // closes on the next one.
    event.preventDefault()
    event.stopPropagation()
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    close()
  }

  return (
    <dialog
      ref={dialogRef}
      className="ai-image-viewer motion-fade"
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={onCancel}
      onKeyDown={onKeyDown}
    >
      <header className="ai-image-viewer-header">
        <h2 id={titleId}>图片预览</h2>
        <div className="ai-image-viewer-actions">
          <button
            type="button"
            aria-pressed={isNative}
            disabled={failed || !src}
            onClick={() => setIsNative((value) => !value)}
          >
            {isNative ? '适应窗口' : '查看原始大小'}
          </button>
          {actionCount > 0 && (
            <div className="menu-anchor ai-image-viewer-more">
              <button
                type="button"
                aria-label="更多图片操作"
                title="更多图片操作"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                disabled={failed || !src}
                onClick={() => setMenuOpen((value) => !value)}
              ><MoreHorizontal size={17} aria-hidden="true" /></button>
              <Popover
                open={menuOpen}
                onClose={() => setMenuOpen(false)}
                label="更多图片操作"
                className="ai-image-viewer-menu"
                portalContainer={dialogRef.current}
              >
                {actions?.map((action) => <button
                  key={action.label}
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => closeThen(action.run)}
                >{action.label}</button>)}
              </Popover>
            </div>
          )}
          {onDownload && (
            <button type="button" onClick={onDownload}>
              下载图片
            </button>
          )}
          <button type="button" onClick={close}>关闭</button>
        </div>
      </header>
      <div
        className={isNative ? 'ai-image-viewer-stage is-native' : 'ai-image-viewer-stage'}
        role="region"
        aria-label="图片预览区域"
        tabIndex={0}
      >
        {failed || !src ? (
          <p className="ai-image-fallback" role="status">插图暂时无法显示。</p>
        ) : (
          <img
            className="ai-image-viewer-img"
            src={src}
            alt={alt}
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => {
              setFailed(true)
              setIsNative(false)
              setMenuOpen(false)
            }}
          />
        )}
      </div>
      {captionText ? <p className="ai-image-viewer-prompt">{captionText}</p> : null}
    </dialog>
  )
}