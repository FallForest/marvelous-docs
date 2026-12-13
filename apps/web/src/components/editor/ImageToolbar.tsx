import { useLayoutEffect, useRef, useState } from 'react'
import { AlignCenter, AlignLeft, AlignRight, Eye, Maximize2, Trash2 } from 'lucide-react'
import type { Editor } from '@tiptap/react'
import { NodeSelection } from '@tiptap/pm/state'
import { selectedImage } from '../../lib/editor/selection-target'
import type { BlockGeometry } from '../../hooks/useBlockGeometry'
import { visualViewportRect } from '../../lib/viewport'

/** The image the preview action should show, captured from the real node. */
export type ImagePreviewTarget = { src: string; alt: string }

type Props = {
  editor: Editor | null
  image: BlockGeometry | null
  /**
   * Opens the shared viewer for this exact image. Optional so the bar still
   * works on its own; DocumentEditor always supplies it.
   */
  onViewImage?: (image: ImagePreviewTarget) => void
}

/** Size presets, as a share of the editor column. */
const SIZES: Array<{ label: string; width: string }> = [
  { label: '小', width: '35%' },
  { label: '中', width: '60%' },
  { label: '大', width: '100%' },
]

/**
 * Fallback for documents written before images carried alternate text.
 * A preview with an empty alt is announced as "image" by some readers and as
 * nothing at all by others, so the viewer always receives a usable name.
 */
const IMAGE_ALT_FALLBACK = '文档图片'

/**
 * Toolbar for the selected image.
 *
 * An inserted image had no controls at all: it could not be resized, aligned or
 * removed without selecting it and pressing Backspace, and TextAlign does not
 * cover image nodes. The bar rides on the image's own rect (useBlockGeometry) so
 * it is always adjacent to what it acts on, the same pattern as the code block
 * and table tools.
 */
export default function ImageToolbar({ editor, image, onViewImage }: Props) {
  const barRef = useRef<HTMLDivElement | null>(null)
  const [barWidth, setBarWidth] = useState(0)

  /*
   * Measure the bar instead of hard-coding its width.
   *
   * The reserved width used to be a literal that matched the controls at the
   * time. Adding 查看大图 changed the row, and the row also grows with the
   * browser's font size, so the clamp below reads the rendered width. Measuring
   * after layout means the first frame uses the conservative fallback and the
   * next one is exact.
   */
  useLayoutEffect(() => {
    const bar = barRef.current
    if (!bar) return
    const measure = () => setBarWidth(bar.offsetWidth)
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [image?.pos])

  if (!editor || !editor.isEditable || !image) return null

  const target = selectedImage(editor.state)
  if (!target || target.pos !== image.pos) return null
  const { node } = target
  const align = String(node.attrs.textAlign || '')

  /**
   * Geometry is positional, but the action belongs to the immutable node from
   * this render. A collaborator can replace it at the same offset before
   * React commits. Resizing, deleting and previewing must agree on the target.
   */
  const currentImage = () => {
    if (editor.isDestroyed || !editor.isEditable) return null
    const current = selectedImage(editor.state)
    return current?.pos === target.pos && current.node === node ? current : null
  }

  /** Applies an attribute and keeps the image selected after replacing its markup. */
  const apply = (attrs: Record<string, unknown>) => {
    const current = currentImage()
    if (!current) return
    const tr = editor.state.tr.setNodeMarkup(current.pos, undefined, { ...current.node.attrs, ...attrs })
    editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, current.pos)))
    editor.view.focus()
  }

  const openViewer = () => {
    const current = currentImage()?.node
    if (!onViewImage || !current) return
    const src = typeof current.attrs.src === 'string' ? current.attrs.src : ''
    const alt = typeof current.attrs.alt === 'string' ? current.attrs.alt.trim() : ''
    const title = typeof current.attrs.title === 'string' ? current.attrs.title.trim() : ''
    onViewImage({ src, alt: alt || title || IMAGE_ALT_FALLBACK })
  }

  const view = visualViewportRect()
  // The actual width when known, otherwise a value that fits the full row
  // (including the preview button) at the default font size.
  const reserved = barWidth || 252
  const top = Math.max(view.top + 8, image.top - 34)
  const left = Math.max(view.left + 8, Math.min(image.right - reserved, view.left + view.width - reserved - 8))

  return <div className="block-tool" style={{ top, left }} contentEditable={false}>
    <div ref={barRef} className="block-tool-iconbar" role="toolbar" aria-label="图片操作">
      {onViewImage && <>
        <button type="button" title="查看大图" aria-label="查看大图" onClick={openViewer}><Eye size={13} /></button>
        <span className="block-tool-divider" />
      </>}
      {SIZES.map((size) => <button
        key={size.label}
        type="button"
        className={String(node.attrs.width || '') === size.width ? 'is-active' : ''}
        title={'宽度 ' + size.label}
        aria-label={'宽度 ' + size.label}
        aria-pressed={String(node.attrs.width || '') === size.width}
        onClick={() => apply({ width: size.width })}
      >{size.label}</button>)}
      <button type="button" title="原始大小" aria-label="原始大小" onClick={() => apply({ width: null })}><Maximize2 size={13} /></button>
      <span className="block-tool-divider" />
      <button type="button" className={align === 'left' || !align ? 'is-active' : ''} title="左对齐" aria-label="左对齐" aria-pressed={align === 'left' || !align} onClick={() => apply({ textAlign: 'left' })}><AlignLeft size={13} /></button>
      <button type="button" className={align === 'center' ? 'is-active' : ''} title="居中" aria-label="居中" aria-pressed={align === 'center'} onClick={() => apply({ textAlign: 'center' })}><AlignCenter size={13} /></button>
      <button type="button" className={align === 'right' ? 'is-active' : ''} title="右对齐" aria-label="右对齐" aria-pressed={align === 'right'} onClick={() => apply({ textAlign: 'right' })}><AlignRight size={13} /></button>
      <span className="block-tool-divider" />
      <button type="button" className="danger" title="删除图片" aria-label="删除图片" onClick={() => {
        const current = currentImage()
        if (!current) return
        const { tr } = editor.state
        editor.view.dispatch(tr.delete(current.pos, current.pos + current.node.nodeSize))
      }}><Trash2 size={13} /></button>
    </div>
  </div>
}