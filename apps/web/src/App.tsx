import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { AlertCircle, X } from 'lucide-react'
import { api } from './lib/endpoints'
import { Dialog } from './components/ui/Dialog'
import { COLLAB_URL } from './lib/collab'
import { ancestorsOf, buildDocTree, filterDocTree } from './lib/tree'
import { useWorkspaceData } from './hooks/useWorkspaceData'
import { useSharing } from './hooks/useSharing'
import { useInvite } from './hooks/useInvite'
import { useDocumentExport } from './hooks/useDocumentExport'
import { useTheme } from './hooks/useTheme'
import { useAiAssistant } from './hooks/useAiAssistant'
import { useSettingsPreferences } from './hooks/useSettingsPreferences'
import type { AssistantPresentation, SettingsSection } from './lib/settings-preferences'
import { emptyContent } from './lib/types'
import { DocumentSaveQueue } from './lib/document-saves'
import { clearSavedDraft, isBlankDraft, readDraft, writeDraft } from './lib/local-drafts'
import { sanitizeWritingContent, type AiAssistantDocumentContent, type AiDocumentSave } from './lib/ai/writing-draft'
import { appendDocumentSourceLinks, appendWebSourceLinks, loadAiDocumentImageFile, loadDocumentImageReferenceFile, newAiId, type AiImage } from './lib/ai'
import { syncDocumentUrl } from './lib/url'
import { openTarget, viewForTarget } from './lib/open-target'
import { docText, wordCount } from './lib/format'
import type { LinkPrompt } from './lib/editor/link-editing'
import type { CollabStatus, HomeView, RightTab } from './lib/app-types'
import { FAVORITES_SCOPE } from './lib/app-types'
import type {
  Comment, CommentAnchorLocation, Doc, DocJson, SaveStatus, SearchScope, TreeAction, User, Version,
} from './lib/types'
import AdminWorkspace from './pages/AdminPage'
import CommandPalette from './pages/CommandPalette'
import DocumentList from './pages/DocumentListPage'
import HomeDashboard, { FolderOverview } from './pages/HomePage'
import LoginPage from './pages/LoginPage'
import BootScreen from './pages/BootScreen'
import SearchPage from './pages/SearchPage'
import SharedDocumentPage from './pages/SharedDocumentPage'
import ShellDialogs from './components/dialogs/ShellDialogs'
import ShareDialog from './components/dialogs/ShareDialog'
import InviteDialog from './components/dialogs/InviteDialog'
import MoveDialog from './components/dialogs/MoveDialog'
import TemplateLibrary from './components/dialogs/TemplateLibrary'
import DraftRecovery from './components/dialogs/DraftRecovery'
import DocumentEditor, { type DocumentEditorHandle } from './components/editor/DocumentEditor'
import { templateLabel } from './components/layout/TemplateMenu'
import { DocumentInfoPanel } from './components/layout/DocumentMenu'
import DocumentPanel from './components/panels/DocumentPanel'
import Sidebar from './components/layout/Sidebar'
import TopBar from './components/layout/TopBar'
import MobileTabBar from './components/layout/MobileTabBar'
import VersionPreview from './components/panels/VersionPreview'

import type { AssistantDocumentImage } from './components/ai/AiAssistantDialog'
const AiAssistantDialog = lazy(() => import('./components/ai/AiAssistantDialog'))
const SettingsPage = lazy(() => import('./pages/SettingsPage'))
const SharedAiChatPage = lazy(() => import('./pages/SharedAiChatPage'))
/**
 * The visual renderer is a component, and a hook may not import one, so the
 * shell owns the lazy import and injects it into the export hook. Module scope
 * keeps the function identity stable across renders.
 */
const loadVisualExport = () => import('./components/editor/document-visual-html')

/**
 * The name each dashboard-family view carries in the top bar.
 *
 * One table rather than a nested ternary at the call site: the label used to be
 * derived from "is a search showing", which made every other view claim to be
 * "所有文档" and left a new view with no way to name itself.
 */
const VIEW_TITLES: Record<HomeView, string> = {
  home: '首页',
  search: '搜索',
  all: '所有文档',
  recent: '最近访问',
  favorites: '收藏',
  trash: '回收站',
}

/**
 * Workspace shell: owns session, the document list, and which overlay is open.
 *
 * Rendering of individual surfaces lives in ./pages (route-level screens),
 * ./components/editor (the Tiptap surface) and ./components/dialogs, so this
 * file only wires them together. The data behind an overlay that is closed most
 * of the time — sharing, invites, export — lives in its own hook under ./hooks,
 * because none of it is needed to paint the shell.
 */
export function AppRoot() {
  // The AI snapshot route is a literal extension of the document share route,
  // so it must be checked first: /shared/ai/:token is not a document token.
  const sharedAiMatch = window.location.pathname.match(/^\/shared\/ai\/([A-Za-z0-9_-]+)$/)
  if (sharedAiMatch) return <Suspense fallback={null}>
    <SharedAiChatPage token={sharedAiMatch[1]!} />
  </Suspense>
  const sharedMatch = window.location.pathname.match(/^\/shared\/(.+)$/)
  if (sharedMatch) return <SharedDocumentPage token={sharedMatch[1]!} />
  return <App />
}

/** Alt text is derived from the writer's prompt, never from asset URLs or tokens. */
const ASSISTANT_IMAGE_ALT_LIMIT = 120

function assistantImageAlt(prompt: string): string {
  const cleaned = (prompt || '')
    // Markdown image targets, links and inline data never belong in alt text.
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/https?:\/\/\S+|data:[^\s]+/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ASSISTANT_IMAGE_ALT_LIMIT)
    .trim()
  return cleaned ? 'AI 插图：' + cleaned : 'AI 生成的插图'
}

/**
 * The one conversion from an assistant reply to document content.
 *
 * Both "insert at the caret" and "save as a new document" must answer the same
 * question — what blocks may enter a document — so the Markdown converter, the
 * sanitizer and the non-empty check live here once instead of diverging at the
 * two call sites. Markdown is converted server-side; already-structured content
 * is taken as-is and still sanitized. Callers keep their own staleness checks
 * around the await, because only they know which live target the result was for.
 */
async function assistantContentDoc(token: string, input: AiAssistantDocumentContent): Promise<DocJson> {
  const attributed = typeof input !== 'string' && 'content' in input ? input : undefined
  const source = typeof input === 'string' || 'schemaVersion' in input ? input : input.content
  let content: DocJson
  if (typeof source === 'string') {
    if (!source.trim()) throw new Error('这条回复没有可用内容。')
    try {
      content = (await api.convertMarkdown(token, source)).content
    } catch (error) {
      throw new Error('内容转换失败：' + (error as Error).message)
    }
  } else {
    content = source
  }
  if (attributed?.documentSources?.length) content = appendDocumentSourceLinks(content, attributed.documentSources, window.location.href)
  if (attributed?.webSources?.length) content = appendWebSourceLinks(content, attributed.webSources)
  const sanitized = sanitizeWritingContent(content)
  const blocks = sanitized.doc.content
  if (!Array.isArray(blocks) || blocks.length === 0) throw new Error('转换后的内容为空。')
  return sanitized
}

