import { useEffect, useRef, useState } from 'react'
import { ChevronRight, FileText, Folder, MessageCircle, PanelLeftClose, PanelRight, Share2 } from 'lucide-react'
import type { CSSProperties } from 'react'
import DocumentMenu from '../layout/DocumentMenu'
import ArtIcon from '../ui/ArtIcon'
import IconButton from '../ui/IconButton'
import Popover from '../ui/Popover'
import type { CollabStatus } from '../../lib/app-types'
import type { ExportTarget, SaveStatus } from '../../lib/types'

type Presence = { clientId: number; name: string; color: string }

type TopBarProps = {
  userInitial: string
  title: string
  showRoot: boolean
  /** Folders above the open document, root first; empty at the workspace root. */
  trail: Array<{ id: string; title: string }>
  onOpenTrail: (id: string) => void
  collabStatus: CollabStatus
  collaborators: Presence[]
  sidebarOpen: boolean
  /**
   * Whether a document is mounted. This is the whole contract of the bar: when it
   * is false there is nothing for save state, presence, history, comments, share
   * or export to act on, so none of them render.
   */
  hasDocument: boolean
  favorite: boolean
  saveStatus: SaveStatus
  /** 文档“更多”, which now owns export/print/history/favourite/move/info. */
  documentMenuOpen: boolean
  onDocumentMenu: (open: boolean) => void
  onOpenSidebar: () => void
  onFavorite: () => void
  onExport: (format: ExportTarget) => void
  onHistory: () => void
  onComments: () => void
  onShare: () => void
  onMove: () => void
  onInfo: () => void
  /** Unified right-side workbench / docked AI panel state and toggle. */
  rightPanelOpen?: boolean
  onToggleRightPanel?: () => void
}

/**
 * Folds a long ancestor trail down to its last three entries.
 *
 * Three is the number of levels a breadcrumb can carry beside a title before the
 * title starts to truncate at the common 1280px width. The fold is marked with a
 * collapsed segment rather than silently dropping the head, so the reader can
 * tell the difference between "at the root" and "deep in a tree".
 */
function foldTrail(trail: TopBarProps['trail']): Array<{ id: string | null; title: string }> {
  if (trail.length <= 3) return trail.map((entry) => ({ id: entry.id, title: entry.title }))
  const tail = trail.slice(-2)
  return [{ id: null, title: '' }, ...tail.map((entry) => ({ id: entry.id, title: entry.title }))]
}

const HOVER_DELAY_MS = 160
const supportsFineHover = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches
/**
 * Top bar: breadcrumb, save state, live presence, then document actions.
 *
 * The bar renders only what can act on the mounted screen. On home, a folder, the
 * search results and the trash there is no document, so the save state, the
 * presence stack, 版本历史, 评论, 共享, 收藏 and 导出 are all absent — not disabled.
 * A row of grey icons is a claim that the actions exist and are temporarily
 * unavailable; they do not exist there at all. What remains is what does work
 * everywhere: the sidebar toggle, the path, and the page title.
 *
 * 外观 lives in 设置 (Settings): it is a browser-wide preference rather than
 * a document setting or a separate sidebar popover.
 *
 * The two document actions that stay on the bar are the two a writer reaches for
 * mid-sentence — 评论 and 共享 — with 评论 next to 共享 as the audit asks. Everything
 * else with a document destination moved into 更多, which is why the narrow
 * viewport no longer has to shrink five icons to fit: it renders three controls.
 */
