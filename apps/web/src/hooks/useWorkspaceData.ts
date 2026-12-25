import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/endpoints'
import { FAVORITES_SCOPE } from '../lib/app-types'
import { readDocumentId } from '../lib/url'
import type { HomeView, UpdateInfo } from '../lib/app-types'
import type {
  Comment, Doc, SearchHit, SearchScope, Template, User,
  WorkspaceMember, WorkspaceStats,
} from '../lib/types'

type WorkspaceQuery = {
  commandOpen: boolean
  homeView: HomeView
  query: string
  searchScope: SearchScope
  workspaceView: 'documents' | 'admin'
}

type WorkspaceDataOptions = {
  token: string
  query: WorkspaceQuery
  /** Called when the session turns out to be invalid. */
  onSessionExpired: () => void
  notify: (message: string) => void
  leaveAdmin: () => void
}

/**
 * Reads the locally cached favourite ids.
 *
 * The cache only exists to paint the stars on the very first frame, before
 * `/documents/favorites` answers. It is written by this file and by nothing
 * else, so its only possible damage is a hand-edited or half-written value —
 * and an exception here runs before the component tree exists, which takes the
 * whole app down instead of losing a few stars.
 */
function readStoredFavorites(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem('mdocs-favorites') || '[]')
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

/**
 * Data layer for the workspace shell.
 *
 * Owns everything that comes from the API — the document list, selection,
 * favourites, templates, stats, trash, search hits, and admin members — plus
 * the effects that keep them fresh. The shell keeps only presentation state
 * (which panel is open, what the user is typing), so a new screen can read
 * this data without re-implementing a loader.
 */
