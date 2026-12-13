import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { markAnimating, staggerDelay } from '../../lib/motion'
import { createFocusReturn } from '../../lib/focus'

type PopoverProps = {
  open: boolean
  onClose: () => void
  children: ReactNode
  align?: 'left' | 'right'
  className?: string
  label: string
  role?: 'menu' | 'listbox'
  id?: string
  /** Select-only comboboxes keep DOM focus on their trigger. */
  focusOnOpen?: boolean
  /**
   * Where the panel is portalled. Defaults to <body>, which is the right host
   * for a menu on the page. A menu opened inside a native <dialog> must mount
   * into that dialog instead: everything outside an open modal dialog is inert,
   * so a panel portalled to <body> would render but never take focus or clicks.
   */
  portalContainer?: HTMLElement | null
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}

type Position = { top: number; left: number; width: number; minWidth: number; maxWidth: number; maxHeight: number; placement: 'below' | 'above' }

type PlacementInput = {
  anchor: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right' | 'width'>
  panel: { width: number; height: number }
  viewport: { left: number; top: number; width: number; height: number }
  align: 'left' | 'right'
  scale?: number
}

const GAP = 6
const EDGE = 8
/** Rows past this index all share the last delay, so a long menu stays synchronous. */
const STAGGER_LIMIT = 8

/** Everything that can act as one navigable row of a menu. */
const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], .menu-item, .tb-menu-item'

function isEnabledRow(node: HTMLElement) {
  return !node.hasAttribute('disabled') && node.getAttribute('aria-disabled') !== 'true' && !node.hidden
}

/**
 * The enabled rows this menu itself owns. Rows of a nested menu are skipped so
 * that a submenu's keys never move focus back out into its parent, and only the
 * outermost row counts when a row wrapper contains another row.
 */
function getMenuItems(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return []
  return Array.from(panel.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)).filter((item) => {
    if (!isEnabledRow(item)) return false
    if (item.closest('[role="menu"]') !== panel) return false
    for (let parent = item.parentElement; parent && parent !== panel; parent = parent.parentElement) {
      if (parent.matches(MENU_ITEM_SELECTOR)) return false
    }
    return true
  })
}

/** Measure in viewport coordinates, then convert to the portal's CSS units. */
export function getPopoverPosition({ anchor, panel, viewport, align, scale = 1 }: PlacementInput): Position {
  const maxWidth = Math.max(0, viewport.width - EDGE * 2)
  const maxHeight = Math.max(0, viewport.height - EDGE * 2)
  const width = Math.min(Math.max(panel.width, anchor.width), maxWidth)
  const spaceBelow = Math.max(0, Math.min(maxHeight, viewport.top + viewport.height - EDGE - anchor.bottom - GAP))
  const spaceAbove = Math.max(0, Math.min(maxHeight, anchor.top - GAP - viewport.top - EDGE))
  const placement = spaceBelow >= panel.height || spaceBelow >= spaceAbove ? 'below' : 'above'
  const availableHeight = placement === 'below' ? spaceBelow : spaceAbove
  const height = Math.min(panel.height, availableHeight)
  const left = Math.min(Math.max(viewport.left + EDGE, align === 'right' ? anchor.right - width : anchor.left), viewport.left + viewport.width - EDGE - width)
  const top = Math.min(Math.max(viewport.top + EDGE, placement === 'below' ? anchor.bottom + GAP : anchor.top - GAP - height), viewport.top + viewport.height - EDGE - height)
  return {
    top: top / scale,
    left: left / scale,
    width: width / scale,
    minWidth: Math.min(anchor.width, maxWidth) / scale,
    maxWidth: maxWidth / scale,
    maxHeight: availableHeight / scale,
    placement,
  }
}

/**
 * Non-modal popover rendered in a portal on document.body with fixed
 * positioning. Portals are required because the trigger often lives inside a
 * scroll container (sidebar, document tree); an absolutely positioned menu
 * there gets clipped by that container's overflow.
 */
