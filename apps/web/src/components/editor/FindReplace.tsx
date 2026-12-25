import { type RefObject, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import type { Editor } from '@tiptap/react'
import ArtIcon from '../ui/ArtIcon'
import { DURATION } from '../../lib/motion'
import { compositionGuard } from '../../lib/editor/ime'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { applyTextReplacement, findTextMatches, isFindShortcut, selectedSearchText } from '../../lib/editor/find-replace'

type Props = { editor: Editor | null; initial?: string; searchInput?: RefObject<HTMLInputElement>; onClose: () => void }

// ProseMirror documents are immutable. Subscribe to document identity rather
// than selection changes; even a silent setContent(..., false) can move ranges.
function usePanelDocument(editor: Editor | null) {
  const subscribe = useCallback((notify: () => void) => {
    editor?.on('transaction', notify)
    return () => { editor?.off('transaction', notify) }
  }, [editor])
  return useSyncExternalStore(subscribe, () => editor?.state.doc ?? null, () => null)
}

export function FindReplace({ editor, initial, searchInput, onClose }: Props) {
  const [query, setQuery] = useState(() => initial ?? (editor ? selectedSearchText(editor.state) : ''))
  const [replace, setReplace] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const reduced = useReducedMotion()
  const [shaking, setShaking] = useState(false)
  const shakeTimer = useRef<number | undefined>(undefined)
  const replayFrame = useRef<number | undefined>(undefined)
  const panel = useRef<HTMLDivElement>(null)
  const localField = useRef<HTMLInputElement>(null)
  const queryField = searchInput ?? localField
  const ime = useRef(compositionGuard())
  const doc = usePanelDocument(editor)
  const matches = useMemo(() => doc ? findTextMatches(doc, query, caseSensitive) : [], [doc, query, caseSensitive])
  // Stay on the actual selected occurrence instead of jumping to a duplicate
  // at the top of the document as soon as Find opens.
  const [index, setIndex] = useState(() => {
    const selection = editor?.state.selection
    return Math.max(0, matches.findIndex(hit => hit.from === selection?.from && hit.to === selection.to))
  })
  const currentIndex = matches.length ? Math.min(index, matches.length - 1) : 0

  useEffect(() => {
    if (document.activeElement === queryField.current) queryField.current?.select()
  }, [queryField])

  // Refresh counts everywhere, but only navigate while the panel owns focus.
  // Reselecting on a body edit would make the next keystroke replace a hit.
  const selectCurrent = useCallback(() => {
    const match = matches[currentIndex]
    if (editor && editor.state.doc === doc && match) editor.chain().setTextSelection(match).scrollIntoView().run()
  }, [editor, doc, matches, currentIndex])

  useEffect(() => {
    if (panel.current?.contains(document.activeElement)) selectCurrent()
  }, [selectCurrent])

  /*
   * Two one-shot reactions to the hit count, both driven by the count itself:
   *   - any change pops the counter, so the new number is noticed rather than
   *     merely present;
   *   - an empty result shakes the field once, so "no match" is felt as well as
   *     read, and the danger border carries the state after the shake ends.
   * Under reduced motion the count still updates and the border still turns
   * red; only the movement is skipped.
   */
  useEffect(() => {
    if (!query) {
      setShaking(false)
      return
    }
    if (reduced || matches.length > 0) {
      setShaking(false)
      return
    }
    // Second miss in a row: drop the class, re-add it on the next frame, or the
    // keyframes are reused and the field does not shake again.
    setShaking(false)
    replayFrame.current = window.requestAnimationFrame(() => {
      setShaking(true)
      window.clearTimeout(shakeTimer.current)
      shakeTimer.current = window.setTimeout(() => setShaking(false), DURATION.slow)
    })
    return () => {
      window.clearTimeout(shakeTimer.current)
      if (replayFrame.current !== undefined) window.cancelAnimationFrame(replayFrame.current)
    }
  }, [matches.length, query, reduced])

  function jump(direction: 1 | -1) {
    if (!editor || editor.state.doc !== doc || !matches.length) return
    const next = (currentIndex + direction + matches.length) % matches.length
    setIndex(next)
    const match = matches[next]!
    editor.chain().setTextSelection(match).scrollIntoView().run()
  }

  function replaceCurrent() {
    if (!editor || editor.state.doc !== doc || !matches.length || !query || !editor.isEditable) return
    const match = matches[currentIndex]!
    // A hit already equal to the replacement needs no undo step. Still
    // advance so a case-insensitive pass can reach the next variant.
    if (!applyTextReplacement(editor, [match], replace)) return jump(1)
    const updated = findTextMatches(editor.state.doc, query, caseSensitive)
    const next = updated.findIndex((item) => item.from >= match.from + replace.length)
    setIndex(next < 0 ? 0 : next)
  }

  function replaceAll() {
    if (!editor || editor.state.doc !== doc || !matches.length || !query || !editor.isEditable) return
    const changed = applyTextReplacement(editor, matches, replace)
    setIndex(0)
    const detail = changed ? '已处理 ' + matches.length + ' 处匹配' : '替换内容相同，无需修改'
    window.dispatchEvent(new CustomEvent('mdoc-notice', { detail }))
  }

  function close() {
    onClose()
    editor?.commands.focus(undefined, { scrollIntoView: false })
  }

  const miss = Boolean(query) && matches.length === 0
  const countText = query ? (matches.length ? currentIndex + 1 : 0) + '/' + matches.length : ''
  // The counter is keyed by what produced it. Remounting is the only reliable
  // way to replay an animation whose class name does not change between hits;
  // a finished animation on an unchanged element is simply reused.
  const countKey = query + '|' + matches.length
  // Under reduced motion the class is never applied at all, so the number still
  // updates but nothing moves to announce it.
  const bumpClass = query && !reduced ? ' is-bumped' : ''

  return <div ref={panel} className="find-panel motion-sink" role="dialog" aria-label="查找替换"
    onFocus={(event) => {
      if (event.target instanceof HTMLInputElement && event.target.type === 'text' &&
          !event.currentTarget.contains(event.relatedTarget)) selectCurrent()
    }}
    onCompositionStart={() => ime.current.start()}
    onCompositionEnd={() => ime.current.end()}
    onKeyDown={(event) => {
      if (isFindShortcut(event.nativeEvent) && !ime.current.blocked(event.nativeEvent)) {
        event.preventDefault()
        queryField.current?.focus()
        queryField.current?.select()
        return
      }
      if (event.key !== 'Enter' && event.key !== 'Escape') return
      if (ime.current.blocked(event.nativeEvent)) {
        event.stopPropagation()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      } else if (event.target === queryField.current) {
        event.preventDefault()
        jump(event.shiftKey ? -1 : 1)
      } else if (event.target instanceof HTMLInputElement && event.target.type === 'text') {
        event.preventDefault()
        if (!event.repeat && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) replaceCurrent()
      }
    }}
  >
    <div className="find-head"><b>查找替换</b><button type="button" className="icon-btn" aria-label="关闭查找" title="关闭查找 (Esc)" onClick={close}><X size={15} /></button></div>
    <label className={'find-field' + (miss ? ' is-empty' : '') + (shaking ? ' is-shaking' : '')}>
      <ArtIcon name="search" fallback={<Search size={14} />} />
      <input ref={queryField} autoFocus value={query} onChange={(event) => { setQuery(event.target.value); setIndex(0) }} placeholder="查找内容" aria-label="查找内容" title="Enter 查找下一个，Shift+Enter 查找上一个" />
      <span key={countKey} className={'find-count' + bumpClass} aria-live="polite">{countText}</span>
    </label>
    <div className="find-actions">
      <button type="button" className="icon-btn" aria-label="上一个" disabled={!matches.length} onClick={() => jump(-1)}><ChevronUp size={15} /></button>
      <button type="button" className="icon-btn" aria-label="下一个" disabled={!matches.length} onClick={() => jump(1)}><ChevronDown size={15} /></button>
      <label className="find-case"><input type="checkbox" checked={caseSensitive} onChange={(event) => { setCaseSensitive(event.target.checked); setIndex(0) }} />区分大小写</label>
    </div>
    <label className="find-field"><input value={replace} onChange={(event) => setReplace(event.target.value)} placeholder="替换为" aria-label="替换为" title="Enter 替换当前匹配项" disabled={!editor?.isEditable} /></label>
    <div className="find-actions">
      <button type="button" className="secondary-btn" onClick={replaceCurrent} disabled={!matches.length || !editor?.isEditable}>替换</button>
      <button type="button" className="secondary-btn" onClick={replaceAll} disabled={!matches.length || !editor?.isEditable}>全部替换</button>
    </div>
  </div>
}

export function OutlinePanel({ editor, onClose }: { editor: Editor | null; onClose: () => void }) {
  const doc = usePanelDocument(editor)
  const headings = useMemo(() => {
    const list: Array<{ level: number; text: string; pos: number }> = []
    doc?.descendants((node, pos) => {
      if (node.type.name === 'heading') list.push({ level: node.attrs.level as number, text: node.textContent, pos })
    })
    return list
  }, [doc])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      onClose()
      editor?.commands.focus(undefined, { scrollIntoView: false })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editor, onClose])

  const caretPos = editor?.state.selection.from ?? -1
  let activePos = -1
  for (const heading of headings) {
    if (heading.pos <= caretPos) activePos = heading.pos
  }

  return <div className="outline-panel motion-sink" role="dialog" aria-label="文档大纲">
    <div className="find-head"><b>文档大纲</b><button type="button" className="icon-btn" aria-label="关闭大纲" title="关闭大纲 (Esc)" onClick={() => { onClose(); editor?.commands.focus(undefined, { scrollIntoView: false }) }}><X size={15} /></button></div>
    {headings.length === 0 ? <p className="outline-empty">给段落设置标题样式后，这里会列出一键跳转的大纲。</p>
      : <ol className="outline-list">{headings.map((heading, position) => {
        const active = heading.pos === activePos
        return <li key={position} style={{ paddingLeft: (heading.level - 1) * 12 }}>
          <button
            type="button"
            className={active ? 'is-active' : undefined}
            aria-current={active ? 'location' : undefined}
            onClick={() => { editor?.chain().focus().setTextSelection(heading.pos + 1).scrollIntoView().run(); onClose() }}
          >{heading.text || '未命名标题'}</button>
        </li>
      })}</ol>}
  </div>
}
