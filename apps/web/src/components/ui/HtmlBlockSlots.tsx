import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'

/**
 * The only marker attributes this component understands, as attribute names. It
 * is a closed union owned by the renderers, so the marker can never become an
 * arbitrary selector fragment and needs no sanitising.
 */
type BlockMarker = 'data-assistant-code-block' | 'data-document-visual'

type Props<T> = {
  html: string
  blocks?: readonly T[]
  marker: BlockMarker
  renderBlock: (block: T, index: number) => ReactNode
  className?: string
}

/** A slot only ever carries a plain decimal index; `01`, `1e3`, `+1` are refused. */
const DECIMAL_INDEX = /^(?:0|[1-9][0-9]*)$/

type SlotHost = {
  host: HTMLDivElement
  slot: number
}

function readSlot(host: HTMLDivElement, marker: BlockMarker): number | null {
  const raw = host.getAttribute(marker)
  if (raw === null || !DECIMAL_INDEX.test(raw)) return null
  const slot = Number(raw)
  return Number.isSafeInteger(slot) ? slot : null
}

/**
 * Renders trusted static HTML and mounts React content into empty marker slots
 * without concatenating React output into the HTML string.
 *
 * The HTML is inert markup from the document renderer: each marker is an empty
 * div carrying only a numeric index. Portals keep document nesting intact (a
 * slot inside a blockquote or list item stays inside it) while the block itself
 * is a normal React subtree. Slots are discovered in a layout effect, so the
 * first paint already shows the mounted blocks instead of empty divs.
 *
 * Only real `HTMLDivElement` hosts with a safe decimal index are used, and each
 * slot index is mounted at most once: the first host for an index wins in DOM
 * order, later duplicates are skipped so portal keys stay unique. Blocks past the current `blocks` length
 * render nothing rather than reading adaptively. Host resolution is keyed on
 * `html`/`marker`, so a new `html` re-resolves the slots; because portals are
 * keyed by slot index, an appended block reuses the existing portal keys and
 * earlier cards are retargeted rather than remounted, so their local state
 * (`CodeBlockCard` copy feedback, for example) survives; an unchanged `html`
 * keeps the exact same host nodes and therefore the same portal identities.
 */
export default function HtmlBlockSlots<T>({
  html,
  blocks = [],
  marker,
  renderBlock,
  className,
}: Props<T>) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [slots, setSlots] = useState<SlotHost[]>([])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) {
      setSlots([])
      return
    }
    const seen = new Set<number>()
    const next: SlotHost[] = []
    // `marker` is an attribute name, so it has to be selected as one; a bare
    // `querySelectorAll(marker)` would look for an element of that tag name and
    // match nothing. The closed union keeps the attribute selector well-formed.
    for (const element of root.querySelectorAll('[' + marker + ']')) {
      // The marker is a controlled attribute, but the rendered HTML is still
      // external input: only a div with a valid index may host a portal.
      if (!(element instanceof HTMLDivElement)) continue
      const slot = readSlot(element, marker)
      if (slot === null) continue
      if (seen.has(slot)) continue
      seen.add(slot)
      next.push({ host: element, slot })
    }
    // html or marker changed, so the old host nodes are gone from the DOM and
    // the portals must retarget. Otherwise (an appended block) the previous
    // array is returned unchanged, which React bails out of.
    setSlots((previous) => {
      if (previous.length === next.length
        && previous.every((entry, index) => entry.host === next[index].host && entry.slot === next[index].slot)) {
        return previous
      }
      return next
    })
  }, [html, marker])

  return <>
    {/* className lands on the HTML host itself, matching a plain readonly div;
        the portals below are logical siblings that mount inside its slots. */}
    <div className={className} ref={rootRef} dangerouslySetInnerHTML={{ __html: html }} />
    {slots.map(({ host, slot }) => {
      if (slot >= blocks.length) return null
      // Keyed by slot index, which slot dedupe makes unique: while the html is
      // unchanged the host node and key are stable, so each card keeps its own
      // state across streaming rerenders.
      return createPortal(renderBlock(blocks[slot] as T, slot), host, slot)
    })}
  </>
}