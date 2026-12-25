import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { BookOpen, CheckSquare, ChevronDown, ChevronRight, Clock3, Folder, Home, LogOut, PanelLeftClose, Plus, Search, Settings2, ShieldCheck, Sparkles, Star, Trash2, X } from 'lucide-react'
import TemplateMenu from '../layout/TemplateMenu'
import TreeItem from '../tree/TreeItem'
import ArtIcon from '../ui/ArtIcon'
import Button from '../ui/Button'
import IconButton from '../ui/IconButton'
import { compositionGuard } from '../../lib/editor/ime'
import type { Doc, DocNode, TreeAction, User } from '../../lib/types'
import type { HomeView } from '../../lib/app-types'

type SidebarProps = {
  user: User
  tree: DocNode[]
  favoriteSet: Set<string>
  activeId: string | null
  selectedFolderId: string | null
  expandedFolders: Set<string>
  homeView: HomeView
  emptyMessage: string
  query: string
  narrow: boolean
  floating: boolean
  newMenuOpen: boolean
  treeExpanded: boolean
  /** Everybody in the workspace, shown in the context card. */
  memberCount?: number | null
  onClose: () => void
  /**
   * Narrows the tree (and the list behind it). Typing here must not change what
   * is open: the editor stays mounted, so the caret and the scroll survive a
   * writer who types a few letters, changes their mind and clears the field.
   */
  onSearch: (value: string) => void
  /** The deliberate second step: Enter in the field, or 查看全部结果. */
  onSearchSubmit: () => void
  /** Escape: clear the field and return focus to it, leaving the document open. */
  onSearchCancel: () => void
  /** True while the results page is the mounted screen, so the row can say so. */
  searchPageOpen: boolean
  /** Appearance and preferences live inside the 设置 dialog. */
  onSettings: () => void
  onHome: () => void
  /** Opens the signed-in AI assistant without leaving the current document. */
  onAssistant: () => void
  /** Opens the flat "all documents" list — the tree root row's own destination. */
  onAllDocuments: () => void
  onAdmin: () => void
  onRecent: () => void
  onFavorites: () => void
  onTrash: () => void
  onOpenTemplates: () => void
  /** Multi-select state; null when the sidebar is not in selection mode. */
  checkedIds: Set<string> | null
  onToggleChecked: (doc: Doc) => void
  onSetCheckedIds?: (next: Set<string> | null) => void
  onEnterSelection: (initialDoc?: Doc) => void
  onExitSelection: () => void
  onBatchDelete: () => void
  onBatchFavorite: () => void
  batchBusy: boolean
  /** Move a document into a folder (null = workspace root) after a drag. */
  onMoveInto: (dragged: Doc, target: Doc | null) => void
  /** Flat document list, so a drag payload can be resolved by id. */
  allDocs: Doc[]
  onToggleTree: () => void
  onNewMenu: (open: boolean) => void
  onCreateDocument: () => void
  onCreateFolder: () => void
  onImport: () => void
  onToggleFolder: (id: string) => void
  onSelectFolder: (doc: Doc) => void
  onSelectDocument: (doc: Doc) => void
  onDocumentAction: (action: TreeAction, doc: Doc) => void
  onHelp: () => void
  onLogout: () => void
}

/**
 * Left sidebar: workspace switcher, search, workspace nav, and the document
 * tree. It is a pure projection of the shell's state — every interaction is a
 * callback, so the shell stays the only place that mutates state.
 */
