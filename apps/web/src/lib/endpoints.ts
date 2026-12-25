import { API, request } from './api'
import type {
  AiChat, AiChatImportTemporaryPayload, AiChatSavePayload, AiChatSummary, AiChatUpdatePayload, AiFileMetadata,
  AiImageGalleryPage, AiProject, AiProjectInput, AiProjectMember, AiProjectSource, AiProjectSourceInput,
  AiServiceStatus,
} from './ai'
import type { AiChatSearchHit, AiProviderInput, AiProviderKind, AiProviderSettings } from './ai/types'
import type { StarterSuggestion } from './ai/starter-suggestions'
import { MAX_DOCUMENT_IMAGE_BYTES } from './ai/limits'
import type {
  AiMemoryCommand,
  AiMemoryCommandOutcome,
  AiPersonalizationSettings,
  AiPersonalizationState,
  AiProjectMemoriesState,
  AiProjectSavedMemory,
  AiSavedMemory,
} from './ai/memory-command'
import type {
  Comment, Doc, DocJson, DocumentPermission, SearchHit, SearchScope, ShareLinkPermission, Template, User,
  HistoryPage, Version, WorkspaceMember, WorkspaceStats,
} from './types'

/**
 * Typed API client.
 *
 * Every endpoint the web app calls is declared here once, so paths, methods,
 * and response shapes have a single source of truth instead of being spelled
 * out inline at each call site (which is how a path typo becomes a 404 nobody
 * notices). Callers pass the bearer token; nothing is cached at this layer.
 */

type Token = string

type AiMemoryCommandInput = AiMemoryCommand & { temporary?: boolean; chatId?: string; projectId?: string }

const doc = (id: string) => '/documents/' + encodeURIComponent(id)
const aiProjectSourcesPath = (projectId: string) => '/ai/projects/' + encodeURIComponent(projectId) + '/sources'
const aiProjectSourcePath = (projectId: string, id: string) => aiProjectSourcesPath(projectId) + '/' + encodeURIComponent(id)
const aiProjectMembersPath = (projectId: string) => '/ai/projects/' + encodeURIComponent(projectId) + '/members'
const aiProjectMemberPath = (projectId: string, userId: string) => aiProjectMembersPath(projectId) + '/' + encodeURIComponent(userId)
const aiChatSharesPath = (chatId: string) => '/ai/chats/' + encodeURIComponent(chatId) + '/shares'
const aiChatSharePath = (chatId: string, shareId: string) => aiChatSharesPath(chatId) + '/' + encodeURIComponent(shareId)
const aiChatShareManagementPath = '/ai/chat-shares'

/**
 * The AI provider settings surface.
 *
 * The kind is part of the address, not a query string, so one save or reset
 * can never affect the other surface. These two paths belong here and nowhere
 * else: a screen that spelled `/system/ai-providers` inline would be the copy
 * that a path change misses.
 */
const aiProvidersPath = '/system/ai-providers'
const aiProviderPath = (kind: AiProviderKind) => aiProvidersPath + '/' + encodeURIComponent(kind)