export function useWorkspaceData(options: WorkspaceDataOptions) {
  const { token, query } = options

  // Callbacks arrive as inline arrow functions, so they change identity on
  // every render. Holding them in refs keeps the effects below keyed on real
  // data (token, ids) instead of re-running — and re-selecting the first
  // document — on every keystroke elsewhere in the shell.
  const callbacks = useRef(options)
  callbacks.current = options
  const onSessionExpired = useCallback(() => callbacks.current.onSessionExpired(), [])
  const notify = useCallback((message: string) => callbacks.current.notify(message), [])
  const leaveAdmin = useCallback(() => callbacks.current.leaveAdmin(), [])

  const [user, setUser] = useState<User | null>(null)
  const [bootstrappedToken, setBootstrappedToken] = useState('')
  const [documents, setDocuments] = useState<Doc[]>([])
  const [active, setActive] = useState<Doc | null>(null)
  const [comments, setComments] = useState<Comment[]>([])
  const [favoriteIds, setFavoriteIds] = useState<string[]>(readStoredFavorites)
  const [templates, setTemplates] = useState<Template[]>([])
  const [stats, setStats] = useState<WorkspaceStats | null>(null)
  const [trashDocuments, setTrashDocuments] = useState<Doc[]>([])
  /** The fifty documents this account opened most recently, newest first. */
  const [recentDocuments, setRecentDocuments] = useState<Doc[]>([])
  /** Days the server keeps a trashed row; null until the bin has been opened. */
  const [trashRetentionDays, setTrashRetentionDays] = useState<number | null>(null)
  const [searchResults, setSearchResults] = useState<SearchHit[]>([])
  const [searchLoading, setSearchLoading] = useState(false)
  const [adminMembers, setAdminMembers] = useState<WorkspaceMember[]>([])
  const [adminMembersBusy, setAdminMembersBusy] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)

  // A ref mirror lets callbacks read the latest document without re-subscribing.
  const activeRef = useRef<Doc | null>(null)
  activeRef.current = active

  const favoriteSet = useMemo(() => new Set(favoriteIds), [favoriteIds])

  useEffect(() => {
    try {
      if (token) localStorage.setItem('mdocs-favorites', JSON.stringify(favoriteIds))
      else localStorage.removeItem('mdocs-favorites')
    } catch { /* Server favorites still work when local storage is unavailable. */ }
  }, [token, favoriteIds])

  const refreshRecent = useCallback(async (notifyOnError = false) => {
    if (!token) return
    try {
      const { documents: rows } = await api.recent(token)
      setRecentDocuments(rows || [])
    } catch (error) {
      if (notifyOnError) notify('最近访问加载失败：' + (error as Error).message)
    }
  }, [token, notify])

  const refreshStats = useCallback(async () => {
    if (!token) return
    try {
      const result = await api.stats(token)
      setStats(result.stats)
    } catch {
      setStats(null)
    }
  }, [token])

  const refreshDocuments = useCallback(async () => {
    if (!token) return
    try {
      const result = await api.documents(token)
      setDocuments(result.documents || [])
    } catch {
      /* keep the current list rather than blanking the tree on a blip */
    }
  }, [token])

  // Session bootstrap: identity, tree, and favourites in one round trip set.
  useEffect(() => {
    if (!token) {
      setBootstrappedToken('')
      setUser(null)
      setDocuments([])
      setActive(null)
      setComments([])
      setFavoriteIds([])
      setRecentDocuments([])
      setTrashDocuments([])
      setTrashRetentionDays(null)
      setSearchResults([])
      setAdminMembers([])
      setAdminMembersBusy(false)
      return
    }
    let live = true
    Promise.all([api.me(token), api.documents(token), api.favorites(token)])
      .then(([me, docs, favorites]) => {
        if (!live) return
        if (!me.user) { onSessionExpired(); return }
        setUser(me.user)
        setDocuments(docs.documents || [])
        setFavoriteIds((favorites.documents || []).map((doc) => doc.id))
        void api.recent(token).then(({ documents: rows }) => {
          if (live) setRecentDocuments(rows || [])
        }).catch(() => undefined)
        /*
         * The address bar wins over "whatever sorts first". A reload has to reopen
         * the document that was open, and a link a colleague was sent has to land
         * on the document it names - neither is possible if bootstrap always picks
         * the first entry in the tree.
         *
         * A `?doc=` that names nothing (deleted, or a document this user cannot
         * see) is not an error: the fallback is the old behaviour, and the shell
         * corrects the address on the next selection.
         */
        const requested = readDocumentId(window.location.search)
        const documents = docs.documents || []
        const requestedDocument = requested ? documents.find((entry) => entry.id === requested && entry.kind !== 'folder') : undefined
        const firstDocument = requestedDocument ?? documents.find((entry) => entry.kind !== 'folder')
        if (!activeRef.current && firstDocument) setActive(firstDocument)
        setBootstrappedToken(token)
      })
      // Only a 401/403 means the session is gone. Treating every rejection as
      // an expired session signed the user out on one dropped request and threw
      // away a still-valid token; anything else keeps the session and lets the
      // next refresh retry.
      .catch((error: Error & { status?: number }) => {
        if (!live) return
        if (error?.status === 401 || error?.status === 403) onSessionExpired()
        else notify('工作区加载失败：' + error.message)
      })
    return () => { live = false }
  }, [token, onSessionExpired, notify])

  useEffect(() => {
    if (!token) { setTemplates([]); return }
    let live = true
    api.templates(token)
      .then((result) => { if (live) setTemplates(result.templates || []) })
      .catch(() => { if (live) setTemplates([]) })
    return () => { live = false }
  }, [token])

  useEffect(() => {
    if (!token) { setStats(null); return }
    void refreshStats()
  }, [token, refreshStats])

  useEffect(() => {
    if (!token || query.workspaceView !== 'admin' || user?.role !== 'admin') return
    let live = true
    setAdminMembersBusy(true)
    api.members(token)
      .then(({ members }) => { if (live) setAdminMembers(members || []) })
      .catch((error) => { if (live) { leaveAdmin(); notify('管理权限验证失败：' + error.message) } })
      .finally(() => { if (live) setAdminMembersBusy(false) })
    return () => { live = false }
  }, [token, user?.role, query.workspaceView, leaveAdmin, notify])

  /*
   * "Recent" is the server's record of what this account opened, not a slice of the
   * tree by `updatedAt`. The two are different questions: a document somebody else
   * edited yesterday is not recent to me if I have never opened it, and the tree's
   * ordering already answers the other one.
   */
  useEffect(() => {
    if (!token || query.homeView !== 'recent') return
    void refreshRecent(true)
  }, [token, query.homeView, refreshRecent])
  useEffect(() => {
    if (!token || query.homeView !== 'trash') return
    let live = true
    api.trash(token)
      .then(({ documents: rows, retentionDays }) => {
        if (!live) return
        setTrashDocuments(rows || [])
        if (typeof retentionDays === 'number') setTrashRetentionDays(retentionDays)
      })
      .catch((error) => { if (live) notify('回收站加载失败：' + error.message) })
    return () => { live = false }
  }, [token, query.homeView, notify])

  // Debounced search: the palette and the search page share one request path.
  useEffect(() => {
    const trimmed = query.query === FAVORITES_SCOPE ? '' : query.query.trim()
    if (!token || (!query.commandOpen && query.homeView !== 'search') || trimmed.length < 1) {
      setSearchResults([])
      setSearchLoading(false)
      return
    }
    let live = true
    setSearchLoading(true)
    const timer = window.setTimeout(() => {
      api.search(token, trimmed, query.searchScope)
        .then(({ results }) => {
          if (live) setSearchResults(results || [])
        })
        .catch((error) => { if (live) { setSearchResults([]); notify('搜索失败，请重试：' + (error as Error).message) } })
        .finally(() => { if (live) setSearchLoading(false) })
    }, 180)
    return () => { live = false; window.clearTimeout(timer) }
  }, [token, query.commandOpen, query.homeView, query.query, query.searchScope, notify])

  useEffect(() => {
    if (!token || user?.role !== 'admin') { setUpdateInfo(null); return }
    let live = true
    api.updateCheck(token)
      .then((result) => {
        if (live && result.updateAvailable && result.latestVersion) {
          setUpdateInfo({ version: result.latestVersion, url: result.manifest?.releaseUrl, status: 'available' })
        }
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [token, user?.role])

  return {
    user, setUser,
    bootstrapped: bootstrappedToken === token,
    documents, setDocuments,
    active, setActive, activeRef,
    comments, setComments,
    favoriteSet, setFavorites: setFavoriteIds,
    templates,
    stats, refreshStats, refreshDocuments, refreshRecent,
    trashDocuments, setTrashDocuments,
    recentDocuments,
    trashRetentionDays, setTrashRetentionDays,
    searchResults, searchLoading,
    adminMembers, adminMembersBusy,
    updateInfo, setUpdateInfo,
  }
}