export default function Popover({ open, onClose, children, align = 'right', className = '', label, role = 'menu', id, focusOnOpen = true, portalContainer, onMouseEnter, onMouseLeave }: PopoverProps) {
  const marker = useRef<HTMLSpanElement | null>(null)
  const panel = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const [position, setPosition] = useState<Position | null>(null)
  const positioned = position !== null
  /*
   * CONTRACTS §4. Before this existed the popover moved focus to its first row
   * on open and never moved it back: closing with Escape or by picking a row
   * unmounted the focused row, so the browser dropped focus on <body> and the
   * writer's next keystroke went to no one. The controller records the trigger
   * on open and hands focus back on close (see lib/focus.ts for the decision
   * order, including "do not steal a caret the user moved deliberately").
   */
  const focusReturn = useRef(createFocusReturn())

  useLayoutEffect(() => {
    if (!open) { setPosition(null); return }
    const measure = () => {
      const anchor = marker.current?.parentElement
      const node = panel.current
      if (!anchor || !node) return
      const rect = anchor.getBoundingClientRect()
      // An old viewport constraint must not become the next natural size.
      // Restore class-based sizing for this synchronous measurement, including
      // after a resize or a move from a cramped part of the screen.
      const previous = { width: node.style.width, minWidth: node.style.minWidth, maxWidth: node.style.maxWidth }
      node.style.width = ''
      node.style.minWidth = ''
      node.style.maxWidth = ''
      const bounds = node.getBoundingClientRect()
      const styles = getComputedStyle(node)
      const transform = styles.transform === 'none' ? null : new DOMMatrixReadOnly(styles.transform)
      const entranceScale = transform ? Math.hypot(transform.a, transform.b) : 1
      // The entrance animation also scales the panel. It must not be mistaken
      // for CSS zoom or become the panel's standing width after the animation.
      const scale = (node as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom
        || (node.offsetWidth ? bounds.width / node.offsetWidth / entranceScale : 1)
      const border = parseFloat(styles.borderTopWidth) + parseFloat(styles.borderBottomWidth)
      const height = Math.max(node.offsetHeight, node.scrollHeight + border) * scale
      Object.assign(node.style, previous)
      const visual = window.visualViewport
      const next = getPopoverPosition({
        anchor: rect,
        panel: { width: node.offsetWidth * scale, height },
        viewport: { left: visual?.offsetLeft || 0, top: visual?.offsetTop || 0, width: visual?.width || window.innerWidth, height: visual?.height || window.innerHeight },
        align,
        scale,
      })
      setPosition((current) => current && Object.keys(next).every((key) => current[key as keyof Position] === next[key as keyof Position]) ? current : next)
    }
    measure()
    let frame = requestAnimationFrame(measure)
    const scheduleMeasure = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure) }
    const observer = new ResizeObserver(scheduleMeasure)
    if (marker.current?.parentElement) observer.observe(marker.current.parentElement)
    if (panel.current) observer.observe(panel.current)
    if (panel.current?.firstElementChild) observer.observe(panel.current.firstElementChild)
    window.addEventListener('resize', scheduleMeasure)
    window.addEventListener('scroll', scheduleMeasure, true)
    window.visualViewport?.addEventListener('resize', scheduleMeasure)
    window.visualViewport?.addEventListener('scroll', scheduleMeasure)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', scheduleMeasure)
      window.removeEventListener('scroll', scheduleMeasure, true)
      window.visualViewport?.removeEventListener('resize', scheduleMeasure)
      window.visualViewport?.removeEventListener('scroll', scheduleMeasure)
    }
  }, [open, align, children])

  useEffect(() => {
    if (!open) return
    /*
     * Record the trigger before the panel takes focus.
     *
     * In a layout effect, not a passive one: the "focus first row" effect below
     * runs after this, and `autoFocus` children focus during the commit. Recording
     * later would capture the panel's own first button and restore focus into a
     * node that is about to unmount — the exact bug this exists to prevent.
     */
    focusReturn.current.record()
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (panel.current?.contains(target)) return
      const anchor = marker.current?.parentElement
      if (anchor?.contains(target)) return
      closeRef.current()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      /*
       * A popover opened inside a modal <dialog> owns this Escape. Without
       * preventDefault the same keystroke also reaches the dialog, whose cancel
       * closes the whole surface behind the menu. The panel is still mounted
       * here, so it can tell where it lives.
       */
      if (panel.current?.closest('dialog')) event.preventDefault()
      event.stopPropagation()
      closeRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  /*
   * Return focus as the panel goes away, while `panel.current` is still mounted.
   *
   * `restore` needs the closing surface to tell "focus is inside the thing being
   * removed" (destroyed, so fall back) apart from "the writer moved focus here
   * deliberately" (leave it alone). Running this in a cleanup effect means it
   * fires on close and on unmount, and `panel.current` is still the old node in
   * the close case because React has not detached it yet.
   *
   * The controller is a no-op until `record()` has run, so a popover that was
   * never opened cannot drag focus into the document on mount.
   */
  useEffect(() => {
    if (!open) return
    /*
     * Capture both refs at effect time.
     *
     * The cleanup runs on close, after React has already committed the removal of
     * the panel node; reading `panel.current` there would either see `null` (so
     * "focus is inside the closing surface" could not be detected) or, worse, the
     * next panel. The controller reference is stable, but copying it is what makes
     * that true by construction rather than by convention.
     */
    const controller = focusReturn.current
    const overlay = panel.current
    return () => { controller.restore({ overlay }) }
  }, [open])

  useEffect(() => {
    if (!open || !positioned || !panel.current || !focusOnOpen) return
    /*
     * A listbox panel is a select-only combobox surface: DOM focus has to stay
     * on the trigger so typing still reaches its input. Only menus move focus.
     */
    if (role !== 'menu') return
    const candidates = Array.from(panel.current.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR + ', button, [tabindex="0"]'))
    const first = candidates.find((item) => isEnabledRow(item) && item.closest('[role="menu"]') === panel.current)
    first?.focus({ preventScroll: true })
  }, [open, positioned, focusOnOpen, role])

  /*
   * Arrow keys move between the menu's own rows. The handler lives on the panel
   * and ignores everything that is not a plain vertical menu key: printable
   * characters, Enter/Tab/Escape, modifier combinations, search fields, text
   * inputs, listbox surfaces, and keys already handled by a nested menu all
   * keep their normal behavior.
   */
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (role !== 'menu' || event.defaultPrevented) return
    const { key } = event
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const node = event.currentTarget
    const target = event.target instanceof Element ? event.target : null
    if (!target || !node.contains(target)) return
    if (target.closest('[role="menu"]') !== node) return
    if (target.closest('input, textarea, select, [contenteditable="true"], [role="combobox"], [role="searchbox"], [role="textbox"], [role="listbox"]')) return
    const items = getMenuItems(node)
    if (!items.length) return
    const current = items.findIndex((item) => item === target || item.contains(target))
    // A button that is not a row (header close, toggle) keeps its own keys.
    if (current < 0 && target !== node && target.closest('button, a[href], [role="button"], [tabindex="0"]')) return
    const index = key === 'Home'
      ? 0
      : key === 'End'
        ? items.length - 1
        : key === 'ArrowDown'
          ? (current < 0 ? 0 : (current + 1) % items.length)
          : (current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length)
    const next = items[index]
    if (!next) return
    event.preventDefault()
    event.stopPropagation()
    next.focus({ preventScroll: true })
    next.scrollIntoView?.({ block: 'nearest' })
  }

  // The menu moves as one surface; rows only fade in 20ms apart. Translating
  // the rows too would expand the scroll bounds during the entrance.
  // Layout effect, so the class lands before the first paint and the rows never
  // flash fully opaque for a frame before animating.
  useLayoutEffect(() => {
    if (!open) return
    const node = panel.current
    if (!node) return
    const rows = Array.from(node.querySelectorAll<HTMLElement>('.menu-item, .tb-menu-item, [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"]'))
    rows.forEach((row, index) => {
      if (index >= STAGGER_LIMIT) return
      row.style.animationDelay = staggerDelay(index, 20, 140) + 'ms'
      row.classList.add('popover-item-enter')
    })
    // Promote the panel only while it is arriving. A standing will-change on a
    // menu would keep a layer alive for every popover the page has ever opened.
    return markAnimating(node)
  }, [open])

  return <>
    <span ref={marker} hidden aria-hidden="true" />
    {open && createPortal(<div
      ref={panel}
      className={'popover popover-' + align + ' popover-' + (position?.placement ?? 'below') + (className ? ' ' + className : '')}
      role={role}
      id={id}
      aria-label={label}
      onKeyDown={onMenuKeyDown}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      style={position ? { top: position.top, left: position.left, width: position.width, minWidth: position.minWidth, maxWidth: position.maxWidth, maxHeight: position.maxHeight } : { visibility: 'hidden', top: 0, left: 0 }}
    >{children}</div>, portalContainer ?? document.body)}
  </>
}