export const api = {
  /* ---- session ---- */
  login: (email: string, password: string) =>
    request<{ token: string; user: User }>('/auth/login', '', { method: 'POST', body: JSON.stringify({ email, password }) }),
  acceptInvite: (inviteToken: string, password: string, name: string) =>
    request<{ token: string; user: User }>('/auth/accept-invite', '', { method: 'POST', body: JSON.stringify({ inviteToken, password, name }) }),
  me: (token: Token) => request<{ user: User }>('/me', token),

  /* ---- workspace ---- */
  stats: (token: Token) => request<{ stats: WorkspaceStats }>('/workspace/stats', token),
  members: (token: Token) => request<{ members: WorkspaceMember[] }>('/workspace/members', token),
  templates: (token: Token) => request<{ templates: Template[] }>('/templates', token),
  invite: (token: Token, email: string, role: 'member' | 'admin') =>
    request<{ invite: { token: string; email: string; role: string } }>('/invites', token, { method: 'POST', body: JSON.stringify({ email, role }) }),

  /* ---- documents: reads ---- */
  documents: (token: Token, signal?: AbortSignal) => request<{ documents: Doc[] }>('/documents', token, { signal }),
  trash: (token: Token) => request<{ documents: Doc[]; retentionDays?: number }>('/documents/trash', token),
  favorites: (token: Token) => request<{ documents: Doc[] }>('/documents/favorites', token),
  recent: (token: Token) => request<{ documents: Doc[] }>('/documents/recent', token),
  search: (token: Token, query: string, scope: SearchScope) =>
    request<{ results: SearchHit[] }>('/documents/search?q=' + encodeURIComponent(query) + '&scope=' + scope, token),
  documentVersion: (token: Token, id: string) => request<{ version: number; updatedAt: string }>('/documents/' + id + '/version', token),
  document: (token: Token, id: string, visit = false) => request<{ document: Doc }>(doc(id) + (visit ? '?visit=1' : ''), token),

  /* ---- documents: writes ---- */
  createDocument: (token: Token, payload: Record<string, unknown>) =>
    request<{ document: Doc }>('/documents', token, { method: 'POST', body: JSON.stringify(payload) }),
  /**
   * Uploads one image embedded in a document and returns the URL it is served
   * from.
   *
   * Same route, method and headers as the editor's own image upload; the size
   * ceiling is the shared browser constant, so a caller cannot accept bytes
   * this endpoint would then refuse.
   */
  uploadDocumentImage: async (token: Token, file: File, signal?: AbortSignal): Promise<string> => {
    if (file.size > MAX_DOCUMENT_IMAGE_BYTES) throw new Error('图片超过 20 MB，无法插入文档。')
    const body = await request<{ file: { url: string } }>('/uploads', token, {
      method: 'PUT',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': file.name,
      },
      body: file,
      signal,
    })
    return API + body.file.url
  },
  importMarkdown: (token: Token, markdown: string, parentId: string | null) =>
    request<{ document: Doc }>('/documents/import', token, { method: 'POST', body: JSON.stringify({ format: 'markdown', markdown, parentId }) }),
  updateDocument: (token: Token, id: string, fields: Record<string, unknown>) =>
    request<{ document: Doc }>(doc(id), token, { method: 'PUT', body: JSON.stringify(fields) }),
  saveContent: (token: Token, id: string, content: Record<string, unknown>, expectedVersion: number) =>
    request<{ document: Doc }>(doc(id), token, { method: 'PUT', body: JSON.stringify({ content: { schemaVersion: 1, doc: content }, expectedVersion }) }),
  duplicate: (token: Token, id: string, parentId: string | null) =>
    request<{ document: Doc }>(doc(id) + '/duplicate', token, { method: 'POST', body: JSON.stringify({ parentId }) }),
  favorite: (token: Token, id: string, favorite: boolean) =>
    request<{ favorite: boolean }>(doc(id) + '/favorite', token, { method: 'PUT', body: JSON.stringify({ favorite }) }),
  remove: (token: Token, id: string) => request<{ ok: true }>(doc(id), token, { method: 'DELETE' }),
  /** Empties the whole bin in one call; returns how many rows went. */
  emptyTrash: (token: Token) => request<{ ok: true; removed: number }>('/documents/trash', token, { method: 'DELETE' }),
  sweepTrash: (token: Token) =>
    request<{ ok: true; removed: number; retentionDays: number }>('/documents/trash/sweep', token, { method: 'POST' }),
  restoreFromTrash: (token: Token, id: string) => request<{ ok: true }>(doc(id) + '/restore', token, { method: 'POST' }),
  purge: (token: Token, id: string) => request<{ ok: true }>(doc(id) + '/permanent', token, { method: 'DELETE' }),

  /* ---- documents: export ---- */
  exportDocument: (token: Token, id: string, format: 'markdown' | 'html' | 'json') =>
    request<{ filename?: string; content: string }>(doc(id) + '/export?format=' + format, token),

  /* ---- comments ---- */
  comments: (token: Token, id: string) => request<{ comments: Comment[] }>(doc(id) + '/comments', token),
  addComment: (token: Token, id: string, payload: Record<string, unknown>) =>
    request<{ comment: Comment }>(doc(id) + '/comments', token, { method: 'POST', body: JSON.stringify(payload) }),
  setCommentStatus: (token: Token, id: string, commentId: string, status: 'open' | 'resolved') =>
    request<{ comment: Comment }>(doc(id) + '/comments/' + commentId, token, { method: 'PATCH', body: JSON.stringify({ status }) }),
  editComment: (token: Token, id: string, commentId: string, body: string) =>
    request<{ comment: Comment }>(doc(id) + '/comments/' + encodeURIComponent(commentId), token, { method: 'PATCH', body: JSON.stringify({ body }) }),
  removeComment: (token: Token, id: string, commentId: string) =>
    request<{ comment: Comment }>(doc(id) + '/comments/' + encodeURIComponent(commentId), token, { method: 'DELETE' }),

  /* ---- versions ---- */
  versions: (token: Token, id: string) => request<{ versions: Version[] }>(doc(id) + '/versions', token),
  version: (token: Token, id: string, versionId: string) => request<{ version: Version }>(doc(id) + '/versions/' + encodeURIComponent(versionId), token),
  history: (token: Token, id: string, cursor?: string | null, limit = 20) =>
    request<HistoryPage>(doc(id) + '/history?limit=' + limit + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), token),
  restoreVersion: (token: Token, id: string, versionId: string, expectedVersion: number, expectedStateVector?: string) =>
    request<{ document: Doc }>(doc(id) + '/versions/' + versionId + '/restore', token, { method: 'POST', body: JSON.stringify({ expectedVersion, expectedStateVector }) }),

  /* ---- sharing ---- */
  acl: (token: Token, id: string) => request<{ restricted: boolean; permissions: DocumentPermission[] }>(doc(id) + '/acl', token),
  setAcl: (token: Token, id: string, payload: Record<string, unknown>) =>
    request<{ ok: true }>(doc(id) + '/acl', token, { method: 'PUT', body: JSON.stringify(payload) }),
  shareLinks: (token: Token, id: string) =>
    request<{ shareLinks: ShareLink[] }>(doc(id) + '/share-link', token),
  createShareLink: (token: Token, id: string, permission: ShareLinkPermission, expiresInDays: number | null = null) =>
    request<{ shareLink: ShareLink & { token: string } }>(doc(id) + '/share-link', token, { method: 'POST', body: JSON.stringify({ permission, expiresInDays }) }),
  revokeShareLink: (token: Token, id: string, linkId: string) =>
    request<{ ok: true }>(doc(id) + '/share-link/' + linkId, token, { method: 'DELETE' }),

  /* ---- AI assistant ---- */
  aiStatus: (token: Token, signal?: AbortSignal) => request<AiServiceStatus>('/ai/status', token, { signal }),
  aiMemoryCommand: (token: Token, input: AiMemoryCommandInput, signal?: AbortSignal) =>
    request<{ outcome: AiMemoryCommandOutcome }>('/ai/personality/memory-command', token, { method: 'POST', body: JSON.stringify(input), signal }),
  aiPersonality: (token: Token, signal?: AbortSignal) =>
    request<AiPersonalizationState>('/ai/personality', token, { cache: 'no-store', signal }),
  updateAiPersonality: (token: Token, input: AiPersonalizationSettings) =>
    request<AiPersonalizationState>('/ai/personality', token, { method: 'PUT', body: JSON.stringify(input) }),
  addAiPersonalityMemory: (token: Token, text: string) =>
    request<{ memory: AiSavedMemory }>('/ai/personality/memories', token, { method: 'POST', body: JSON.stringify({ text }) }),
  updateAiPersonalityMemory: (token: Token, id: string, input: { text?: string; pinned?: boolean }) =>
    request<{ memory: AiSavedMemory }>('/ai/personality/memories/' + encodeURIComponent(id), token, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteAiPersonalityMemory: (token: Token, id: string) => request<void>('/ai/personality/memories/' + encodeURIComponent(id), token, { method: 'DELETE' }),
  clearAiPersonalityMemories: (token: Token, scope: 'all' | 'automatic' = 'all') =>
    request<{ deleted: number }>('/ai/personality/memories?scope=' + encodeURIComponent(scope), token, { method: 'DELETE' }),
  consolidateAiPersonalityMemories: (token: Token) =>
    request<{ applied: Array<{ op: 'added' | 'updated' | 'deleted'; text: string; slot?: string }>; memories: AiSavedMemory[] }>(
      '/ai/personality/memories/consolidate',
      token,
      { method: 'POST', body: '{}' },
    ),
  aiProjectMemories: (token: Token, projectId: string, signal?: AbortSignal) =>
    request<AiProjectMemoriesState>('/ai/projects/' + encodeURIComponent(projectId) + '/memories', token, { cache: 'no-store', signal }),
  addAiProjectMemory: (token: Token, projectId: string, input: { text: string; pinned?: boolean }) =>
    request<{ memory: AiProjectSavedMemory }>('/ai/projects/' + encodeURIComponent(projectId) + '/memories', token, { method: 'POST', body: JSON.stringify(input) }),
  updateAiProjectMemory: (token: Token, projectId: string, memoryId: string, input: { text?: string; pinned?: boolean }) =>
    request<{ memory: AiProjectSavedMemory }>('/ai/projects/' + encodeURIComponent(projectId) + '/memories/' + encodeURIComponent(memoryId), token, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteAiProjectMemory: (token: Token, projectId: string, memoryId: string) =>
    request<void>('/ai/projects/' + encodeURIComponent(projectId) + '/memories/' + encodeURIComponent(memoryId), token, { method: 'DELETE' }),
  syncAiProjectMemories: (token: Token, projectId: string) =>
    request<{ applied: Array<{ op: 'added' | 'updated' | 'deleted'; text: string; slot?: string }>; memories: AiProjectSavedMemory[] }>(
      '/ai/projects/' + encodeURIComponent(projectId) + '/memories/sync',
      token,
      { method: 'POST', body: '{}' },
    ),
  /** Generate starter cards for the visible scope using an enabled chat model. */
  aiSuggestions: (token: Token, scope: { projectId?: string; documentId?: string; model?: string }, signal?: AbortSignal) =>
    request<{ suggestions: StarterSuggestion[] }>('/ai/suggestions', token, { method: 'POST', body: JSON.stringify(scope), signal }),
  /**
   * One page-less list of the caller's projects.
   *
   * A project only names standing instructions; its chats are reached through
   * `aiChats` with the `projectId` filter, never embedded here.
   */
  aiProjects: (token: Token) => request<{ projects: AiProject[] }>('/ai/projects', token),
  /** Pins or unpins one project; the reply carries its resulting pin time. */
  setAiProjectPinned: (token: Token, id: string, pinned: boolean) =>
    request<{ pinnedAt: string | null }>('/ai/projects/' + encodeURIComponent(id) + '/pin', token, { method: 'PUT', body: JSON.stringify({ pinned }) }),
  createAiProject: (token: Token, input: AiProjectInput) =>
    request<{ project: AiProject }>('/ai/projects', token, { method: 'POST', body: JSON.stringify(input) }),
  updateAiProject: (token: Token, id: string, input: AiProjectInput) =>
    request<{ project: AiProject }>('/ai/projects/' + encodeURIComponent(id), token, { method: 'PUT', body: JSON.stringify(input) }),
  /** Deletes one project; a successful delete has no body. */
  deleteAiProject: (token: Token, id: string) =>
    request<void>('/ai/projects/' + encodeURIComponent(id), token, { method: 'DELETE' }),

  /* ---- AI project sources ---- */
  aiProjectSources: (token: Token, projectId: string, signal?: AbortSignal) =>
    request<{ sources: AiProjectSource[] }>(aiProjectSourcesPath(projectId), token, { signal }),
  createAiProjectSource: (token: Token, projectId: string, input: AiProjectSourceInput, signal?: AbortSignal) =>
    request<{ source: AiProjectSource }>(aiProjectSourcesPath(projectId), token, { method: 'POST', body: JSON.stringify(input), signal }),
  /** Deletes one source; a successful delete has no body. */
  deleteAiProjectSource: (token: Token, projectId: string, id: string) =>
    request<void>(aiProjectSourcePath(projectId, id), token, { method: 'DELETE' }),
  /**
   * Fetches one source's bytes with the bearer header.
   *
   * The route protects the body, so this cannot go through the JSON helper and
   * must not mint an object URL. Callers own the blob and its lifetime.
   */
  aiProjectSourceBlob: async (token: Token, projectId: string, id: string, signal?: AbortSignal): Promise<Blob> => {
    const response = await fetch(API + '/api/v1' + aiProjectSourcePath(projectId, id), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'same-origin',
      signal,
    })
    if (!response.ok) throw new Error(response.status === 404 ? '来源已不可用。' : '来源载入失败，请稍后重试。')
    const blob = await response.blob()
    if (!blob.size) throw new Error('来源内容为空。')
    return blob
  },

  /* ---- AI project members ---- */
  /** Everyone with access to one project; any role may read the list. */
  aiProjectMembers: (token: Token, projectId: string, signal?: AbortSignal) =>
    request<{ members: AiProjectMember[] }>(aiProjectMembersPath(projectId), token, { signal }),
  /** Adds one workspace member, or changes an existing member's role. */
  setAiProjectMember: (token: Token, projectId: string, userId: string, role: 'edit' | 'chat') =>
    request<{ member: AiProjectMember }>(aiProjectMemberPath(projectId, userId), token, { method: 'PUT', body: JSON.stringify({ role }) }),
  /** Removes one member, or lets the caller leave; a successful delete has no body. */
  removeAiProjectMember: (token: Token, projectId: string, userId: string) =>
    request<void>(aiProjectMemberPath(projectId, userId), token, { method: 'DELETE' }),

  aiChats: (token: Token, query = '', archived = false, projectId: string | null = null) => {
    const params = '?archived=' + (archived ? 'true' : 'false')
      + (query.trim() ? '&q=' + encodeURIComponent(query.trim()) : '')
      // Null means "no project filter"; a concrete id narrows the list to it.
      + (projectId ? '&projectId=' + encodeURIComponent(projectId) : '')
    return request<{ chats: AiChatSummary[] }>('/ai/chats' + params, token)
  },
  /** Lists the caller's accessible, nonarchived pinned chats across projects. */
  aiPinnedChats: (token: Token) => request<{ chats: AiChatSummary[] }>('/ai/chats?pinned=true', token),
  /** Searches persisted chat titles and messages; blank query returns recent chats. */
  searchAiChats: (token: Token, query: string, signal?: AbortSignal) =>
    request<{ hits: AiChatSearchHit[] }>('/ai/chats/search?q=' + encodeURIComponent(query), token, { signal }),
  aiChat: (token: Token, id: string) =>
    request<{ chat: AiChat }>('/ai/chats/' + encodeURIComponent(id), token),
  /** Metadata-only share records for one conversation; plaintext tokens are never listed. */
  aiChatShares: (token: Token, chatId: string, signal?: AbortSignal) =>
    request<{ shares?: unknown }>(aiChatSharesPath(chatId), token, { signal }),
  createAiChatShare: (token: Token, chatId: string) =>
    request<{ share?: unknown }>(aiChatSharesPath(chatId), token, { method: 'POST' }),
  revokeAiChatShare: (token: Token, chatId: string, shareId: string) =>
    request<void>(aiChatSharePath(chatId, shareId), token, { method: 'DELETE' }),
  /** Account-wide share metadata; only the digest-backed id and chat metadata are returned. */
  managedAiChatShares: (token: Token, cursor?: string, signal?: AbortSignal) => {
    const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : ''
    return request<ManagedAiChatSharesPage>(aiChatShareManagementPath + query, token, { signal })
  },
  revokeAllAiChatShares: (token: Token) =>
    request<{ revoked: number }>(aiChatShareManagementPath, token, { method: 'DELETE' }),
  /** Newest-first pages of persisted generated pictures across every chat. */
  aiImages: (token: Token, cursor?: string, signal?: AbortSignal, hidden = false) => {
    const params = new URLSearchParams()
    if (cursor) params.set('cursor', cursor)
    if (hidden) params.set('hidden', 'true')
    const query = params.toString()
    return request<AiImageGalleryPage>('/ai/chats/images' + (query ? '?' + query : ''), token, { signal })
  },
  /** Search the signed-in owner's saved attachment library (metadata only). */
  aiFileLibrary: (token: Token, query: string, cursor?: string | null, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    params.set('query', query)
    if (cursor) params.set('cursor', cursor)
    return request<{ files: Array<AiFileMetadata & { createdAt: string }>; nextCursor: string | null }>(
      '/ai/files?' + params.toString(), token, { signal },
    )
  },
  /** Shows or hides one generated picture; hidden pictures leave the default gallery. */
  setAiImageGalleryHidden: (token: Token, id: string, hidden: boolean, signal?: AbortSignal) =>
    request<{ hidden: boolean }>('/ai/chats/images/' + encodeURIComponent(id) + '/visibility', token, { method: 'PUT', body: JSON.stringify({ hidden }), signal }),
  createAiChat: (token: Token, payload: AiChatSavePayload) =>
    request<{ chat: AiChat }>('/ai/chats', token, { method: 'POST', body: JSON.stringify(payload) }),
  /**
   * The one explicit path that moves a temporary draft into history: inline
   * generated images travel with the transcript in a single transactional
   * write, instead of being dropped or uploaded separately.
   */
  importTemporaryAiChat: (token: Token, payload: AiChatImportTemporaryPayload) =>
    request<{ chat: AiChat }>('/ai/chats/import-temporary', token, { method: 'POST', body: JSON.stringify(payload) }),
  updateAiChat: (token: Token, id: string, payload: AiChatUpdatePayload) =>
    request<{ chat: AiChat }>('/ai/chats/' + encodeURIComponent(id), token, { method: 'PUT', body: JSON.stringify(payload) }),
  /**
   * Pins or unpins one chat on its own path.
   *
   * The transcript is untouched, so this is safe while a draft is open or an
   * answer is streaming. The reply names the resulting pin time, or null when
   * the chat was unpinned.
   */
  setAiChatPinned: (token: Token, id: string, pinned: boolean) =>
    request<{ pinnedAt: string | null }>('/ai/chats/' + encodeURIComponent(id) + '/pin', token, { method: 'PUT', body: JSON.stringify({ pinned }) }),
  /**
   * Moves one chat into a project, or clears its project with null.
   *
   * Separate from the transcript PUT because the update body is strict and the
   * transcript is untouched here; the reply echoes the resulting project id.
   */
  moveAiChatToProject: (token: Token, chatId: string, projectId: string | null) =>
    request<{ projectId: string | null }>('/ai/chats/' + encodeURIComponent(chatId) + '/project', token, { method: 'PUT', body: JSON.stringify({ projectId }) }),
  deleteAiChat: (token: Token, id: string) =>
    request<void>('/ai/chats/' + encodeURIComponent(id), token, { method: 'DELETE' }),
  uploadAiFile: (token: Token, payload: { name: string; base64: string }, signal?: AbortSignal) =>
    request<{ file: AiFileMetadata }>('/ai/files', token, { method: 'POST', body: JSON.stringify(payload), signal }),

  /* ---- markdown ---- */
  convertMarkdown: (token: Token, markdown: string, signal?: AbortSignal) =>
    request<{ content: DocJson }>('/markdown/convert', token, { method: 'POST', body: JSON.stringify({ markdown }), signal }),
  /** Renders an unsaved editor snapshot to standalone HTML; stores nothing. */
  renderDocumentHtml: (token: Token, input: { title: string; content: DocJson }, signal?: AbortSignal) =>
    request<{ html: string }>('/markdown/render-html', token, { method: 'POST', body: JSON.stringify(input), signal }),

  /* ---- system / updates ---- */
  /**
   * Asks the server to make one minimal upstream call for a single AI surface.
   *
   * The reply is narrow on purpose — ok, which target, the model that answered
   * and the round-trip time — so the admin page can report health without the
   * provider key, base URL or request body ever reaching the browser.
   */
  aiCheck: (token: Token, target: 'chat' | 'image', model?: string, signal?: AbortSignal) =>
    request<{ ok: true; target: 'chat' | 'image'; model: string; latencyMs: number }>(
      '/system/ai-check',
      token,
      { method: 'POST', body: JSON.stringify({ target, ...(model ? { model } : {}) }), signal },
    ),
  /**
   * Reads the operator's AI provider settings for both surfaces.
   *
   * The reply carries no key, only `hasKey`, so it is safe to hold in component
   * state and to render on an admin screen; the secret never leaves the server.
   */
  aiProviderSettings: (token: Token, signal?: AbortSignal) =>
    request<AiProviderSettings>(aiProvidersPath, token, { signal }),
  /**
   * Saves one surface's workspace override and returns the full settings.
   *
   * The returned body is the same shape the read uses, so a form can redraw
   * from the save itself instead of refetching and guessing at `source`.
   */
  saveAiProviderSettings: (token: Token, kind: AiProviderKind, input: AiProviderInput, signal?: AbortSignal) =>
    request<AiProviderSettings>(aiProviderPath(kind), token, { method: 'PUT', body: JSON.stringify(input), signal }),
  /**
   * Drops one surface's workspace override so the environment takes over again.
   *
   * No body is sent, which also keeps the JSON helper from setting a
   * Content-Type on a DELETE.
   */
  resetAiProviderSettings: (token: Token, kind: AiProviderKind, signal?: AbortSignal) =>
    request<AiProviderSettings>(aiProviderPath(kind), token, { method: 'DELETE', signal }),
  /** Lists models using draft credentials without saving any provider settings. */
  aiProviderModels: (token: Token, kind: AiProviderKind, input: { baseUrl: string; apiKey?: string }, signal?: AbortSignal) =>
    request<{ baseUrl: string; models: string[] }>(aiProviderPath(kind) + '/models', token, { method: 'POST', body: JSON.stringify(input), signal }),
  updateCheck: (token: Token) =>
    request<{ updateAvailable: boolean; latestVersion?: string | null; manifest?: { releaseUrl?: string } | null }>('/system/update-check', token),
  startUpdate: (token: Token) => request<{ update: unknown }>('/system/update', token, { method: 'POST' }),
  updateStatus: (token: Token) =>
    request<{ update: { status: 'running' | 'completed' | 'failed'; error?: string } }>('/system/update-status', token),
}

/**
 * The image endpoint is deliberately not part of `api`: it returns a protected
 * blob (or an HTTPS redirect), so `lib/ai/assets.ts` fetches it with the same
 * bearer header instead of the JSON helper.
 */
export const aiChatAssetPath = (id: string) => '/ai/chats/assets/' + encodeURIComponent(id)

/** Uploaded inputs stream back with the bearer header, never a public URL. */
export const aiFilePath = (id: string) => '/ai/files/' + encodeURIComponent(id)

/** Only a newly minted link has a recoverable token; list responses contain metadata. */
export type ShareLink = { id: string; token?: string; permission: string; expiresAt: string | null }

export type ManagedAiChatShare = { id: string; chatId: string; title: string; createdAt: string }
export type ManagedAiChatSharesPage = { shares: ManagedAiChatShare[]; nextCursor: string | null }