export default function Sidebar(props: SidebarProps) {
  /**
   * Roving focus for the tree. A document row is a single tab stop; arrow keys
   * move between rows, so a long tree does not put hundreds of stops in the tab
   * order.
   */
  const [focusId, setFocusId] = useState<string | null>(null)
  const [teamExpanded, setTeamExpanded] = useState(true)
  const [newMenuFocusOnOpen, setNewMenuFocusOnOpen] = useState(true)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const creationMoreRef = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const newMenuTimer = useRef<number | null>(null)
  const lastSelectionAnchorRef = useRef<string | null>(null)
  /** One composition tracker for the search field, shared by Enter and Escape. */
  const searchIme = useRef(compositionGuard())

  useEffect(() => () => {
    if (newMenuTimer.current !== null) window.clearTimeout(newMenuTimer.current)
  }, [])

  const { user, tree, favoriteSet, activeId, selectedFolderId, expandedFolders, homeView, floating } = props

  const visibleTreeDocs = useMemo(() => {
    const flat: Doc[] = []
    const walk = (nodes: DocNode[]) => {
      for (const node of nodes) {
        flat.push(node.doc)
        if (node.doc.kind === 'folder' && expandedFolders.has(node.doc.id) && node.children.length > 0) {
          walk(node.children)
        }
      }
    }
    walk(tree)
    return flat
  }, [tree, expandedFolders])

  useEffect(() => {
    if (!props.checkedIds) {
      lastSelectionAnchorRef.current = null
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      props.onExitSelection()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [props.checkedIds, props.onExitSelection])

  const handleRowSelect = (doc: Doc, event: MouseEvent) => {
    if (event.shiftKey && props.onSetCheckedIds) {
      const anchorId = lastSelectionAnchorRef.current ?? props.activeId ?? doc.id
      const fromIndex = visibleTreeDocs.findIndex((item) => item.id === anchorId)
      const toIndex = visibleTreeDocs.findIndex((item) => item.id === doc.id)
      if (fromIndex >= 0 && toIndex >= 0) {
        const start = Math.min(fromIndex, toIndex)
        const end = Math.max(fromIndex, toIndex)
        const next = new Set(props.checkedIds ?? [])
        for (let idx = start; idx <= end; idx += 1) {
          next.add(visibleTreeDocs[idx]!.id)
        }
        props.onSetCheckedIds(next)
        return
      }
    }
    lastSelectionAnchorRef.current = doc.id
    if (!props.checkedIds) {
      props.onEnterSelection(doc)
      return
    }
    props.onToggleChecked(doc)
  }

  const allVisibleSelected = visibleTreeDocs.length > 0 && visibleTreeDocs.every((doc) => props.checkedIds?.has(doc.id))
  const toggleSelectAll = () => {
    if (props.onSetCheckedIds) {
      props.onSetCheckedIds(allVisibleSelected ? new Set() : new Set(visibleTreeDocs.map((doc) => doc.id)))
      return
    }
    for (const doc of visibleTreeDocs) {
      const isChecked = props.checkedIds?.has(doc.id) ?? false
      if (allVisibleSelected ? isChecked : !isChecked) props.onToggleChecked(doc)
    }
  }

  const supportsFineHover = () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover) and (pointer: fine)').matches

  const openNewMenuOnHover = () => {
    if (!supportsFineHover()) return
    if (newMenuTimer.current !== null) {
      window.clearTimeout(newMenuTimer.current)
      newMenuTimer.current = null
    }
    setNewMenuFocusOnOpen(false)
    props.onNewMenu(true)
  }

  const closeNewMenuSoon = () => {
    if (!supportsFineHover()) return
    if (newMenuTimer.current !== null) window.clearTimeout(newMenuTimer.current)
    newMenuTimer.current = window.setTimeout(() => {
      props.onNewMenu(false)
      newMenuTimer.current = null
    }, 180)
  }

  /** Moves focus to the next or previous focusable row in DOM order. */
  const moveFocus = (from: string, delta: number) => {
    const root = treeRef.current
    if (!root) return
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[role="treeitem"]'))
    const index = rows.findIndex((row: HTMLElement) => row.getAttribute('data-doc-id') === from)
    const next = rows[Math.min(Math.max(index + delta, 0), rows.length - 1)]
    const id = next?.getAttribute('data-doc-id')
    if (id) { setFocusId(id); next?.focus() }
  }

  const initial = (user.name || user.email)[0]!.toUpperCase()
  const modifierKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  /** Something to search for: the only state in which a results-page row is honest. */
  const showPageEntry = props.query.trim().length > 0

  return <aside className={'sidebar' + (floating ? ' sidebar-floating' : '')} aria-label="文档导航">
    <div className="brand-row">
      <div className="brand-mark"><ArtIcon name="brand-spark" fallback={<Sparkles size={16} />} /></div>
      <span className="brand-name"><small className="brand-byline theme-decoration" aria-hidden="true">ZHZ’s</small><span className="brand-title">Marvelous Docs</span></span>
      <button type="button" className="icon-btn push" aria-label="收起侧边栏" title="收起侧边栏" onClick={props.onClose}><PanelLeftClose size={17} /></button>
    </div>

    {/* Floating on a narrow viewport, the sidebar overlaps the page instead of
        shrinking it, so it needs its own readable surface rather than the
        translucent one it has as a static column. */}
    <div className="sidebar-scroll">
      {/*
       * Workspace context, not a menu.
       *
       * This block used to open a popover that repeated three entries already
       * present elsewhere in the same column: 管理中心 (also a nav row),
       * 快捷键与帮助 (also the footer row) and 退出登录 (also the profile row's
       * icon). Nothing in the menu was unique, and the trigger sat 90px from
       * those nav rows, so the only thing it added was a second path to them.
       *
       * It is now a static card. The workspace name and the reader's own
       * identity are context — they belong on screen, not behind a click — and
       * every action has exactly one home: 管理中心 in the 团队 group, help and
       * sign-out in the footer strip.
       */}
      <div className="workspace-anchor">
        <div className="workspace">
          <div className="workspace-avatar">M</div>
          <span className="workspace-copy"><b>Marvelous 团队</b><small>{props.memberCount ? props.memberCount + ' 位成员 · 私有部署' : '私有部署 · 单工作区'}</small></span>
        </div>
      </div>

      <div className="sidebar-actions">
        <div className="action-row sketch-frame">
          <ArtIcon name="search" fallback={<Search size={16} />} />
          <input
            ref={searchRef}
            aria-label="搜索文档"
            placeholder="搜索文档"
            value={props.query}
            onChange={(event) => props.onSearch(event.target.value)}
            onCompositionStart={() => searchIme.current.start()}
            onCompositionEnd={() => searchIme.current.end()}
            onKeyDown={(event) => {
              /*
               * Enter is the only key here that navigates. Everything else belongs
               * to the field, and the tree below narrows as the writer types — a
               * live search that also swapped the main column out was what used to
               * unmount the editor on the first character.
               *
               * The IME guard comes first: a Chinese writer confirming a candidate
               * with Enter must not be sent to the results page. Escape is treated
               * the same way, because it cancels the candidate window.
               */
              if (searchIme.current.blocked(event.nativeEvent)) return
              if (event.key === 'Enter') { event.preventDefault(); props.onSearchSubmit(); return }
              if (event.key === 'Escape') {
                event.preventDefault()
                props.onSearchCancel()
                searchRef.current?.focus({ preventScroll: true })
              }
            }}
          />
          <kbd>{modifierKey} K</kbd>
        </div>
        {/*
         * The second step, made explicit.
         *
         * Typing narrows the tree in place; it does not navigate. The results page
         * — which searches the body text too and is a screen of its own — needs an
         * affordance of its own, and its label has to say that it goes somewhere.
         * It appears only while there is something to search for.
         */}
        {showPageEntry && <button
          type="button"
          className={'search-page-entry' + (props.searchPageOpen ? ' is-current' : '')}
          aria-label={'在结果页查看“' + props.query.trim() + '”的全部匹配'}
          onClick={props.onSearchSubmit}
        >
          <ArtIcon name="search" fallback={<Search size={14} />} />
          <span>{props.searchPageOpen ? '正在结果页查看' : '查看全部结果'}</span>
          <small>Enter</small>
        </button>}
      </div>

      {/*
       * Grouped, not one flat list. Five peer rows made every view look equally
       * important and equally distant: "where do I go to read something" and "where
       * do I clean up" were adjacent, and adding a sixth view meant adding a sixth
       * peer. The groups answer the question the reader is actually asking, and a
       * seventh view now has an obvious home.
       */}
      <div className="nav-label">工作区</div>
      <nav className="nav-list" aria-label="工作区导航">
        <button type="button" className="nav-row" aria-current={homeView === 'home' && !activeId && !selectedFolderId ? 'page' : undefined} onClick={props.onHome}><ArtIcon name="home" fallback={<Home size={16} />} />首页</button>
        <button type="button" className="nav-row" aria-current={homeView === 'recent' ? 'page' : undefined} onClick={props.onRecent}><ArtIcon name="recent" fallback={<Clock3 size={16} />} />最近</button>
        <button type="button" className="nav-row" aria-current={homeView === 'favorites' ? 'page' : undefined} onClick={props.onFavorites}><ArtIcon name="favorite-star" fallback={<Star size={16} />} />收藏 {favoriteSet.size > 0 && <span className="nav-count">{favoriteSet.size}</span>}</button>
        <button type="button" className="nav-row ai-nav-entry" onClick={props.onAssistant}>
          <ArtIcon name="idea-bulb" fallback={<Sparkles size={16} />} />
          <span>AI 助手</span>
        </button>
      </nav>

      {/*
       * Three destinations with three different jobs, so each row keeps its own
       * label and its own handler:
       *   模板库  starts something new from a shared structure
       *   管理中心  administers the workspace (members, updates)
       *   回收站  recovers or purges what was deleted
       * 管理中心 is the only admin entry point: it used to also appear in the
       * workspace popover, which is why opening that popover to reach it was
       * possible at all.
       */}
      <button type="button" className="nav-label nav-label-toggle" aria-expanded={teamExpanded} onClick={() => setTeamExpanded((open) => !open)}>
        {teamExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
        <span>团队</span>
      </button>
      {teamExpanded && <nav className="nav-list" aria-label="团队">
        <button type="button" className="nav-row creation-library-entry" onClick={props.onOpenTemplates}><ArtIcon name="notebook" fallback={<BookOpen size={16} />} />模板库</button>
        {user.role === 'admin' && <button type="button" className="nav-row" onClick={props.onAdmin}><ArtIcon name="shield" fallback={<ShieldCheck size={16} />} />管理中心</button>}
        <button type="button" className="nav-row" aria-current={homeView === 'trash' ? 'page' : undefined} onClick={props.onTrash}><ArtIcon name="trash" fallback={<Trash2 size={16} />} />回收站</button>
      </nav>}

      <div className="tree-heading">
        <button type="button" className="tree-heading-toggle" aria-expanded={props.treeExpanded} onClick={props.onToggleTree}>
          {props.treeExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<span>文档</span>
        </button>
        <button
          type="button"
          className={'tree-select-toggle' + (props.checkedIds ? ' is-active' : '')}
          aria-pressed={Boolean(props.checkedIds)}
          aria-label={props.checkedIds ? '退出多选' : '多选文档'}
          title={props.checkedIds ? '退出多选 (Esc)' : '批量选择文档（也支持 Ctrl/⌘ 或 Shift 点击）'}
          onClick={() => props.checkedIds ? props.onExitSelection() : props.onEnterSelection()}
        ><ArtIcon name="selection" size="sm" fallback={<CheckSquare size={15} />} /></button>
        <div className="new-menu-anchor creation-split" role="group" aria-label="新建文档及更多方式" onMouseEnter={openNewMenuOnHover} onMouseLeave={closeNewMenuSoon}>
          <button type="button" className="new-doc-btn creation-primary" aria-label="新建空白文档" title="新建空白文档" onClick={() => { props.onNewMenu(false); props.onCreateDocument() }}><ArtIcon name="new-document" fallback={<Plus size={14} />} /><span>新建</span></button>
          <button ref={creationMoreRef} type="button" className="creation-more" aria-label="更多新建方式" title="更多新建方式" aria-haspopup="menu" aria-expanded={props.newMenuOpen} onClick={() => { setNewMenuFocusOnOpen(true); props.onNewMenu(!props.newMenuOpen) }}><ChevronDown size={13} /></button>
          <TemplateMenu
            open={props.newMenuOpen}
            focusOnOpen={newMenuFocusOnOpen}
            onImport={props.onImport}
            onNewFolder={props.onCreateFolder}
            onMouseEnter={openNewMenuOnHover}
            onMouseLeave={closeNewMenuSoon}
            onClose={() => {
              props.onNewMenu(false)
              if (newMenuFocusOnOpen) creationMoreRef.current?.focus({ preventScroll: true })
            }}
          />
        </div>
      </div>

      {props.treeExpanded && <div className="doc-tree-shell">
        {/* The "所有文档" root row is a sibling action, not a node of the tree,
            so it lives outside role="tree" — a tree may only contain treeitems
            and groups.

            It opens the flat list of every document, which is what its label
            promises. It used to call the same handler as the 首页 nav row, so
            the sidebar carried two buttons for one destination: the dashboard.
            A reader who pressed "所有文档" and landed on a dashboard of three
            cards had been told the tree root was somewhere it was not. */}
        <button
          type="button"
          className={'root-folder' + (homeView === 'all' && !activeId ? ' is-selected' : '')}
          aria-current={homeView === 'all' && !activeId ? 'page' : undefined}
          onClick={props.onAllDocuments}
          // Dropping here moves the document out of any folder.
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('application/x-mdocs-doc')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
          }}
          onDrop={(event) => {
            event.preventDefault()
            const id = event.dataTransfer.getData('application/x-mdocs-doc') || event.dataTransfer.getData('text/plain')
            const dragged = props.allDocs.find((doc) => doc.id === id)
            if (dragged) props.onMoveInto(dragged, null)
          }}
        ><ArtIcon name="folder" fallback={<Folder size={15} />} /><span>所有文档</span><span className="root-folder-count">{props.allDocs.filter((doc) => doc.kind !== 'folder').length || ''}</span></button>
        <div
        className="doc-tree"
        ref={treeRef}
        role="tree"
        aria-label="文档树"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          const active = document.activeElement
          const id = active?.getAttribute('data-doc-id')
          if (!id) return
          event.preventDefault()
          moveFocus(id, event.key === 'ArrowDown' ? 1 : -1)
        }}
      >
        {tree.map((node, rowIndex) => <TreeItem
          key={node.doc.id}
          node={node}
          depth={0}
          index={rowIndex}
          activeId={activeId}
          selectedFolderId={selectedFolderId}
          expandedFolders={expandedFolders}
          favoriteIds={favoriteSet}
          onToggle={props.onToggleFolder}
          onSelectFolder={props.onSelectFolder}
          onSelectDocument={props.onSelectDocument}
          onAction={props.onDocumentAction}
          checkedIds={props.checkedIds}
          onToggleChecked={props.onToggleChecked}
          onRowSelect={handleRowSelect}
          onStartSelection={(doc) => { lastSelectionAnchorRef.current = doc.id; props.onEnterSelection(doc) }}
          focusId={focusId}
          onFocusRow={setFocusId}
          onDropInto={props.onMoveInto}
          allDocs={props.allDocs}
        />)}
        {tree.length === 0 && <div className="empty-tree">{props.emptyMessage}</div>}
        </div>
      </div>}
    </div>

    {props.checkedIds && <div className="batch-bar" role="toolbar" aria-label="批量操作">
      <div className="batch-bar-head">
        <label className="batch-select-all">
          <input
            type="checkbox"
            className="batch-select-all-check"
            checked={allVisibleSelected}
            onChange={toggleSelectAll}
            disabled={props.batchBusy || visibleTreeDocs.length === 0}
          />
          <span>{allVisibleSelected ? '取消全选' : '全选'}</span>
        </label>
        <span className="batch-count">已选 {props.checkedIds.size} 项</span>
        <IconButton size="sm" label="退出多选" className="batch-close" onClick={props.onExitSelection} disabled={props.batchBusy}>
          <X size={14} />
        </IconButton>
      </div>
      <div className="batch-bar-actions">
        <Button size="sm" className="batch-action" onClick={props.onBatchFavorite} disabled={props.checkedIds.size === 0 || props.batchBusy}>
          <Star size={13} /><span>收藏</span>
        </Button>
        <Button size="sm" variant="danger" className="batch-action danger" onClick={props.onBatchDelete} disabled={props.checkedIds.size === 0 || props.batchBusy}>
          <Trash2 size={13} /><span>{props.batchBusy ? '处理中…' : '移到回收站'}</span>
        </Button>
      </div>
    </div>}

    <div className="sidebar-bottom">
      <button type="button" className="help-row" onClick={props.onHelp}><ArtIcon name="help" fallback={<span className="help-dot">?</span>} /><span>帮助与快捷键</span></button>
      <div className="profile-row">
        <div className="avatar">{initial}</div>
        <div className="profile-copy"><b>{user.name || user.email.split('@')[0]}</b><small>{user.email}</small></div>
        {/*
         * 设置 is the single entry point for appearance and account/workspace
         * preferences: one plain button in the profile row's tab order, so Enter
         * and Space work without a custom key handler.
         */}
        <button
          type="button"
          className="icon-btn"
          aria-label="设置"
          title="设置"
          onClick={props.onSettings}
        ><ArtIcon name="settings-sliders" fallback={<Settings2 size={16} />} /></button>
        <button type="button" className="icon-btn" aria-label="退出登录" title="退出登录" onClick={props.onLogout}><ArtIcon name="logout" fallback={<LogOut size={16} />} /></button>
      </div>
    </div>
  </aside>
}
