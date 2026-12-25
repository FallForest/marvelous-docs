import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getMarkRange } from '@tiptap/core'
import type { Editor } from '@tiptap/react'
import { Check, Copy, ExternalLink, Pencil, Unlink } from 'lucide-react'
import { copyText } from '../../lib/clipboard'
import { activeLinkAt, safeHttpHref } from '../../lib/editor/link-editing'
import { visualViewportRect } from '../../lib/viewport'

type LinkTarget = {
  href: string
  from: number | null
  to: number | null
  rect: { left: number; top: number; bottom: number }
}

type LinkPopoverProps = {
  editor: Editor | null
  hidden?: boolean
  onEdit?: (pos: number) => void
}

function displayUrl(href: string): string {
  return href.replace(/^https?:\/\//i, '').replace(/\/$/, '')
}

function resolveAnchorTarget(editor: Editor, anchor: HTMLAnchorElement): LinkTarget | null {
  const href = safeHttpHref(anchor.getAttribute('href') || '')
  if (!href) return null
  const box = anchor.getBoundingClientRect()
  if (box.width === 0 && box.height === 0) return null

  let from: number | null = null
  let to: number | null = null
  try {
    const pos = editor.view.posAtDOM(anchor, 0)
    const mark = editor.state.schema.marks.link
    if (mark && pos >= 0 && pos <= editor.state.doc.content.size) {
      const probe = Math.min(pos + 1, editor.state.doc.content.size)
      const range = getMarkRange(editor.state.doc.resolve(probe), mark)
        ?? getMarkRange(editor.state.doc.resolve(pos), mark)
      if (range) {
        from = range.from
        to = range.to
      }
    }
  } catch {
    // Non-fatal: hover over a detached or read-only anchor still offers Open + Copy.
  }

  return {
    href,
    from,
    to,
    rect: { left: box.left, top: box.top, bottom: box.bottom },
  }
}

function resolveCaretTarget(editor: Editor): LinkTarget | null {
  const active = activeLinkAt(editor.state)
  if (!active) return null
  const probe = Math.min(active.from + 1, active.to)
  const dom = editor.view.domAtPos(probe).node
  const el = dom instanceof HTMLElement ? dom : dom.parentElement
  const anchor = el?.closest('a[href]')
  if (anchor instanceof HTMLAnchorElement) {
    const box = anchor.getBoundingClientRect()
    if (box.width > 0 || box.height > 0) {
      return {
        href: active.href,
        from: active.from,
        to: active.to,
        rect: { left: box.left, top: box.top, bottom: box.bottom },
      }
    }
  }
  const coords = editor.view.coordsAtPos(active.from)
  return {
    href: active.href,
    from: active.from,
    to: active.to,
    rect: { left: coords.left, top: coords.top, bottom: coords.bottom },
  }
}

/** Floating link action bar shown when hovering a link or placing the caret inside one. */
export default function LinkPopover({ editor, hidden = false, onEdit }: LinkPopoverProps) {
  const [hoverTarget, setHoverTarget] = useState<LinkTarget | null>(null)
  const [caretTarget, setCaretTarget] = useState<LinkTarget | null>(null)
  const [copied, setCopied] = useState(false)
  const closeTimer = useRef<number | null>(null)
  const copyTimer = useRef<number | null>(null)

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const scheduleClose = useCallback(() => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      setHoverTarget(null)
      closeTimer.current = null
    }, 180)
  }, [cancelClose])

  useEffect(() => () => {
    cancelClose()
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [cancelClose])

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      setCaretTarget(null)
      setHoverTarget(null)
      return
    }

    const syncCaret = () => {
      if (editor.isDestroyed) return
      setCaretTarget(resolveCaretTarget(editor))
    }
    const onBlur = ({ event }: { event: FocusEvent }) => {
      const next = event.relatedTarget
      if (next instanceof HTMLElement && next.closest('.link-popover')) return
      setCaretTarget(null)
    }
    syncCaret()
    editor.on('selectionUpdate', syncCaret)
    editor.on('transaction', syncCaret)
    editor.on('blur', onBlur)

    const dom = editor.view.dom
    const onMouseOver = (event: MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest('a[href]')
      if (!(anchor instanceof HTMLAnchorElement) || !dom.contains(anchor)) return
      cancelClose()
      setHoverTarget(resolveAnchorTarget(editor, anchor))
    }
    const onMouseOut = (event: MouseEvent) => {
      const fromAnchor = (event.target as HTMLElement | null)?.closest('a[href]')
      if (!fromAnchor) return
      const related = event.relatedTarget as HTMLElement | null
      if (related && (related.closest('.link-popover') || related.closest('a[href]') === fromAnchor)) return
      scheduleClose()
    }

    dom.addEventListener('mouseover', onMouseOver)
    dom.addEventListener('mouseout', onMouseOut)
    return () => {
      editor.off('selectionUpdate', syncCaret)
      editor.off('transaction', syncCaret)
      editor.off('blur', onBlur)
      dom.removeEventListener('mouseover', onMouseOver)
      dom.removeEventListener('mouseout', onMouseOut)
    }
  }, [editor, cancelClose, scheduleClose])

  const target = hidden ? null : (hoverTarget ?? caretTarget)
  if (!editor || editor.isDestroyed || !target) return null

  const view = visualViewportRect()
  const preferAbove = target.rect.bottom + 46 > view.top + view.height - 8
  const top = preferAbove
    ? Math.max(view.top + 8, target.rect.top - 42)
    : Math.min(view.top + view.height - 42, target.rect.bottom + 6)
  const left = Math.max(view.left + 8, Math.min(target.rect.left, view.left + view.width - 340))
  const canEdit = editor.isEditable && target.from !== null && target.to !== null

  return createPortal(
    <div
      className="link-popover block-tool-iconbar"
      style={{ top, left }}
      role="toolbar"
      aria-label="链接操作"
      onMouseEnter={cancelClose}
      onMouseLeave={scheduleClose}
    >
      <a
        className="link-popover-open"
        href={target.href}
        target="_blank"
        rel="noopener noreferrer"
        title={target.href + '（点击在新标签页打开，或按 Ctrl/⌘+点击文中链接）'}
      >
        <ExternalLink size={13} aria-hidden="true" />
        <span className="link-popover-url">{displayUrl(target.href)}</span>
      </a>
      <span className="block-tool-divider" />
      <button
        type="button"
        title={copied ? '已复制链接' : '复制链接'}
        aria-label={copied ? '已复制链接' : '复制链接'}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          void copyText(target.href).then((ok) => {
            if (!ok) return
            setCopied(true)
            if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
            copyTimer.current = window.setTimeout(() => setCopied(false), 1500)
          })
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      {canEdit && (
        <>
          <button
            type="button"
            title="编辑链接"
            aria-label="编辑链接"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const editPos = Math.min(target.from! + 1, target.to!)
              setHoverTarget(null)
              setCaretTarget(null)
              onEdit?.(editPos)
            }}
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className="danger"
            title="取消链接"
            aria-label="取消链接"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const mark = editor.state.schema.marks.link
              if (!mark || target.from === null || target.to === null) return
              const tr = editor.state.tr.removeMark(target.from, target.to, mark).setStoredMarks(null)
              editor.view.dispatch(tr)
              setHoverTarget(null)
              setCaretTarget(null)
              editor.view.focus()
            }}
          >
            <Unlink size={13} />
          </button>
        </>
      )}
    </div>,
    document.body,
  )
}
