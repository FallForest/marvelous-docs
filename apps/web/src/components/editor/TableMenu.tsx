import { useEffect, useState } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Columns3, CornerDownLeft, Grid2X2, Rows3, Table2, Trash2 } from 'lucide-react'
import type { Editor } from '@tiptap/react'
import type { Selection } from '@tiptap/pm/state'
import { continueAfterBlock } from '../../lib/editor/blocks'
import { activeTable, type SelectedNode } from '../../lib/editor/selection-target'
import type { BlockGeometry } from '../../hooks/useBlockGeometry'
import { visualViewportRect } from '../../lib/viewport'
import Popover from '../ui/Popover'

type TableSession = SelectedNode & { editor: Editor; selection: Selection }

/** A position alone can now point to a different table or row. */
function stillTargets(session: TableSession): boolean {
  const { editor, pos, node, selection } = session
  if (editor.isDestroyed || !editor.isEditable) return false
  const current = activeTable(editor.state)
  return current?.pos === pos && current.node === node && selection.eq(editor.state.selection)
}

/**
 * Table actions, anchored to the table the cursor is in.
 *
 * Previously this was a permanent button pinned to the bottom-right of the
 * canvas (`right:24px; bottom:52px`), which in a long document sat hundreds of
 * pixels away from the table being edited. It now rides on the table's own rect
 * and only appears while the cursor is inside a table.
 *
 * Motion: the trigger and the panel both live at coordinates that are
 * recomputed as the document scrolls, so the panel's entrance is the shared
 * .motion-rise animation (plays once on mount) rather than a transition, which
 * would re-fire on every re-measure. The rows stay still on hover; only their
 * ground changes colour.
 */
export default function TableMenu({ editor, table }: { editor: Editor | null; table: BlockGeometry | null }) {
  const [session, setSession] = useState<TableSession | null>(null)

  useEffect(() => {
    if (!session) return
    const closeIfStale = () => {
      if (!stillTargets(session)) setSession(current => current === session ? null : current)
    }
    closeIfStale()
    session.editor.on('transaction', closeIfStale)
    return () => { session.editor.off('transaction', closeIfStale) }
  }, [session])

  if (!editor || !editor.isEditable || !table) return null
  const target = activeTable(editor.state)
  // The measured toolbar must belong to the live selection, not a previous
  // render's geometry. In particular, reopening on B must not inherit A's menu.
  if (!target || target.pos !== table.pos) return null
  const open = session?.editor === editor && stillTargets(session)
  const close = () => setSession(null)

  type TableCommand = 'addRowBefore' | 'addRowAfter' | 'addColumnBefore' | 'addColumnAfter' | 'deleteRow' | 'deleteColumn' | 'mergeCells' | 'splitCell' | 'toggleHeaderRow' | 'toggleHeaderColumn' | 'toggleHeaderCell' | 'deleteTable'
  const actions: Array<{ label: string; icon: React.ReactNode; command: TableCommand; danger?: boolean }> = [
    { label: '上方插入行', icon: <ArrowUp size={15} />, command: 'addRowBefore' },
    { label: '下方插入行', icon: <ArrowDown size={15} />, command: 'addRowAfter' },
    { label: '左侧插入列', icon: <ArrowLeft size={15} />, command: 'addColumnBefore' },
    { label: '右侧插入列', icon: <ArrowRight size={15} />, command: 'addColumnAfter' },
    { label: '删除行', icon: <Rows3 size={15} />, command: 'deleteRow', danger: true },
    { label: '删除列', icon: <Columns3 size={15} />, command: 'deleteColumn', danger: true },
    { label: '合并单元格', icon: <Grid2X2 size={15} />, command: 'mergeCells' },
    { label: '拆分单元格', icon: <Grid2X2 size={15} />, command: 'splitCell' },
    { label: '切换表头行', icon: <Rows3 size={15} />, command: 'toggleHeaderRow' },
    { label: '切换表头列', icon: <Columns3 size={15} />, command: 'toggleHeaderColumn' },
    { label: '切换表头单元格', icon: <Grid2X2 size={15} />, command: 'toggleHeaderCell' },
    { label: '删除表格', icon: <Trash2 size={15} />, command: 'deleteTable', danger: true },
  ]

  /*
   * Sits just above the table's top-right corner, clamped into the *visual*
   * viewport. `innerHeight` does not shrink when a phone keyboard opens, so a
   * bar clamped against the window can land under the keyboard where it cannot
   * be tapped. The trigger is 30px tall, hence the 38px margin below the top of
   * the table when there is no room above.
   */
  const view = visualViewportRect()
  const top = Math.max(view.top + 8, Math.min(table.top - 34, view.top + view.height - 38))
  const left = Math.max(view.left + 8, Math.min(table.right - 96, view.left + view.width - 104))

  return <div className="block-tool" style={{ top, left }} contentEditable={false}>
      <button
        type="button"
        className={'block-tool-trigger' + (open ? ' is-open' : '')}
        aria-haspopup="menu"
        aria-expanded={open}
        title="表格操作"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (open) return close()
          const current = activeTable(editor.state)
          if (current?.pos === target.pos && current.node === target.node) {
            setSession({ ...current, editor, selection: editor.state.selection })
          }
        }}
      ><Table2 size={13} /><span>表格</span></button>
      <Popover open={open} onClose={close} label="表格操作" align="right" className="tb-menu">
        {actions.map((action) => <button key={action.command} type="button" role="menuitem"
          disabled={!editor.can()[action.command]()}
          className={'tb-menu-item' + (action.danger ? ' danger' : '')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            // A button from the previous render may receive the click before
            // the transaction-triggered menu closure has committed.
            close()
            if (session?.editor === editor && stillTargets(session)) editor.chain().focus()[action.command]().run()
          }}
        >{action.icon}<span>{action.label}</span></button>)}
        <button
          type="button"
          role="menuitem"
          className="tb-menu-item"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            close()
            if (session?.editor === editor && stillTargets(session)) continueAfterBlock(editor, target.pos)
          }}
        ><CornerDownLeft size={15} /><span>表格下方继续写作</span></button>
      </Popover>
    </div>
}