function App() {
  const [token, setToken] = useState(() => localStorage.getItem('mdocs-token') || '')
  const [workspaceView, setWorkspaceView] = useState<'documents' | 'admin'>('documents')
  const [loginError, setLoginError] = useState('')

  const [narrow, setNarrow] = useState(false)
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null)
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set())
  const [rightTab, setRightTab] = useState<RightTab>('comments')
  const [showRight, setShowRight] = useState(false)
  const [showInvite, setShowInvite] = useState(false)
  const [showShare, setShowShare] = useState(false)
  /** Multi-select over the document tree; null means selection mode is off. */
  const [checkedIds, setCheckedIds] = useState<Set<string> | null>(null)
  /** Set when a save hit 409, so the user can pick which version wins. */
  const [conflictDoc, setConflictDoc] = useState<Doc | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const invite = useInvite(token)
  /*
   * The palette is applied to <html> by this hook, not rendered by React, so it
   * is created before any early return (the login screen and the admin page are
   * separate trees and both should wear the chosen theme).
   */
  const { themeId, setTheme } = useTheme()
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window === 'undefined' ? true : window.innerWidth > 820)
  const [commentText, setCommentText] = useState('')
  const [commentAnchor, setCommentAnchor] = useState<Comment['anchor']>(null)
  const [commentParentId, setCommentParentId] = useState<string | null>(null)
  const [commentLocations, setCommentLocations] = useState<Record<string, CommentAnchorLocation>>({})
  const [commentSending, setCommentSending] = useState(false)
  const commentRequest = useRef(false)
  /** The thread whose card and text marker are lit up, if any. */
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
  const [collaborators, setCollaborators] = useState<Array<{ clientId: number; name: string; color: string }>>([])
  const [collabStatus, setCollabStatus] = useState<CollabStatus>('connecting')
  const [expanded, setExpanded] = useState(true)
  const [commandOpen, setCommandOpen] = useState(false)
  const [homeView, setHomeView] = useState<HomeView>('home')
  const [searchScope, setSearchScope] = useState<SearchScope>('all')
  const [commandIndex, setCommandIndex] = useState(0)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved')
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [templateLibraryOpen, setTemplateLibraryOpen] = useState(false)
  /**
   * 文档“更多" is a document-scoped menu, so its state lives with the document
   * rather than with the file list. Export used to have its own boolean here;
   * those targets are rows inside this menu now, so there is one flag instead of
   * two that could both be open at once.
   */
  const [documentMenuOpen, setDocumentMenuOpen] = useState(false)
  const [documentInfoOpen, setDocumentInfoOpen] = useState(false)
  const [moveDoc, setMoveDoc] = useState<Doc | null>(null)
  const [previewVersion, setPreviewVersion] = useState<Version | null>(null)
  const [previewCurrent, setPreviewCurrent] = useState<{ content?: DocJson; title?: string }>({})
  const [editorEpoch, setEditorEpoch] = useState(0)
  const editorHandle = useRef<DocumentEditorHandle | null>(null)
  const restoreTarget = useRef<string | null>(null)
  const saveQueue = useRef(new DocumentSaveQueue())
  const userRef = useRef<User | null>(null)
  const [renameDoc, setRenameDoc] = useState<Doc | null>(null)
  const [deleteDoc, setDeleteDoc] = useState<Doc | null>(null)
  const [purgeDoc, setPurgeDoc] = useState<Doc | null>(null)
  /** Confirmation for emptying the whole bin; null when the dialog is closed. */
  const [emptyTrashOpen, setEmptyTrashOpen] = useState(false)
  const [emptyTrashBusy, setEmptyTrashBusy] = useState(false)
  const [linkPrompt, setLinkPrompt] = useState<LinkPrompt | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  /**
   * The assistant conversation lives in `useAiAssistant`, not this boolean.
   * Closing the native dialog only hides the presentation; reopening it shows
   * the same messages, while a token/user change clears the hook.
   */
  const [assistantOpen, setAssistantOpen] = useState(false)
  /** One-shot request to reveal archived chats in the already-owned assistant. */
  const [assistantArchivedChatsRequest, setAssistantArchivedChatsRequest] = useState<number | null>(null)
  const assistantArchivedChatsRequestId = useRef(0)
  /** The settings section shown in the native dialog; null while it is closed. */
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null)
  /**
   * Where the assistant is presented for this opening. A requested dock stays
   * selected if the viewport narrows, while the component guards whether it can
   * render as a dock. The account's `assistantLayout` decides the next launch;
   * manual presentation changes affect only this open instance.
   */
  const [assistantPresentation, setAssistantPresentation] = useState<AssistantPresentation>('modal')
  /**
   * Text selected in the editor and handed to the assistant as a question
   * context. It is *never* submitted automatically — the writer still writes
   * and sends the prompt — and it belongs to one document, so navigating away
   * (and back) must not resurrect it.
   */
  const [pendingQuote, setPendingQuote] = useState<{ documentId: string; text: string } | null>(null)
  /**
   * One picture picked in the document, waiting for the assistant to stage it.
   * The source is an immutable snapshot owned by the document it came from; the
   * assistant consumes it at most once, and navigation/close/sign-out clear it.
   */
  const [pendingImage, setPendingImage] = useState<AssistantDocumentImage | null>(null)
  /** The browser read for that request; clearing aborts a still-running fetch. */
  const pendingImageRead = useRef<{ requestId: string; controller: AbortController } | null>(null)
  const clearPendingImage = useCallback(() => {
    pendingImageRead.current?.controller.abort()
    pendingImageRead.current = null
    setPendingImage(null)
  }, [])
  /**
   * Consume exactly the request the assistant accepted. A reply can settle after
   * a newer picture was picked, and clearing that newer entry would drop the
   * writer's next question.
   */
  const consumeDocumentImage = useCallback((requestId: string) => {
    if (pendingImageRead.current?.requestId === requestId) {
      pendingImageRead.current.controller.abort()
      pendingImageRead.current = null
    }
    setPendingImage((current) => current?.requestId === requestId ? null : current)
  }, [])
  /** True only where the docked layout can exist (matchMedia is the source). */
  const [wideDock, setWideDock] = useState(() => typeof window === 'undefined'
    ? false
    : window.matchMedia('(min-width: 960px)').matches)
  const pendingQuoteRef = useRef(pendingQuote)
  pendingQuoteRef.current = pendingQuote
  const tokenRef = useRef(token)
  tokenRef.current = token
  /** Identifies the assistant presentation session that a save began in. */
  const assistantSessionGeneration = useRef(0)
  /**
   * The presentation context a direct save started from, read after an await.
   *
   * A ref rather than the render's state: the check happens after the dialog
   * may already have been closed or navigated away from, and only "is it still
   * open, in the same folder" at that moment may be trusted.
   */
  const assistantSaveContext = useRef({ open: assistantOpen, folderId: selectedFolderId })
  assistantSaveContext.current = { open: assistantOpen, folderId: selectedFolderId }
  /** One direct save at a time, even if the dialog is closed and reopened. */
  const assistantSaveInFlight = useRef(false)
  const saveTimer = useRef<number | undefined>(undefined)
  const pendingSave = useRef<{ id: string; run: () => Promise<void> } | null>(null)
  const importInput = useRef<HTMLInputElement | null>(null)
  const commentDraft = useMemo(() => showRight && rightTab === 'comments' && !commentParentId
    && commentAnchor && typeof commentAnchor.from === 'number' && typeof commentAnchor.to === 'number'
    ? { from: commentAnchor.from, to: commentAnchor.to } : null, [showRight, rightTab, commentParentId, commentAnchor])


  const closeOverlays = useCallback(() => {
    setCommandOpen(false)
    setShowRight(false)
    setActiveCommentId(null)
    setShowShare(false)
    setShowInvite(false)
    setMoveDoc(null)
    setPreviewVersion(null)
    setNewMenuOpen(false)
    setTemplateLibraryOpen(false)
    setDocumentMenuOpen(false)
    setDocumentInfoOpen(false)
    assistantSessionGeneration.current += 1
    setAssistantOpen(false)
    setPendingQuote(null)
    clearPendingImage()
  }, [clearPendingImage])



  /** Preserve a draft before an unsaved edit can be interrupted. */
  const persist = useCallback((json: Record<string, unknown>, immediate = false) => {
    if (!token || !activeRef.current || restoreTarget.current === activeRef.current.id) return
    const source = activeRef.current
    const authorId = userRef.current?.id
    // Keep a copy before the debounce or network request can be interrupted.
    // A body with no words and no nodes is the placeholder the editor mounts
    // with, not an edit; copying it would offer a blank page as "unsaved work".
    const backedUp = authorId && !isBlankDraft(json) ? writeDraft(localStorage, source.id, authorId, json) : false
    // A new document must not cancel the previous document's pending save or
    // cause that body/title to be written into the newly active document.
    if (pendingSave.current && pendingSave.current.id !== source.id) {
      window.clearTimeout(saveTimer.current)
      const previous = pendingSave.current
      pendingSave.current = null
      void previous.run()
    }
    const flush = async () => {
      if (pendingSave.current?.run === flush) pendingSave.current = null
      const doc = activeRef.current?.id === source.id ? activeRef.current : source
      if (activeRef.current?.id === source.id) setSaveStatus('saving')
      try {
        const saved = await saveQueue.current.enqueue(doc.id, async (previous) => {
          const current = activeRef.current?.id === doc.id ? activeRef.current : doc
          const version = Math.max(current.version, previous?.version ?? 0)
          const result = await api.saveContent(token, doc.id, json, version)
          if (activeRef.current?.id === doc.id) activeRef.current = result.document
          return result.document
        })
        setActive((current) => current?.id === saved.id ? saved : current)
        setDocuments((items) => items.map((item) => item.id === saved.id ? saved : item))
        if (activeRef.current?.id === source.id) setSaveStatus('saved')
        // The server accepted this edit, so the local safety copy is stale.
        if (authorId) clearSavedDraft(localStorage, doc.id, authorId, json)
      } catch (error) {
        const failure = error as Error & { status?: number }
        if (activeRef.current?.id === source.id) setSaveStatus('error')
        // Keep the exact bytes either way: a reload must not be the price of a
        // failed save, and a conflict must not silently discard the local edit.
        if (failure.status === 409) {
          setConflictDoc(doc)
        } else {
          setNotice('保存失败，' + (backedUp ? '已保留本地副本：' : '浏览器无法保留草稿，请保持页面打开：') + failure.message)
        }
      }
    }
    window.clearTimeout(saveTimer.current)
    pendingSave.current = { id: source.id, run: flush }
    if (immediate) { void flush(); return }
    setSaveStatus('saving')
    saveTimer.current = window.setTimeout(() => { void flush() }, 700)
  }, [token])

  /**
   * Resolves a version conflict.
   *
   * `mine` re-reads the document for its current version and writes the local
   * copy over it; `theirs` drops the local edit and adopts the server copy.
   * Neither path needs a page reload, and the local draft stays on disk until the
   * user actually picks one.
   */
  const resolveConflict = useCallback(async (choice: 'mine' | 'theirs') => {
    const doc = conflictDoc
    if (!doc || !token) return
    const authorId = userRef.current?.id
    const draft = authorId ? readDraft(localStorage, doc.id, authorId)?.body : undefined
    setConflictDoc(null)
    try {
      const latest = await api.document(token, doc.id)
      if (choice === 'theirs') {
        setActive(latest.document)
        setEditorEpoch((epoch) => epoch + 1)
        setDocuments((items) => items.map((item) => item.id === latest.document.id ? latest.document : item))
        if (authorId && draft) clearSavedDraft(localStorage, doc.id, authorId, draft)
        setSaveStatus('saved')
        return
      }
      if (!draft) { setNotice('本地草稿已丢失，已载入服务器版本'); setActive(latest.document); setEditorEpoch((epoch) => epoch + 1); return }
      const saved = await api.saveContent(token, doc.id, draft, latest.document.version)
      setActive(saved.document)
      setEditorEpoch((epoch) => epoch + 1)
      setDocuments((items) => items.map((item) => item.id === saved.document.id ? saved.document : item))
      if (authorId) clearSavedDraft(localStorage, doc.id, authorId, draft)
      setSaveStatus('saved')
      setNotice('已用你的版本覆盖服务器内容')
    } catch (error) {
      setSaveStatus('error')
      setNotice('处理冲突失败：' + (error as Error).message)
    }
    // setActive/setDocuments are stable setState identities; conflictDoc and token
    // are the real inputs.
  }, [conflictDoc, token]) // eslint-disable-line react-hooks/exhaustive-deps
  const workspaceData = useWorkspaceData({
    token,
    query: { commandOpen, homeView, query, searchScope, workspaceView },
    onSessionExpired: () => { localStorage.removeItem('mdocs-token'); setToken('') },
    notify: setNotice,
    leaveAdmin: () => setWorkspaceView('documents'),
  })
  const {
    user, setUser,
    bootstrapped,
    documents, setDocuments,
    active, setActive, activeRef,
    comments, setComments,
    favoriteSet, setFavorites,
    templates,
    stats, refreshStats, refreshDocuments, refreshRecent,
    trashDocuments, setTrashDocuments,
    recentDocuments,
    trashRetentionDays,
    searchResults, searchLoading,
    adminMembers, adminMembersBusy,
    updateInfo, setUpdateInfo,
  } = workspaceData

  const { preferences, updatePreferences } = useSettingsPreferences(user?.id ?? null)

  /*
   * The assistant is mounted with the shell, not with its dialog, so closing
   * and reopening preserves the conversation. The hook resets itself when the
   * token or user changes, and aborts any in-flight upstream request on logout.
   */
  const aiAssistant = useAiAssistant({
    token,
    userId: user?.id ?? null,
    defaultMode: preferences.defaultMode,
    defaultModel: preferences.defaultModel,
  })

  /** A folder is not editable, so it can neither be quoted nor inserted into. */
  const activeDocument = active && active.kind !== 'folder' ? active : null
  const dockAvailable = wideDock
  const assistantDocked = assistantOpen && assistantPresentation === 'dock' && dockAvailable
  /** A quote only exists for the document it was taken from. */
  const documentQuote = pendingQuote && activeDocument && pendingQuote.documentId === activeDocument.id
    ? pendingQuote
    : null
  /** A pending picture is only ever handed to the assistant of its own document. */
  const documentImageRequest = pendingImage && activeDocument && pendingImage.documentId === activeDocument.id
    ? pendingImage
    : null

  /*
   * These two sit below `useWorkspaceData`, not above it, because they write its
   * setters. Above it they could only type-check with an empty dependency array —
   * which is true of stable setters and is therefore exactly the case a lint rule
   * cannot distinguish from a stale closure. Declaring them here lets the arrays
   * be honest.
   */
  /*
   * The one navigation used by every entry point.
   *
   * Sidebar tree, breadcrumb, home cards, favourites, recent, trash, search
   * results, the command palette and the folder page all call this, so "a folder
   * opens its own page, a document opens the editor" is answered in one place
   * instead of nine. The rule itself is pure and lives in lib/open-target.ts; this
   * callback is only the state write it implies.
   *
   * The bug this replaces: three call sites set `active` and then overwrote
   * `selectedFolderId` with `doc.parentId`, which for a folder is the folder
   * *above* it. Opening a folder from search therefore selected its parent — or,
   * at the root, cleared the selection and dropped the reader on the dashboard.
   *
   * A trashed row is the one target the editor cannot open: the server excludes
   * deleted rows from the live tree, so mounting the editor on one produced a 404
   * toast after a flash of an empty page. It says so instead.
   */
  const openDocTarget = useCallback((doc: Doc) => {
    const target = openTarget(doc)
    if (target.kind === 'document' && target.trashed) {
      setNotice('“' + (doc.title || '未命名文档') + '”在回收站中，恢复后才能打开。')
      return
    }
    const next = viewForTarget(target)
    // One navigation, one transition: every entry point goes through here, so the
    // motion for "opened a folder" and "opened a document" is the same no matter
    // which list the reader used. No new animation system — this is the same
    // withViewTransition the sidebar already used, now applied once.
    setActive(next.active)
    setSelectedFolderId(next.selectedFolderId)
    setHomeView(next.homeView)
    // The right panel belongs to the document that was open; carrying it across a
    // switch would show another document's threads beside this one's text.
    setShowRight(false)
  }, [setActive, setSelectedFolderId, setHomeView, setShowRight])

  const closeAssistant = useCallback(() => {
    assistantSessionGeneration.current += 1
    setAssistantOpen(false)
    setAssistantArchivedChatsRequest(null)
    // Closing ends this ask; a quote or a document picture must not survive into
    // the next question.
    setPendingQuote(null)
    clearPendingImage()
  }, [clearPendingImage])

  const changeAssistantPresentation = useCallback((next: AssistantPresentation) => {
    // Manual changes affect the open assistant only. The dock shares the canvas
    // with the editor, so the side panel yields only when entering dock mode.
    if (next === 'dock') setShowRight(false)
    setAssistantPresentation(next)
  }, [])

  /**
   * One assistant launch, with the account's layout preference applied.
   *
   * `contextual` opens a full page from global entry points and prefers the dock
   * from an editor action. An explicit `dock` preference retains its old modal
   * fallback when there is no document or the viewport is too narrow.
   */
  const openAssistant = useCallback((origin: 'global' | 'editor') => {
    const preference = preferences.assistantLayout
    const next: AssistantPresentation = preference === 'page'
      || (preference === 'contextual' && origin === 'global')
      ? 'page'
      : (preference === 'dock' || (preference === 'contextual' && origin === 'editor'))
        ? dockAvailable ? 'dock' : 'modal'
        : 'modal'
    if (next === 'dock') setShowRight(false)
    setAssistantPresentation(next)
    assistantSessionGeneration.current += 1
    setAssistantOpen(true)
    void aiAssistant.refreshStatus()
  }, [aiAssistant, dockAvailable, preferences.assistantLayout])

  /** Global entry points (sidebar, mobile tab bar) follow the preference. */
  const openAssistantModal = useCallback(() => { openAssistant('global') }, [openAssistant])

  /**
   * Explicit “ask about this document” from the editor.
   *
   * The excerpt is staged, never sent: the writer still writes the prompt.
   * The presentation follows the layout preference; under `contextual` this
   * remains the one action that prefers the dock, because it starts from an
   * open document.
   */
  const askAssistantFromEditor = useCallback((excerpt?: string) => {
    const source = activeRef.current
    if (!source || source.kind === 'folder') return
    const text = (excerpt || '').trim().slice(0, 3600)
    setPendingQuote(text ? { documentId: source.id, text } : null)
    openAssistant('editor')
  }, [activeRef, openAssistant])

  /**
   * "Ask about this picture" from the document viewer.
   *
   * The document and the session are captured before the first await. Only one
   * read may be pending at a time: a second pick aborts the first and takes its
   * request id, so a slow response can never attach the wrong picture. The dock
   * opens immediately with an empty composer — the file is staged, not sent —
   * and chat is the only mode where a visual question makes sense.
   */
  const askAssistantAboutImage = useCallback((image: { src: string; alt: string }) => {
    const source = activeRef.current
    const tokenAtStart = tokenRef.current
    if (!source || source.kind === 'folder' || !tokenAtStart) return
    clearPendingImage()
    const requestId = newAiId()
    const controller = new AbortController()
    pendingImageRead.current = { requestId, controller }
    askAssistantFromEditor()
    aiAssistant.setMode('chat')
    void (async () => {
      try {
        const file = await loadDocumentImageReferenceFile(image.src, controller.signal)
        const current = pendingImageRead.current
        if (!current || current.requestId !== requestId || controller.signal.aborted) return
        if (tokenRef.current !== tokenAtStart || activeRef.current?.id !== source.id) return
        pendingImageRead.current = null
        setPendingImage({ documentId: source.id, requestId, file })
      } catch (error) {
        // An abort is the writer replacing or closing this ask, not a failure.
        if (controller.signal.aborted) return
        if (pendingImageRead.current?.requestId !== requestId) return
        pendingImageRead.current = null
        setNotice('读取文档图片失败：' + (error as Error).message)
      }
    })()
  }, [activeRef, aiAssistant, askAssistantFromEditor, clearPendingImage])

  /**
   * The reason a captured insertion target is stale, or null while it is still
   * the live one.
   *
   * Both assistant insertions capture the document/handle/token triple before
   * awaiting anything (a Markdown conversion, an image fetch) and re-check the
   * same triple afterwards: output must never land in a document, or an editor
   * instance, that the writer has since left.
   */
  const assistantInsertProblem = useCallback((documentId: string, handle: DocumentEditorHandle, tokenAtStart: string) => {
    if (tokenRef.current !== tokenAtStart) return '登录状态已变化，插入已取消。'
    if (activeRef.current?.id !== documentId) return '文档已切换，插入已取消。'
    /*
     * Compare the editor *instance*, not the handle object: the handle is
     * rebuilt on every render, so object identity would call a mere repaint a
     * reload. A missing live handle is genuinely stale.
     */
    if (editorHandle.current?.identity !== handle.identity) return '编辑器已重新加载，请重新插入。'
    return null
  }, [activeRef])

  /**
   * Inserts assistant-authored content at the editor's caret.
   *
   * Markdown replies are converted server-side first; content that is already
   * structured (`DocJson`) is taken as-is. Both go through the same
   * `assistantContentDoc` conversion, sanitizer and non-empty check that saving
   * a new document uses, so the two operations cannot diverge on what is
   * allowed into a document.
   *
   * There is deliberately no direct REST save — the editor's ordinary autosave
   * owns persistence.
   */
  const insertAssistantContent = useCallback(async (input: AiAssistantDocumentContent) => {
    const source = activeRef.current
    const handle = editorHandle.current
    const tokenAtStart = token
    if (!source || source.kind === 'folder' || !handle) throw new Error('请先打开一个文档再插入内容。')
    const documentId = source.id
    const initialProblem = assistantInsertProblem(documentId, handle, tokenAtStart)
    if (initialProblem) throw new Error(initialProblem)
    const sanitized = await assistantContentDoc(tokenAtStart, input)
    // The await can outlive navigation, a version restore (editor remount) or a
    // sign-out. Any of those invalidates the captured target.
    const problem = assistantInsertProblem(documentId, handle, tokenAtStart)
    if (problem) throw new Error(problem)
    if (!handle.insertAssistantContent(sanitized)) {
      throw new Error('无法插入到当前文档（可能正在恢复版本或协作尚未同步）。')
    }
  }, [token, activeRef, assistantInsertProblem])

  /**
   * Fetches a generated picture and inserts it at the editor's caret.
   *
   * The handle is entered synchronously, before the first await, because the
   * editor reserves the insertion position from the selection at that moment;
   * fetching first would let the writer's caret move out from under the image.
   * The loader re-checks the captured target on both sides of the Blob fetch,
   * and the target is checked once more after the editor's promise settles.
   * The bytes are handed over as a File — image encoding stays in one place.
   */
  const insertAssistantImage = useCallback(async (image: AiImage, prompt: string) => {
    const source = activeRef.current
    const handle = editorHandle.current
    const tokenAtStart = token
    if (!source || source.kind === 'folder' || !handle) throw new Error('请先打开一个文档再插入图片。')
    const documentId = source.id
    const initialProblem = assistantInsertProblem(documentId, handle, tokenAtStart)
    if (initialProblem) throw new Error(initialProblem)
    const assertTarget = () => {
      const problem = assistantInsertProblem(documentId, handle, tokenAtStart)
      if (problem) throw new Error(problem)
    }
    assertTarget()
    const inserted = handle.insertAssistantImage(async (signal) => {
      assertTarget()
      const file = await loadAiDocumentImageFile(tokenAtStart, image, signal)
      assertTarget()
      return file
    }, assistantImageAlt(prompt))
    await inserted
    assertTarget()
  }, [token, activeRef, assistantInsertProblem])

  /*
   * Sidebar search: narrowing, not navigating.
   *
   * Typing here sets the query and nothing else. The tree already filters itself
   * from `treeQuery`, so the results are visible while the document stays mounted;
   * `active`, `selectedFolderId` and `homeView` are untouched, which is what keeps
   * the caret, the selection and the scroll position of the open document alive.
   * Before this, the first character called `setActive(null)`, so the editor
   * unmounted mid-word and "search, then change my mind" was impossible.
   *
   * The results page is still one deliberate step away — Enter in the field or the
   * 查看全部结果 row — because it searches body text and is a screen of its own.
   */
  const handleSidebarSearch = useCallback((value: string) => {
    setQuery(value)
  }, [])

  const openSearchPage = useCallback(() => {
    // The page needs a needle; the sidebar row only renders when there is one, but
    // Enter can also arrive from a field that was just cleared by an IME.
    if (!query.trim()) return
    setHomeView('search')
    setActive(null)
    setSelectedFolderId(null)
    setShowRight(false)
    if (narrow) setSidebarOpen(false)
  }, [query, narrow, setActive, setSelectedFolderId, setHomeView, setShowRight, setSidebarOpen])

  const cancelSidebarSearch = useCallback(() => {
    setQuery('')
    // Leaving the results page is not the same as leaving the document: `active`
    // is only ever null here if the writer had already navigated to the page, and
    // the editor keeps its own instance either way.
    if (homeView === 'search') setHomeView('home')
  }, [homeView])

  userRef.current = user

  // Everything the share dialog shows is loaded on open, so the shell keeps
  // only the boolean that decides whether it renders.
  const sharing = useSharing({
    token,
    userId: user?.id ?? null,
    notify: setNotice,
  })

  const openShareDialog = useCallback(() => {
    if (!active || active.kind === 'folder') { setNotice('请先打开一个文档再设置共享权限'); return }
    setShowShare(true)
    void sharing.load(active)
  }, [active, sharing])

  const { pdfProgress, exportActive } = useDocumentExport({
    token,
    activeRef,
    notify: setNotice,
    closeMenu: () => setDocumentMenuOpen(false),
    loadVisualExport,
  })

  const clearToken = useCallback(() => {
    localStorage.removeItem('mdocs-token')
    setToken('')
    setUser(null)
    setActive(null)
    setDocuments([])
    setComments([])
    assistantSessionGeneration.current += 1
    setAssistantOpen(false)
    setWorkspaceView('documents')
  }, [setUser, setActive, setDocuments, setComments])

  const startUpdate = useCallback(async () => {
    // Every early return has to say why: a silent no-op is indistinguishable from
    // a broken button, which is exactly how this looked in production.
    if (!token) { setNotice('请先登录后再检查更新。'); return }
    if (!updateInfo) { setNotice('当前没有可用的更新信息，请稍后重试。'); return }
    if (updateInfo.status === 'running') { setNotice('更新正在进行中，请稍候…'); return }
    setUpdateInfo((current) => current ? { ...current, status: 'running' } : current)
    try {
      await api.startUpdate(token)
      setNotice('更新已开始，正在备份并重启服务…')
      let attempts = 0
      const poll = async () => {
        attempts += 1
        try {
          const result = await api.updateStatus(token)
          if (result.update.status === 'completed') {
            setUpdateInfo((current) => current ? { ...current, status: 'completed' } : current)
            setNotice('更新完成，正在重新加载…')
            window.setTimeout(() => window.location.reload(), 1800)
          } else if (result.update.status === 'failed') {
            setUpdateInfo((current) => current ? { ...current, status: 'failed' } : current)
            setNotice('更新失败：' + (result.update.error || '请查看服务器日志'))
          } else if (attempts < 90) window.setTimeout(poll, 2000)
        } catch {
          if (attempts < 90) window.setTimeout(poll, 2000)
        }
      }
      window.setTimeout(poll, 2000)
    } catch (error) {
      setUpdateInfo((current) => current ? { ...current, status: 'failed' } : current)
      setNotice('更新启动失败：' + (error as Error).message)
    }
  }, [token, updateInfo, setUpdateInfo])

  /*
   * Keep the address bar pointing at the open document.
   *
   * One effect rather than a `syncDocumentUrl` beside every `setActive`: there are
   * a dozen places that select a document (open, create, import, duplicate,
   * restore, delete-then-fall-back), and the one that was forgotten would be the
   * one that leaves the address pointing at a document the reader is no longer
   * looking at. Reading `active` covers every path by construction.
   *
   * The shared-document route is excluded: `/shared/<token>` addresses a public
   * view, and rewriting its query would break a link somebody pasted into a chat.
   */
  useEffect(() => {
    if (window.location.pathname.startsWith('/shared/')) return
    if (!token || !bootstrapped) return
    syncDocumentUrl(active?.kind === 'document' ? active.id : null)
  }, [active, bootstrapped, token])
  // Keyboard shortcuts, viewport tracking, document title, and the
  // unsaved-changes guard. These belong to the shell: they describe how the
  // workspace behaves, not what it contains.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A focused assistant surface may own Ctrl/Cmd+K for chat search.
      if (event.defaultPrevented) return
      // A writing dialog owns its input: while it is open, the document-level
      // chords must not edit, export or save the document behind it.
      if (document.querySelector('dialog.ai-writing-dialog[open]')) return
      // The settings dialog owns Escape and its own controls; the shell must not
      // also close overlays or export the document behind it.
      if (document.querySelector('dialog.app-settings-dialog[open]')) return
      const modifier = event.metaKey || event.ctrlKey
      /*
       * `Ctrl+K` means "link this text" while text is selected, and "open the palette"
       * otherwise. The palette claimed the chord outright, so a writer with a sentence
       * highlighted got a search box - the opposite of what every editor with this
       * shortcut does.
       *
       * The selection is read from the DOM rather than from the editor handle: the
       * shell does not own the editor's state, and asking it here would couple the
       * keyboard map to the editor's internals for one key.
       */
      const selection = window.getSelection()?.toString() ?? ''
      const inEditor = Boolean(document.activeElement?.closest('.tiptap-content'))
      if (modifier && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        const caretLink = window.getSelection()?.anchorNode?.parentElement?.closest('a[href]')
        if (inEditor && (selection.trim() || caretLink)) { window.dispatchEvent(new CustomEvent('mdoc-link-selection')); return }
        setCommandOpen(true)
        setCommandIndex(0)
      }
      else if (modifier && event.key.toLowerCase() === 's') { event.preventDefault(); window.dispatchEvent(new Event('mdoc-force-save')) }
      else if (modifier && event.shiftKey && event.key.toLowerCase() === 'e') { event.preventDefault(); void exportActive(preferences.exportFormat) }
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog.ai-dialog[open]')) closeOverlays()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [exportActive, closeOverlays, preferences.exportFormat])

  useEffect(() => {
    if (saveStatus === 'saved') return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [saveStatus])

  useEffect(() => {
    const media = window.matchMedia('(max-width: 820px)')
    const sync = () => { setNarrow(media.matches); if (media.matches) setSidebarOpen(false) }
    sync()
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])

  /*
   * The assistant dock needs room for the editor: below 1180px the dialog stays
   * a modal. Tracked here rather than in the dialog so the shell decides, and
   * so the same dialog element simply changes presentation instead of being
   * remounted (a remount would drop the unsent draft).
   */
  useEffect(() => {
    const media = window.matchMedia('(min-width: 960px)')
    const sync = () => setWideDock(media.matches)
    sync()
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])

  // Preload heavy lazy dialogs during idle time after sign-in so the first
  // click on AI 助手 or 设置 opens immediately without a chunk-fetch pause.
  useEffect(() => {
    if (!token) return
    const warm = () => {
      void import('./components/ai/AiAssistantDialog')
      void import('./pages/SettingsPage')
    }
    const idleWindow = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    if (idleWindow.requestIdleCallback) {
      const id = idleWindow.requestIdleCallback(warm, { timeout: 1500 })
      return () => idleWindow.cancelIdleCallback?.(id)
    }
    const timer = window.setTimeout(warm, 800)
    return () => window.clearTimeout(timer)
  }, [token])

  useEffect(() => {
    if (!token) return
    if (showRight && rightTab === 'workbench') void refreshRecent()
  }, [token, showRight, rightTab, active?.id, refreshRecent])

  useEffect(() => {
    document.title = active ? (active.title || '未命名文档') + ' · Marvelous Docs' : 'Marvelous Docs'
  }, [active?.title])

  // A session change must not carry the assistant's panel, its presentation
  // or a quote from the previous account into the next sign-in.
  useEffect(() => {
    if (!token) {
      assistantSessionGeneration.current += 1
      setAssistantOpen(false)
      // A settings overlay belongs to the account that opened it.
      setSettingsSection(null)
    }
    setPendingQuote(null)
    setAssistantPresentation('modal')
    clearPendingImage()
  }, [token, clearPendingImage])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4200)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    const syncDocument = (event: Event) => {
      const updated = (event as CustomEvent<Doc>).detail
      if (!updated) return
      setActive((current) => current?.id === updated.id ? updated : current)
      setDocuments((rows) => rows.map((row) => row.id === updated.id ? updated : row))
    }
    window.addEventListener('mdoc-updated', syncDocument)
    return () => window.removeEventListener('mdoc-updated', syncDocument)
  }, [])

  useEffect(() => {
    const openComments = () => { setRightTab('comments'); setShowRight(true) }
    window.addEventListener('mdoc-open-comments', openComments)
    return () => window.removeEventListener('mdoc-open-comments', openComments)
  }, [])

  /*
   * Pressing marked text opens the thread it belongs to.
   *
   * The editor only knows the comment id (it is a view decoration, not part of
   * the document), so the shell resolves it: switch to the comments tab, open
   * the panel, light up the card, and bring the quoted range into view. If the
   * thread has been deleted since the page loaded, the press is a no-op rather
   * than an empty panel.
   */
  useEffect(() => {
    const focusThread = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id
      if (!id) return
      const comment = comments.find((row) => row.id === id)
      if (!comment) return
      setRightTab('comments')
      setShowRight(true)
      setActiveCommentId(id)
      window.dispatchEvent(new CustomEvent('mdoc-focus-anchor', { detail: { id } }))
    }
    window.addEventListener('mdoc-focus-comment', focusThread)
    return () => window.removeEventListener('mdoc-focus-comment', focusThread)
  }, [comments])

  useEffect(() => {
    const showNotice = (event: Event) => setNotice((event as CustomEvent<string>).detail)
    window.addEventListener('mdoc-notice', showNotice)
    return () => window.removeEventListener('mdoc-notice', showNotice)
  }, [])

  useEffect(() => {
    if (!token || !active || active.kind === 'folder') return
    let live = true
    api.document(token, active.id, true)
      .then(({ document: document }) => { if (live) setActive(document) })
      .catch((error) => { if (live) setNotice(error.message) })
    api.comments(token, active.id)
      .then(({ comments: rows }) => { if (live) setComments(rows || []) }).catch(() => undefined)
    return () => { live = false }
  }, [token, active?.id])

  // Refresh the side panel when its tab is opened so collaboration saves made
  // while the panel was closed show up without a page reload.
  useEffect(() => {
    if (!token || !active) return
    let live = true
    if (rightTab === 'comments') {
      api.comments(token, active.id)
        .then(({ comments: rows }) => { if (live) setComments(rows || []) })
        .catch(() => undefined)
    }
    return () => { live = false }
  }, [token, active?.id, rightTab])

  useEffect(() => {
    setSaveStatus('saved')
    setCollabStatus(COLLAB_URL ? 'connecting' : 'disconnected')
    // A thread id belongs to one document; carrying the tint across a switch
    // would highlight whatever range happens to share that id in the next file.
    setActiveCommentId(null)
    setCommentAnchor(null)
    setCommentParentId(null)
    setCommentText('')
    setCommentLocations({})
    setComments([])
    // A picture belongs to the document it was picked from. Switching documents
    // (or leaving the editor) aborts a still-running read.
    clearPendingImage()
    // A quote names a range in one body. Switching documents invalidates it;
    // returning to the old document must not bring a stale quote back.
    setPendingQuote((quote) => (quote && quote.documentId === activeRef.current?.id ? quote : null))
  }, [active?.id, activeRef, clearPendingImage])

  async function login(email: string, password: string) {
    setLoginError('')
    setBusy(true)
    try {
      const result = await api.login(email, password)
      localStorage.setItem('mdocs-token', result.token)
      setToken(result.token)
      setUser(result.user)
    } catch (error) {
      setLoginError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function createDocument(kind: 'folder' | 'document' = 'document', templateId?: string) {
    if (!token) return
    setNewMenuOpen(false)
    try {
      const parentId = selectedFolderId || undefined
      const payload: Record<string, unknown> = { kind, parentId }
      if (kind === 'folder') payload.title = '新建文件夹'
      else if (templateId) { payload.templateId = templateId; payload.title = templateLabel(templateId, templates.find((template) => template.id === templateId)?.name) }
      else { payload.titleMode = 'auto'; payload.content = emptyContent }
      const { document: created } = await api.createDocument(token, payload)
      setDocuments((items) => [created, ...items])
      setShowRight(false)
      setQuery('')
      if (kind === 'folder') setExpandedFolders((folders) => new Set([...folders, created.id, ...(parentId ? [parentId] : [])]))
      // Creating is opening: the new folder shows its page and the new document
      // shows the editor, both through the same resolver every list uses.
      openDocTarget(created)
      if (narrow) setSidebarOpen(false)
      if (templateId) setNotice('已用模板创建“' + (created.title || '未命名文档') + '”')
      void refreshStats()
    } catch (error) {
      setNotice('创建失败：' + (error as Error).message)
    }
  }

  /**
   * 把 AI 助手的回复存成一篇新文档：文字经 `assistantContentDoc` 转换清洗，
   * 图片先上传再写成原生 image 节点，两者汇入同一次创建调用。
   *
   * 会话、文件夹和当前文档在点击那一刻捕获；创建后上下文已变则只入列表不打开。
   * 错误不 catch，抛回对话框让草稿留在原处供用户重试。
   */
  async function saveAssistantDocument(input: AiDocumentSave) {
    if (assistantSaveInFlight.current) throw new Error('正在保存，请稍候。')
    if (!token) throw new Error('请先登录后再保存。')
    const tokenAtStart = token
    const activeAtStart = activeRef.current
    const folderIdAtStart = selectedFolderId ?? activeAtStart?.parentId ?? null
    const documentIdAtStart = activeAtStart?.id ?? null
    const assistantGenerationAtStart = assistantSessionGeneration.current
    assistantSaveInFlight.current = true
    try {
      let title: string
      let content: DocJson
      if ('image' in input) {
        const controller = new AbortController()
        const file = await loadAiDocumentImageFile(tokenAtStart, input.image, controller.signal)
        // 上传前后各确认一次会话。
        if (tokenRef.current !== tokenAtStart) throw new Error('登录状态已变化，保存已取消。')
        const url = await api.uploadDocumentImage(tokenAtStart, file, controller.signal)
        if (tokenRef.current !== tokenAtStart) throw new Error('登录状态已变化，保存已取消。')
        const alt = assistantImageAlt(input.prompt)
        title = alt
        content = {
          schemaVersion: 1,
          doc: { type: 'doc', content: [{ type: 'image', attrs: { src: url, alt, title: alt } }] },
        }
      } else {
        title = input.title
        content = await assistantContentDoc(tokenAtStart, input.content)
        if (tokenRef.current !== tokenAtStart) throw new Error('登录状态已变化，保存已取消。')
      }
      // 文字和图片在这里汇成同一个创建调用。
      const { document: created } = await api.createDocument(tokenAtStart, {
        kind: 'document',
        title,
        titleMode: 'manual',
        parentId: folderIdAtStart || undefined,
        content,
      })
      // 创建已经发生，但会话如果换了，这个结果就不能再落到当前界面上。
      if (tokenRef.current !== tokenAtStart) return
      setDocuments((items) => [created, ...items])
      void refreshStats()
      const context = assistantSaveContext.current
      const currentActive = activeRef.current
      const currentFolderId = context.folderId ?? currentActive?.parentId ?? null
      const stillInContext = context.open
        && assistantSessionGeneration.current === assistantGenerationAtStart
        && currentFolderId === folderIdAtStart
        && (currentActive?.id ?? null) === documentIdAtStart
      if (!stillInContext) return
      setQuery('')
      // 保存即打开：关掉助手（同时清掉引用和待用文档图片），再走同一个解析器。
      closeAssistant()
      openDocTarget(created)
      if (narrow) setSidebarOpen(false)
    } finally {
      assistantSaveInFlight.current = false
    }
  }

  async function handleImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !token) return
    if (file.size > 2 * 1024 * 1024) { setNotice('Markdown 文件不能超过 2 MB'); return }
    try {
      const markdown = await file.text()
      const { document: imported } = await api.importMarkdown(token, markdown, selectedFolderId || null)
      setDocuments((items) => [imported, ...items])
      setQuery('')
      openDocTarget(imported)
      setNotice('已导入“' + (imported.title || file.name) + '”')
      void refreshStats()
    } catch (error) {
      setNotice('导入失败：' + (error as Error).message)
    }
  }

  async function updateDocument(doc: Doc, fields: { title?: string; parentId?: string | null }) {
    try {
      const result = await api.updateDocument(token, doc.id, { ...fields, expectedVersion: doc.version })
      setDocuments((rows) => rows.map((row) => row.id === doc.id ? result.document : row))
      setActive((current) => current?.id === doc.id ? result.document : current)
      setNotice('文档已更新')
    } catch (error) {
      setNotice('更新失败：' + (error as Error).message)
    }
  }

  async function duplicateDocument(doc: Doc) {
    if (doc.kind === 'folder') return
    try {
      const { document: copy } = await api.duplicate(token, doc.id, doc.parentId ?? null)
      setDocuments((rows) => [copy, ...rows])
      openDocTarget(copy)
      setNotice('已创建副本“' + (copy.title || '未命名文档') + '”')
      void refreshStats()
      await refreshDocuments()
    } catch (error) {
      setNotice('复制失败：' + (error as Error).message)
    }
  }

  async function handleDocumentAction(action: TreeAction, doc: Doc) {
    if (action === 'favorite') {
      const favorite = !favoriteSet.has(doc.id)
      try {
        await api.favorite(token, doc.id, favorite)
        setFavorites((current) => favorite ? Array.from(new Set([...current, doc.id])) : current.filter((id) => id !== doc.id))
      } catch (error) {
        setNotice('收藏失败：' + (error as Error).message)
      }
      return
    }
    if (action === 'rename') {
      setRenameDoc(doc)
      return
    }
    if (action === 'duplicate') {
      await duplicateDocument(doc)
      return
    }
    if (action === 'move') {
      setMoveDoc(doc)
      return
    }
    if (action === 'delete') {
      setDeleteDoc(doc)
    }
  }

  function toggleChecked(doc: Doc) {
    setCheckedIds((current) => {
      const next = new Set(current ?? [])
      if (next.has(doc.id)) next.delete(doc.id)
      else next.add(doc.id)
      return next
    })
  }

  async function batchDelete() {
    if (batchBusy || !checkedIds || checkedIds.size === 0) return
    const ids = [...checkedIds]
    setBatchBusy(true)
    const deletedIds = new Set<string>()
    let failed = 0
    // Sequential so a failure reports the exact document and the rest still go.
    for (const id of ids) {
      try {
        await api.remove(token, id)
        deletedIds.add(id)
      } catch {
        failed += 1
      }
    }
    setBatchBusy(false)
    setCheckedIds(null)
    if (deletedIds.size > 0) {
      if (active && (deletedIds.has(active.id) || ancestorsOf(active.id, documents).some((entry) => deletedIds.has(entry.id)))) {
        setActive(null)
      }
      if (selectedFolderId && (deletedIds.has(selectedFolderId) || ancestorsOf(selectedFolderId, documents).some((entry) => deletedIds.has(entry.id)))) {
        setSelectedFolderId(null)
      }
    }
    setNotice(failed
      ? `已移到回收站 ${ids.length - failed} 项，${failed} 项失败`
      : `已把 ${ids.length} 项移到回收站`)
    // The tree has to be re-read: the row that was just deleted is still in
    // `documents`, and this used to dispatch a 'mdoc-reload' event that no
    // component had ever listened for, so the deleted rows stayed visible.
    void refreshStats()
    void refreshRecent()
    await refreshDocuments()
  }

  async function batchFavorite() {
    if (batchBusy || !checkedIds || checkedIds.size === 0) return
    const ids = [...checkedIds]
    const confirmed = new Set<string>()
    setBatchBusy(true)
    try {
      for (const id of ids) {
        try {
          const result = await api.favorite(token, id, true)
          if (result.favorite) confirmed.add(id)
        } catch {
          // Keep processing the rest; this document has no confirmed result.
        }
      }
      if (confirmed.size > 0) {
        setFavorites((current) => Array.from(new Set([...current, ...confirmed])))
      }
      const unconfirmed = ids.length - confirmed.size
      if (unconfirmed > 0) {
        // Preserve selection changes made while waiting, including exiting
        // multi-select. A retry must not send the acknowledged rows again.
        setCheckedIds((current) => current && new Set([...current].filter((id) => !confirmed.has(id))))
      }
      setNotice(unconfirmed ? `${confirmed.size} 项已收藏，${unconfirmed} 项未确认` : `已收藏 ${confirmed.size} 项`)
    } finally {
      setBatchBusy(false)
    }
  }

  async function moveDocument(doc: Doc, parentId: string | null) {
    setMoveDoc(null)
    await updateDocument(doc, { parentId })
  }

  async function addComment() {
    if (!commentText.trim() || !active || commentRequest.current) return
    const documentId = active.id
    const body = commentText.trim()
    const anchor = commentAnchor && !commentParentId ? editorHandle.current?.commentDraftAnchor() : null
    if (commentAnchor && !commentParentId && !anchor) { setNotice('引用的内容已删除，请移除引用后再发送。'); return }
    commentRequest.current = true
    setCommentSending(true)
    try {
      const payload: Record<string, unknown> = { body }
      if (anchor) payload.anchor = anchor
      if (commentParentId) payload.parentId = commentParentId
      const result = await api.addComment(token, documentId, payload)
      if (activeRef.current?.id !== documentId) return
      setComments((rows) => [...rows, { ...result.comment, userName: user?.name || user?.email || '成员' }])
      setCommentText('')
      setCommentAnchor(null)
      setCommentParentId(null)
      setActiveCommentId(null)
    } catch (error) {
      setNotice('评论失败：' + (error as Error).message)
    } finally {
      commentRequest.current = false
      setCommentSending(false)
    }
  }

  async function updateCommentStatus(comment: Comment, status: 'open' | 'resolved') {
    if (!active) return
    const documentId = active.id
    try {
      await api.setCommentStatus(token, documentId, comment.id, status)
      if (activeRef.current?.id !== documentId) return
      setComments((rows) => rows.map((row) => row.id === comment.id ? { ...row, status } : row))
      setNotice(status === 'resolved' ? '评论已解决' : '评论已重新打开')
    } catch (error) {
      setNotice('评论更新失败：' + (error as Error).message)
    }
  }

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; status?: 'open' | 'resolved' }>).detail
      const comment = comments.find((row) => row.id === detail?.id)
      if (comment && detail?.status) void updateCommentStatus(comment, detail.status)
    }
    window.addEventListener('mdoc-comment-status', handler)
    return () => window.removeEventListener('mdoc-comment-status', handler)
  }, [comments, active])

  function openVersionPreview(version: Version) {
    try {
      const current = editorHandle.current?.snapshot()
      setPreviewCurrent({ content: current?.content || activeRef.current?.content, title: current?.title || activeRef.current?.title })
    } catch {
      setPreviewCurrent({ content: activeRef.current?.content, title: activeRef.current?.title })
    }
    setPreviewVersion(version)
  }

  async function restoreVersion(versionId: string) {
    const source = activeRef.current
    const handle = editorHandle.current
    if (!source || !handle || restoreTarget.current) return false
    restoreTarget.current = source.id
    handle.setLocked(true)
    try {
      await handle.flushTitle()
      if (pendingSave.current?.id === source.id) {
        window.clearTimeout(saveTimer.current)
        const pending = pendingSave.current
        pendingSave.current = null
        await pending.run()
      }
      await saveQueue.current.wait(source.id)
      const snapshot = handle.snapshot()
      if (snapshot.documentId !== source.id || activeRef.current?.id !== source.id) throw new Error('当前文档已切换，请重新选择历史版本。')
      let latest = (await api.document(token, source.id)).document
      if (!snapshot.stateVector) {
        // The REST editor has no room that the server can flush. Persist its
        // exact local body before restoring, so that it becomes the backup.
        try {
          latest = await saveQueue.current.enqueue(source.id, async () => (await api.saveContent(token, source.id, snapshot.content.doc, latest.version)).document)
        } catch (error) {
          if (userRef.current) writeDraft(localStorage, source.id, userRef.current.id, snapshot.content.doc)
          throw error
        }
      }
      if (activeRef.current?.id !== source.id) throw new Error('当前文档已切换，恢复已取消。')
      const { document: restored } = await api.restoreVersion(token, source.id, versionId, latest.version, snapshot.stateVector)
      if (activeRef.current?.id === source.id) {
        activeRef.current = restored
        setActive(restored)
        // Only an explicit replacement recreates the editor. Routine autosaves
        // keep the same instance, selection and undo stack.
        setEditorEpoch((epoch) => epoch + 1)
        setSaveStatus('saved')
        setCommentAnchor(null)
        setActiveCommentId(null)
      }
      setDocuments((rows) => rows.map((row) => row.id === restored.id ? restored : row))
      if (userRef.current) clearSavedDraft(localStorage, source.id, userRef.current.id, snapshot.content.doc)
      window.dispatchEvent(new CustomEvent('mdoc-updated', { detail: restored }))
      setNotice('已恢复此版本，恢复前的内容已保留在历史中')
      return true
    } catch (error) {
      const failure = error as Error & { code?: string }
      setNotice(failure.code === 'SYNC_PENDING' ? '最近的编辑尚未同步完成，请稍后重试恢复。' : '恢复失败：' + failure.message)
      return false
    } finally {
      restoreTarget.current = null
      handle.setLocked(false)
    }
  }

  /*
   * The breadcrumb path for whatever is open. A folder shows its own ancestors; a
   * document shows the folders above it. Computed here rather than in TopBar so
   * the bar stays a projection of shell state, like every other prop it takes.
   */
  const breadcrumbTrail = useMemo(() => {
    const anchorId = active?.id ?? selectedFolderId
    if (!anchorId) return []
    return ancestorsOf(anchorId, documents).map((entry) => ({ id: entry.id, title: entry.title }))
  }, [active?.id, selectedFolderId, documents])
  const treeQuery = query === FAVORITES_SCOPE ? '' : query.trim().toLowerCase()
  const tree = useMemo(() => buildDocTree(documents), [documents])
  const visibleTree = useMemo(() => filterDocTree(tree, treeQuery), [tree, treeQuery])
  const selectedFolder = documents.find((doc) => doc.id === selectedFolderId && doc.kind === 'folder') || null
  const folderChildren = documents.filter((doc) => (doc.parentId || null) === selectedFolderId)
  const showingSearch = homeView === 'search' && !!treeQuery && treeQuery.length > 0

  // A stored token with no user yet means the session is being restored, not
  // that there is no session. Returning the login form here made every reload
  // flash a password prompt before the workspace appeared.
  if (token && !user) return <BootScreen />
  if (!token || !user) return <LoginPage onLogin={login} onAccepted={({ token: acceptedToken, user: acceptedUser }) => { setToken(acceptedToken); setUser(acceptedUser) }} error={loginError} busy={busy} />
  if (workspaceView === 'admin' && user.role === 'admin') return <AdminWorkspace
    /*
     * The admin page runs its own calls (AI connection checks), so it needs the
     * same bearer the shell holds. Passing it down keeps every request on one
     * token; the page never reads localStorage itself.
     */
    token={token}
    user={user}
    members={adminMembers}
    membersBusy={adminMembersBusy}
    updateInfo={updateInfo}
    notice={notice}
    showInvite={showInvite}
    onBack={() => setWorkspaceView('documents')}
    onOpenInvite={() => { setShowInvite(true); invite.reset() }}
    /*
     * Run the update directly: the confirmation dialog lives in the document
     * shell below, but the admin page returns before that point, so queueing the
     * prompt there rendered nothing and the click looked dead. The admin page
     * already states "系统会在更新前自动备份数据库", which is what the dialog
     * repeated.
     */
    onStartUpdate={() => void startUpdate()}
    onLogout={clearToken}
    onCloseInvite={() => setShowInvite(false)}
    inviteProps={{ email: invite.email, setEmail: invite.setEmail, role: invite.role, setRole: invite.setRole, link: invite.link, error: invite.error, busy: invite.busy, copied: invite.copied, onSubmit: invite.onSubmit, onCopy: invite.onCopy }}
  />

  return <div className="app-shell">
    <a className="skip-link" href="#main-content">跳到主要内容</a>
    {sidebarOpen && <Sidebar
      user={user}
      tree={visibleTree}
      favoriteSet={favoriteSet}
      activeId={active?.id || null}
      selectedFolderId={selectedFolderId}
      expandedFolders={expandedFolders}
      homeView={homeView}
      emptyMessage={treeQuery ? '没有匹配的文档' : '暂无文档或文件夹'}
      query={query === FAVORITES_SCOPE ? '' : query}
      narrow={narrow}
      floating={narrow}
      newMenuOpen={newMenuOpen}
      treeExpanded={expanded}
      memberCount={stats?.members ?? null}
      onClose={() => setSidebarOpen(false)}
      onSearch={handleSidebarSearch}
      onSearchSubmit={openSearchPage}
      onSearchCancel={cancelSidebarSearch}
      searchPageOpen={showingSearch}
      onSettings={() => setSettingsSection('general')}
      onHome={() => { setHomeView('home'); setActive(null); setSelectedFolderId(null); setQuery(''); setShowRight(false); if (narrow) setSidebarOpen(false) }}
      onAssistant={openAssistantModal}
      onAllDocuments={() => { setHomeView('all'); setActive(null); setSelectedFolderId(null); setShowRight(false); if (narrow) setSidebarOpen(false) }}
      onAdmin={() => { setWorkspaceView('admin'); if (narrow) setSidebarOpen(false) }}
      onRecent={() => { setHomeView('recent'); setActive(null); setSelectedFolderId(null); setQuery(''); if (narrow) setSidebarOpen(false) }}
      onFavorites={() => { setHomeView('favorites'); setActive(null); setSelectedFolderId(null); setQuery(''); if (narrow) setSidebarOpen(false) }}
      onTrash={() => { setHomeView('trash'); setActive(null); setSelectedFolderId(null); setQuery(''); if (narrow) setSidebarOpen(false) }}
      onToggleTree={() => setExpanded((value) => !value)}
      onNewMenu={setNewMenuOpen}
      onCreateDocument={() => void createDocument('document')}
      onOpenTemplates={() => { setNewMenuOpen(false); setTemplateLibraryOpen(true); if (narrow) setSidebarOpen(false) }}
      onCreateFolder={() => void createDocument('folder')}
      onImport={() => importInput.current?.click()}
      onToggleFolder={(id) => setExpandedFolders((folders) => { const next = new Set(folders); if (next.has(id)) next.delete(id); else next.add(id); return next })}
      onSelectFolder={(folder) => { openDocTarget(folder); setQuery(''); if (narrow) setSidebarOpen(false) }}
      onSelectDocument={(doc) => { openDocTarget(doc); setQuery(''); if (narrow) setSidebarOpen(false) }}
      onDocumentAction={(action, doc) => void handleDocumentAction(action, doc)}
      checkedIds={checkedIds}
      onToggleChecked={toggleChecked}
      onSetCheckedIds={setCheckedIds}
      onEnterSelection={(initialDoc) => setCheckedIds(initialDoc ? new Set([initialDoc.id]) : new Set())}
      onExitSelection={() => setCheckedIds(null)}
      onBatchDelete={() => void batchDelete()}
      onBatchFavorite={() => void batchFavorite()}
      batchBusy={batchBusy}
      allDocs={documents}
      onMoveInto={(dragged, target) => void moveDocument(dragged, target ? target.id : null)}
      onHelp={() => setHelpOpen(true)}
      onLogout={clearToken}
    />}
    {narrow && sidebarOpen && <div className="sidebar-scrim" onClick={() => setSidebarOpen(false)} />}
    <main className="main-area" id="main-content" tabIndex={-1} onPointerDown={() => { if (narrow && sidebarOpen) setSidebarOpen(false) }}>
      <TopBar
        userInitial={(user.name || user.email)[0].toUpperCase()}
        /*
         * The title names the screen that is actually mounted. It used to fall
         * through to "所有文档" whenever no document or folder was open, so the
         * dashboard, favourites, recent and trash all announced themselves as a
         * document list — the same wrong label the sidebar root row carried, in
         * the other direction.
         */
        title={active?.title || selectedFolder?.title || VIEW_TITLES[homeView] || '所有文档'}
        showRoot={!narrow}
        trail={breadcrumbTrail}
        onOpenTrail={(id) => {
          const folder = documents.find((entry) => entry.id === id)
          if (folder) openDocTarget(folder)
        }}
        saveStatus={saveStatus}
        collabStatus={collabStatus}
        collaborators={collaborators}
        sidebarOpen={sidebarOpen}
        hasDocument={Boolean(active) && active?.kind !== 'folder'}
        favorite={Boolean(active && favoriteSet.has(active.id))}
        documentMenuOpen={documentMenuOpen}
        onDocumentMenu={setDocumentMenuOpen}
        onOpenSidebar={() => setSidebarOpen(true)}
        onFavorite={() => { if (active) void handleDocumentAction('favorite', active) }}
        onExport={(format) => void exportActive(format)}
        onHistory={() => { if (assistantDocked) closeAssistant(); setRightTab('history'); setShowRight(true) }}
        onComments={() => { if (assistantDocked) closeAssistant(); setRightTab('comments'); setShowRight(true) }}
        onShare={openShareDialog}
        onMove={() => { if (active) setMoveDoc(active) }}
        onInfo={() => setDocumentInfoOpen(true)}
        rightPanelOpen={showRight || assistantDocked}
        onToggleRightPanel={() => {
          if (assistantDocked) { closeAssistant(); return }
          if (showRight) { setShowRight(false); return }
          setRightTab('workbench')
          setShowRight(true)
        }}
      />
      {active && COLLAB_URL && collabStatus === 'disconnected' && <div className="collab-banner motion-sink" role="status"><AlertCircle size={14} />实时协作连接已断开，正在尝试重连，期间的修改会保存在本地。</div>}
      {active ? <div className="workspace-content">
        {/* No entry animation on the column itself.
            .workspace-content is the element named for the view transition, so
            the cross-fade already animates this exact region. Keying the column
            on the document id remounted it after that transition finished — the
            flag has been released by then — and its own motion-enter then faded
            the canvas in a second time. One region, one entrance. */}
        <section className="editor-column" key={active.id}>
          <DocumentEditor
            key={active.id + ':' + editorEpoch}
            ref={editorHandle}
            doc={active}
            token={token}
            persist={persist}
            user={user}
            saveStatus={saveStatus}
            onSaveStatus={setSaveStatus}
            onAwareness={setCollaborators}
            onCollabStatus={setCollabStatus}
            onSelection={(anchor) => { setCommentAnchor(anchor) }}
            onCommentLocations={setCommentLocations}
            onLink={(range) => setLinkPrompt(range)}
            comments={comments}
            activeCommentId={activeCommentId}
            /*
             * The composer quotes a range, so that range is shown in the text
             * while the draft exists — the writer sees what the comment will
             * point at before sending it. Only while the comments tab is
             * actually visible: selecting a word to bold must not paint a quote
             * outline that belongs to a panel nobody has opened.
             */
            commentDraft={commentDraft}
            /* Explicit editor action: stages the selection and prefers the dock. */
            onAskAssistant={askAssistantFromEditor}
            /* Ask about a picture picked in the document body. */
            onAskImage={askAssistantAboutImage}
            /*
             * The rewrite request the editor sends upstream. Only the shell
             * knows the session and the model the assistant is configured
             * with, so it is handed down whole; when the service is not
             * available the editor falls back to asking the writer instead.
             */
            rewriteSettings={aiAssistant.service.available ? { token, model: aiAssistant.chatModel ?? undefined, messageLimit: aiAssistant.service.limits.messageChars } : undefined}
          />
        </section>
        {active && <DocumentPanel
          doc={active}
          token={token}
          open={showRight}
          tab={rightTab}
          comments={comments}
          commentText={commentText}
          commentAnchor={commentAnchor}
          commentLocations={commentLocations}
          commentSending={commentSending}
          currentUserId={user.id}
          onEditComment={async (comment, body) => {
            const documentId = active.id
            const result = await api.editComment(token, documentId, comment.id, body)
            if (activeRef.current?.id === documentId) setComments((rows) => rows.map((row) => row.id === comment.id ? { ...row, ...result.comment } : row))
          }}
          onDeleteComment={async (comment) => {
            const documentId = active.id
            const result = await api.removeComment(token, documentId, comment.id)
            if (activeRef.current?.id === documentId) setComments((rows) => rows.map((row) => row.id === comment.id ? { ...row, ...result.comment } : row))
          }}
          replyTo={comments.find((comment) => comment.id === commentParentId) ?? null}
          onCancelReply={() => { setCommentParentId(null); setCommentAnchor(null) }}
          activeCommentId={activeCommentId}
          onActiveComment={setActiveCommentId}
          onTab={setRightTab}
          onClose={() => setShowRight(false)}
          onCommentText={setCommentText}
          onClearAnchor={() => setCommentAnchor(null)}
          onSubmitComment={() => void addComment()}
          onReply={(comment) => {
            // Replying points at the parent's words, so the parent's range is
            // quoted and the marker lights up while the reply is written.
            setCommentParentId(comment.id)
            setCommentAnchor(null)
            setActiveCommentId(comment.id)
          }}
          onCommentStatus={(comment, status) => void updateCommentStatus(comment, status)}
          onPreviewVersion={openVersionPreview}
          workbenchEnabled
          dockAvailable={dockAvailable}
          aiChatModel={aiAssistant.chatModel ?? aiAssistant.service.chatModel ?? undefined}
          recentDocs={recentDocuments}
          onOpenDoc={(doc) => openDocTarget(doc)}
          onOpenAssistantDock={() => {
            setShowRight(false)
            setAssistantPresentation(wideDock ? 'dock' : 'modal')
            aiAssistant.refreshStatus()
            setAssistantOpen(true)
          }}
          onOpenAssistantPage={() => {
            setShowRight(false)
            setAssistantPresentation('page')
            aiAssistant.refreshStatus()
            setAssistantOpen(true)
          }}
          onOpenDocumentInfo={() => setDocumentInfoOpen(true)}
          onOpenTemplates={() => setTemplateLibraryOpen(true)}
          onOpenSettings={() => setSettingsSection('models')}
          onOpenSearch={() => setCommandOpen(true)}
        />}
      </div> : selectedFolder ? <FolderOverview
        // Remounting per folder replays the entry animation, so opening another
        // folder reads as a navigation instead of a silent content swap.
        key={selectedFolder.id}
        folder={selectedFolder}
        items={folderChildren}
        onCreate={() => void createDocument('document')}
        onImport={() => importInput.current?.click()}
        onCreateFolder={() => void createDocument('folder')}
        // A folder page opens its own children the same way every other list does:
        // a subfolder opens that folder, a document opens the editor.
        onOpen={openDocTarget}
      /> : showingSearch ? <SearchPage
        query={query.trim()}
        scope={searchScope}
        onScope={setSearchScope}
        results={searchResults}
        loading={searchLoading}
        /*
         * The result the reader accepted is the only search state that navigates.
         * A folder hit used to fall through to `setSelectedFolderId(doc.parentId)`
         * and land on its parent; the resolver answers both kinds now.
         */
        onOpen={(doc) => { openDocTarget(doc); setQuery('') }}
      /> : homeView === 'all' ? <DocumentList
        key="all-documents"
        documents={documents}
        // The sidebar's filter box is the same field the search view reads, so
        // typing in it must narrow this list rather than be silently ignored.
        query={query === FAVORITES_SCOPE ? '' : query}
        favorites={favoriteSet}
        onCreate={() => void createDocument('document')}
        onOpen={openDocTarget}
      /> : <HomeDashboard
        // One component serves home, favorites and trash; the key makes each
        // view a fresh mount so its cards stagger in on arrival.
        key={homeView}
        documents={homeView === 'trash' ? trashDocuments : homeView === 'recent' ? recentDocuments : documents}
        favorites={favoriteSet}
        query={query === FAVORITES_SCOPE ? '' : query}
        trash={homeView === 'trash'}
        favoritesView={homeView === 'favorites'}
        recentView={homeView === 'recent'}
        stats={stats}
        // Home cards, favourites and recent all go through the same resolver; a
        // trashed row is refused there with a message instead of a 404.
        onOpen={openDocTarget}
        onCreate={() => void createDocument('document')}
        onImport={() => importInput.current?.click()}
        onCreateFolder={() => void createDocument('folder')}
        onRestore={async (doc) => {
          try {
            await api.restoreFromTrash(token, doc.id)
            setTrashDocuments((rows) => rows.filter((row) => row.id !== doc.id))
            setNotice('文档已恢复')
            void refreshStats()
            void refreshRecent()
            await refreshDocuments()
          } catch (error) {
            setNotice('恢复失败：' + (error as Error).message)
          }
        }}
        onPermanentDelete={async (doc) => { setPurgeDoc(doc) }}
        onEmptyTrash={() => setEmptyTrashOpen(true)}
        trashRetentionDays={trashRetentionDays ?? undefined}
      />}
      {commandOpen && <CommandPalette
        query={query}
        onQuery={(value) => { setQuery(value); setCommandIndex(0) }}
        scope={searchScope}
        onScope={(scope) => { setSearchScope(scope); setCommandIndex(0) }}
        index={commandIndex}
        onIndex={setCommandIndex}
        results={searchResults}
        loading={searchLoading}
        onClose={() => setCommandOpen(false)}
        onOpen={(doc) => { openDocTarget(doc); setQuery(''); setCommandOpen(false) }}
        onCreate={() => { setCommandOpen(false); void createDocument('document') }}
        onHome={() => { setActive(null); setSelectedFolderId(null); setHomeView('home'); setQuery(''); setCommandOpen(false) }}
      />}
      {/*
        Announcements need a live region that is present *before* the text
        changes: replacing the whole node (an old `key` on the message) means
        screen readers see a new element rather than an update, and most stay
        silent. The container is therefore always mounted and only its text
        swaps, while the visible toast is a child that animates in and out.
      */}
      <div className="notice-live" role="status" aria-live="polite" aria-atomic="true">
        {notice ? notice : ''}
        {pdfProgress !== null ? '正在生成 PDF' : ''}
      </div>
      {/*
        PDF rendering blocks the main thread for a moment on a long document, so
        it gets a scrim with a determinate bar rather than a silent pause: the
        user otherwise clicks export, sees nothing, and clicks again.
      */}
      {pdfProgress !== null && <div className="pdf-progress motion-fade" role="dialog" aria-modal="true" aria-label="正在生成 PDF">
        <div className="pdf-progress-card motion-sheet">
          <span className="pdf-progress-title">正在生成 PDF…</span>
          <span className="pdf-progress-track" aria-hidden="true"><i style={{ '--progress': pdfProgress } as React.CSSProperties} /></span>
          <span className="pdf-progress-hint">文档较长时需要几秒钟，请保持页面打开。</span>
        </div>
      </div>}
      {notice && <div className="notice-toast">
        {notice}
        <button aria-label="关闭提示" title="关闭提示" onClick={() => setNotice('')}><X size={13} /></button>
      </div>}
    </main>
    {!active && showRight && <DocumentPanel
      doc={null}
      token={token}
      open={showRight}
      tab="workbench"
      comments={[]}
      commentText=""
      commentAnchor={null}
      activeCommentId={null}
      onTab={setRightTab}
      onClose={() => setShowRight(false)}
      onCommentText={() => {}}
      onClearAnchor={() => {}}
      onSubmitComment={() => {}}
      onActiveComment={() => {}}
      onReply={() => {}}
      onCommentStatus={() => {}}
      onPreviewVersion={() => {}}
      workbenchEnabled
      shellStandalone
      dockAvailable={dockAvailable}
      aiChatModel={aiAssistant.chatModel ?? aiAssistant.service.chatModel ?? undefined}
      recentDocs={recentDocuments}
      onOpenDoc={(doc) => openDocTarget(doc)}
      onOpenAssistantDock={() => {
        setShowRight(false)
        setAssistantPresentation(wideDock ? 'dock' : 'modal')
        aiAssistant.refreshStatus()
        setAssistantOpen(true)
      }}
      onOpenAssistantPage={() => {
        setShowRight(false)
        setAssistantPresentation('page')
        aiAssistant.refreshStatus()
        setAssistantOpen(true)
      }}
      onOpenTemplates={() => setTemplateLibraryOpen(true)}
      onOpenSettings={() => setSettingsSection('models')}
      onOpenSearch={() => setCommandOpen(true)}
    />}
    {narrow && !sidebarOpen && workspaceView === 'documents' && <MobileTabBar
      active={!active && !selectedFolder && !showingSearch && !showRight
        ? (homeView === 'home' ? 'home' : homeView === 'all' ? 'all' : null)
        : null}
      onHome={() => {
        setHomeView('home'); setActive(null); setSelectedFolderId(null); setQuery(''); setShowRight(false)
        setSidebarOpen(false)
      }}
      onAll={() => {
        setHomeView('all'); setActive(null); setSelectedFolderId(null); setShowRight(false)
        setSidebarOpen(false)
      }}
      onCreate={() => { setSidebarOpen(false); void createDocument('document') }}
      onAssistant={() => { setSidebarOpen(false); openAssistantModal() }}
      onMore={() => setSidebarOpen(true)}
    />}
    {conflictDoc && <Dialog
      title="文档已在别处更新"
      description="另一个人或另一个标签页保存了更新的版本。选择要保留的内容，两个版本都不会因此丢失。"
      confirmLabel="保留我的版本"
      onConfirm={() => void resolveConflict('mine')}
      onClose={() => void resolveConflict('theirs')}
    >
      <p className="dialog-hint">你的改动已存为本地草稿。关闭此对话框（或按 Esc）等于选择服务器版本。</p>
    </Dialog>}
    {showShare && active && <ShareDialog
      title={active.title}
      members={sharing.members}
      permissions={sharing.permissions}
      restricted={sharing.restricted}
      busy={sharing.busy}
      loadError={sharing.loadError}
      shareLinks={sharing.shareLinks}
      shareLinkCopied={sharing.linkCopied}
      onCreateShareLink={(permission, expiresInDays) => void sharing.createLink(active, permission, expiresInDays)}
      onCopyShareLink={(link) => void sharing.copyLink(link)}
      onRetry={() => void sharing.load(active)}
      onRevokeShareLink={(linkId: string) => void sharing.revokeLink(active, linkId)}
      onRestrictedChange={(value) => void sharing.setRestriction(active, value)}
      onPermissionChange={(member, role) => void sharing.setPermission(active, member, role)}
      onClose={() => setShowShare(false)}
    />}
    {templateLibraryOpen && <TemplateLibrary templates={templates} onCreateTemplate={(templateId) => void createDocument('document', templateId)} onClose={() => setTemplateLibraryOpen(false)} />}
    {showInvite && <InviteDialog
      email={invite.email}
      setEmail={invite.setEmail}
      role={invite.role}
      setRole={invite.setRole}
      link={invite.link}
      error={invite.error}
      busy={invite.busy}
      copied={invite.copied}
      onSubmit={invite.onSubmit}
      onCopy={invite.onCopy}
      onClose={() => setShowInvite(false)}
    />}
    {moveDoc && <MoveDialog doc={moveDoc} documents={documents} busy={busy} onMove={(parentId) => void moveDocument(moveDoc, parentId)} onClose={() => setMoveDoc(null)} />}
    {/*
      文档信息 is a Dialog rather than a fourth side-panel tab: it describes the
      document instead of working on it, so it should not compete with 评论 and
      版本历史 for the panel's width, and it must be readable while the panel is
      showing something else. Every value comes from the `Doc` the shell already
      holds; the word count is the same measure as the editor footer, and a body
      that is not loaded says "正文未加载" rather than showing a zero.
    */}
    {documentInfoOpen && active && <Dialog
      title="文档信息"
      description="这个文档在服务器上的记录。"
      confirmLabel="知道了"
      cancelLabel="关闭"
      onConfirm={() => setDocumentInfoOpen(false)}
      onClose={() => setDocumentInfoOpen(false)}
    >
      <DocumentInfoPanel
        title={active.title}
        createdAt={active.createdAt}
        updatedAt={active.updatedAt}
        words={active.content ? wordCount(docText(active.content)) : undefined}
        version={active.version}
        docId={active.id}
        parentTitle={documents.find((row) => row.id === active.parentId)?.title ?? null}
      />
    </Dialog>}
    {previewVersion && active && <VersionPreview token={token} documentId={active.id} version={previewVersion} currentContent={previewCurrent.content} currentTitle={previewCurrent.title} onRestore={restoreVersion} onClose={() => setPreviewVersion(null)} />}
    <input ref={importInput} className="visually-hidden" type="file" accept=".md,.markdown,.txt" aria-label="导入 Markdown 文件" onChange={(event) => void handleImport(event)} />
    {active?.content && user && <DraftRecovery
      /*
       * Keyed on the document only. Keying on the version would remount the
       * dialog on every autosave, which resets its dismissal and makes a
       * decision the writer already made appear to be undone.
       */
      key={active.id}
      doc={active}
      token={token}
      userId={user.id}
      notify={setNotice}
      onRestore={async (body) => {
        // Handed to the editor, not to the API: the writer has to see the text
        // land, and the ordinary autosave has to be the thing that saves it.
        const handle = editorHandle.current
        if (!handle) throw new Error('文档还在加载，请稍后重试。')
        await handle.restoreBody(body)
      }}
      onRecovered={(recovered) => {
        /*
         * Only "save beside" lands here: the copy became its own document, so the
         * tree gains a row and the shell opens it. Recovery into the document
         * already open goes through the editor and needs no navigation.
         */
        setDocuments((items) => [recovered, ...items])
        setActive(recovered)
        setHomeView('home')
        setSelectedFolderId(recovered.parentId || null)
        void refreshStats()
      }}
    />}
    {assistantOpen && <Suspense fallback={null}>
      <AiAssistantDialog
        compactViewport={narrow}
        wideViewport={wideDock}
        assistant={aiAssistant}
        token={token}
        userName={user.name?.trim() || user.email.split('@')[0] || '你'}
        onSaveAssistantDocument={saveAssistantDocument}
        onClose={closeAssistant}
        /*
         * One element, one tree position: toggling dock/modal changes a prop,
         * never the mount, so the unsent draft and the queued quote survive.
         */
        docked={assistantDocked}
        presentation={assistantPresentation}
        dockAvailable={dockAvailable}
        onPresentationChange={changeAssistantPresentation}
        onOpenWorkbench={() => {
          closeAssistant()
          setRightTab('workbench')
          setShowRight(true)
        }}
        documentTitle={activeDocument ? activeDocument.title?.trim() || '未命名文档' : undefined}
        activeDocumentId={activeDocument?.id ?? null}
        documentQuote={documentQuote?.text}
        /*
         * Clearing closes over the quote object this render showed, so a
         * reply accepted after the writer quoted something else cannot clear
         * the newer quote.
         */
        onClearDocumentQuote={documentQuote ? () => {
          if (pendingQuoteRef.current === documentQuote) setPendingQuote(null)
        } : undefined}
        onInsertContent={activeDocument ? insertAssistantContent : undefined}
        onInsertImage={activeDocument ? insertAssistantImage : undefined}
        /* A picture picked in the document waits here until the composer takes it. */
        documentImage={documentImageRequest}
        onConsumeDocumentImage={consumeDocumentImage}
        defaultImageSize={preferences.defaultImageSize}
        showWaitingGame={preferences.waitingGame}
        onOpenPersonalization={() => setSettingsSection('personalization')}
        onOpenModelSettings={() => setSettingsSection('models')}
        archivedChatsRequest={assistantArchivedChatsRequest}
        onConsumeArchivedChatsRequest={(request) => {
          setAssistantArchivedChatsRequest((current) => current === request ? null : current)
        }}
      />
    </Suspense>}
    {settingsSection && <Suspense fallback={null}>
      <SettingsPage
        initialSection={settingsSection}
        narrow={narrow}
        user={user}
        token={token}
        themeId={themeId}
        onThemeChange={setTheme}
        preferences={preferences}
        onPreferencesChange={updatePreferences}
        service={aiAssistant.service}
        onRefreshService={() => void aiAssistant.refreshStatus()}
        onClose={() => setSettingsSection(null)}
        onOpenArchivedChats={() => {
          setSettingsSection(null)
          if (!assistantOpen) openAssistant('global')
          assistantArchivedChatsRequestId.current += 1
          setAssistantArchivedChatsRequest(assistantArchivedChatsRequestId.current)
        }}
        onOpenAdmin={() => {
          setSettingsSection(null)
          setWorkspaceView('admin')
          if (narrow) setSidebarOpen(false)
        }}
        onOpenHelp={() => { setSettingsSection(null); setHelpOpen(true) }}
        onLogout={() => { setSettingsSection(null); clearToken() }}
      />
    </Suspense>}
    <ShellDialogs
      renameDoc={renameDoc}
      deleteDoc={deleteDoc}
      purgeDoc={purgeDoc}
      emptyTrashCount={emptyTrashOpen ? trashDocuments.length : 0}
      emptyTrashBusy={emptyTrashBusy}
      helpOpen={helpOpen}
      linkPrompt={linkPrompt}
      onRename={(doc, title) => void updateDocument(doc, { title })}
      onCancelRename={() => setRenameDoc(null)}
      onConfirmDelete={async (doc) => {
        setDeleteDoc(null)
        try {
          await api.remove(token, doc.id)
          setDocuments((rows) => rows.filter((row) => row.id !== doc.id))
          if (active?.id === doc.id) setActive(null)
          setNotice('已移到回收站')
          void refreshStats()
        } catch (error) { setNotice('删除失败：' + (error as Error).message) }
      }}
      onCancelDelete={() => setDeleteDoc(null)}
      onConfirmPurge={async (doc) => {
        setPurgeDoc(null)
        try {
          await api.purge(token, doc.id)
          setTrashDocuments((rows) => rows.filter((row) => row.id !== doc.id))
          setNotice('文档已永久删除')
          void refreshStats()
        } catch (error) { setNotice('永久删除失败：' + (error as Error).message) }
      }}
      onCancelPurge={() => setPurgeDoc(null)}
      onConfirmEmptyTrash={async () => {
        setEmptyTrashBusy(true)
        try {
          const { removed } = await api.emptyTrash(token)
          setTrashDocuments([])
          setEmptyTrashOpen(false)
          setNotice(removed ? '已永久删除 ' + removed + ' 项' : '回收站已经是空的')
          void refreshStats()
        } catch (error) { setNotice('清空回收站失败：' + (error as Error).message) }
        finally { setEmptyTrashBusy(false) }
      }}
      onCancelEmptyTrash={() => setEmptyTrashOpen(false)}
      onCloseHelp={() => setHelpOpen(false)}
      onInsertLink={(range, nextHref, nextText) => window.dispatchEvent(new CustomEvent('mdoc-insert-link', { detail: { ...range, nextHref, nextText } }))}
      onCancelLink={() => { window.dispatchEvent(new CustomEvent('mdoc-cancel-link', { detail: linkPrompt })); setLinkPrompt(null) }}
    />
  </div>
}

export default App