export default function TopBar(props: TopBarProps) {
  const [trailOpen, setTrailOpen] = useState(false)
  const [presenceOpen, setPresenceOpen] = useState(false)
  const trailTimer = useRef<number | null>(null)
  const presenceTimer = useRef<number | null>(null)
  const hiddenTrail = props.trail.length > 3 ? props.trail.slice(0, -2) : []

  useEffect(() => () => {
    if (trailTimer.current !== null) window.clearTimeout(trailTimer.current)
    if (presenceTimer.current !== null) window.clearTimeout(presenceTimer.current)
  }, [])

  const openTrailMenu = () => {
    if (!supportsFineHover()) return
    if (trailTimer.current !== null) window.clearTimeout(trailTimer.current)
    setTrailOpen(true)
  }
  const closeTrailMenuSoon = () => {
    if (!supportsFineHover()) return
    if (trailTimer.current !== null) window.clearTimeout(trailTimer.current)
    trailTimer.current = window.setTimeout(() => { setTrailOpen(false); trailTimer.current = null }, HOVER_DELAY_MS)
  }
  const openPresenceMenu = () => {
    if (!supportsFineHover()) return
    if (presenceTimer.current !== null) window.clearTimeout(presenceTimer.current)
    setPresenceOpen(true)
  }
  const closePresenceMenuSoon = () => {
    if (!supportsFineHover()) return
    if (presenceTimer.current !== null) window.clearTimeout(presenceTimer.current)
    presenceTimer.current = window.setTimeout(() => { setPresenceOpen(false); presenceTimer.current = null }, HOVER_DELAY_MS)
  }

  const collabLabel = props.collabStatus === 'connected' ? '实时协作已连接' : props.collabStatus === 'connecting' ? '实时协作连接中' : '实时协作已断开'

  return <header className="topbar">
    {!props.sidebarOpen && <IconButton label="展开侧边栏" onClick={props.onOpenSidebar}><PanelLeftClose size={17} /></IconButton>}
    <div className="breadcrumbs">
      {props.showRoot && <><span className="crumb-root">我的文档</span><ChevronRight size={13} className="crumb-sep" /></>}
      {/*
       * The path, not just the parent: `parentId` is on every row, so the whole
       * chain costs one walk. A deep path is folded from the left - the folder the
       * reader came from matters more than the one at the top, and a breadcrumb
       * that pushes the title off the bar has stopped being useful.
       */}
      {foldTrail(props.trail).map((crumb, index) => <span key={crumb.id ?? 'gap-' + index} className="crumb-branch">
        {crumb.id
          ? <button type="button" className="crumb-link" onClick={() => props.onOpenTrail(crumb.id!)}>{crumb.title}</button>
          : <span className="crumb-fold-anchor" onMouseEnter={openTrailMenu} onMouseLeave={closeTrailMenuSoon}>
            <button
              type="button"
              className="crumb-link is-folded"
              aria-label="展开上级目录"
              title="查看隐藏的上级目录"
              aria-haspopup="menu"
              aria-expanded={trailOpen}
              onClick={() => setTrailOpen((open) => !open)}
            >…</button>
            <Popover
              open={trailOpen && hiddenTrail.length > 0}
              onClose={() => setTrailOpen(false)}
              label="上级目录"
              align="left"
              className="crumb-fold-menu"
              onMouseEnter={openTrailMenu}
              onMouseLeave={closeTrailMenuSoon}
            >
              {hiddenTrail.map((folder) => <button
                key={folder.id}
                type="button"
                role="menuitem"
                className="menu-item"
                onClick={() => { setTrailOpen(false); props.onOpenTrail(folder.id) }}
              ><ArtIcon name="folder" fallback={<Folder size={14} aria-hidden="true" />} /><span>{folder.title || '未命名文件夹'}</span></button>)}
            </Popover>
          </span>}
        <ChevronRight size={13} className="crumb-sep" />
      </span>)}
      <strong><span className="theme-decoration crumb-title-art" aria-hidden="true"><ArtIcon name={props.hasDocument ? 'document' : 'folder'} fallback={<FileText size={17} />} /></span><span className="crumb-title-copy">{props.title}</span></strong>
    </div>
    <div className="top-actions">
      {/*
       * Save state and presence describe this document and this session. Both are
       * per-document facts — "已保存" for a screen with no body is meaningless, and
       * a presence stack for a folder page says people are editing a folder.
       */}
      {props.hasDocument && <>
        <span className={'save-state sketch-frame save-' + props.saveStatus} role="status" aria-live="polite">
          <span className="save-dot" />{props.saveStatus === 'saving' ? '保存中…' : props.saveStatus === 'error' ? '保存失败' : '已保存'}
        </span>
        <span className="top-divider" aria-hidden="true" />
        <div
          className="collaborators-anchor"
          onMouseEnter={openPresenceMenu}
          onMouseLeave={closePresenceMenuSoon}
        >
          <button
            type="button"
            className="collaborators sketch-frame"
            aria-label={'在线成员（' + (props.collaborators.length + 1) + ' 人）'}
            aria-haspopup="menu"
            aria-expanded={presenceOpen}
            onClick={() => setPresenceOpen((open) => !open)}
          >
            <div className="presence-stack">
              <div className="mini-avatar green" title="你"><span className="presence-letter">{props.userInitial}</span></div>
              {props.collaborators.slice(0, 3).map((person, index) => <div
                key={person.clientId}
                className="mini-avatar presence-enter"
                title={person.name}
                style={{ background: person.color + '24', color: person.color, '--i': index } as CSSProperties}
              ><span className="presence-letter">{person.name[0]?.toUpperCase()}</span></div>)}
              {props.collaborators.length > 3 && <span className="presence-more">{'+' + (props.collaborators.length - 3)}</span>}
            </div>
            <span className={'connection-dot ' + props.collabStatus} aria-hidden="true" />
            <span className="visually-hidden" role="status" aria-live="polite">{collabLabel}</span>
          </button>
          <Popover
            open={presenceOpen}
            onClose={() => setPresenceOpen(false)}
            label="在线成员列表"
            align="right"
            className="presence-popover"
            onMouseEnter={openPresenceMenu}
            onMouseLeave={closePresenceMenuSoon}
          >
            <div className="presence-popover-status">
              <span className={'connection-dot ' + props.collabStatus} aria-hidden="true" />
              <span>{collabLabel}</span>
              <small>{props.collaborators.length + 1} 人在线</small>
            </div>
            <div className="presence-popover-list" role="group" aria-label="协作者">
              <div className="presence-popover-row">
                <div className="mini-avatar green"><span className="presence-letter">{props.userInitial}</span></div>
                <span>你（当前窗口）</span>
              </div>
              {props.collaborators.map((person) => <div key={person.clientId} className="presence-popover-row">
                <div className="mini-avatar" style={{ background: person.color + '24', color: person.color }}>
                  <span className="presence-letter">{person.name[0]?.toUpperCase()}</span>
                </div>
                <span>{person.name}</span>
              </div>)}
            </div>
          </Popover>
        </div>
        <span className="top-divider" aria-hidden="true" />
        {/*
         * 评论 then 共享, in that order: comment is the write-while-reading action
         * and shared is the end state of the document. Both are reachable with one
         * press at every width because they are not duplicated in 更多.
         */}
        <div className="icon-group document-actions">
          <IconButton label="评论" onClick={props.onComments}><ArtIcon name="comment" fallback={<MessageCircle size={16} />} /></IconButton>
          <DocumentMenu
            open={props.documentMenuOpen}
            favorite={props.favorite}
            onOpenMenu={props.onDocumentMenu}
            onExport={props.onExport}
            onHistory={props.onHistory}
            onFavorite={props.onFavorite}
            onMove={props.onMove}
            onInfo={props.onInfo}
            onClose={() => props.onDocumentMenu(false)}
          />
        </div>
        <button type="button" className="share-btn sketch-frame" onClick={props.onShare}><ArtIcon name="share" fallback={<Share2 size={14} />} />共享</button>
      </>}
      {props.onToggleRightPanel && <IconButton
        className="right-panel-toggle"
        label={props.rightPanelOpen ? '收起右侧边栏' : '展开右侧边栏'}
        title={props.rightPanelOpen ? '收起右侧边栏' : '展开右侧边栏（工作台 / AI 助手）'}
        active={Boolean(props.rightPanelOpen)}
        aria-pressed={Boolean(props.rightPanelOpen)}
        onClick={props.onToggleRightPanel}
      ><PanelRight size={17} aria-hidden="true" /></IconButton>}
    </div>
  </header>
}
